import { afterEach, describe, expect, it, vi } from "vitest";
import { type PluginMessage, type SkinAnswer, type SkinRequest, WIRE_REVISION } from "@decent-sync/protocol";
import type { PluginHost, StorageCommand } from "../src/host.js";
import { KeptDeliveries } from "../src/kept-deliveries.js";
import { type Delivery, Outbox } from "../src/outbox.js";
import { type Asked, FOLLOWS_REPORTS, SKIN_REQUEST_MS, SkinRequests } from "../src/skin-requests.js";
import { PluginStorage } from "../src/storage.js";

// When a request for a Skin goes out (ADR-0030, ticket #507): at once, as
// `status` does, or, for an ask whose answer depends on what the tablet
// reports, once the server has acknowledged what the outbox held as the Skin
// asked, as a page of the Location's Shots does (#509). The wait is tested
// here, on the plugin's own outbox with a Decaid that holds nothing; Seam 1
// covers each ask as a Skin makes it (server/test/skin-status.test.ts,
// skin-shots.test.ts).

const SERVED = { served: true, machine: { id: "machine", name: "Machine" }, location: { id: "location", name: "Location" } };
const PAGE = { shots: [], nextCursor: null };

/** A Shot's read under way, which the test ends as Decaid would: with the Shot, with none, or failing. */
interface Read {
  found(): void;
  gone(): void;
  fail(): void;
}

/**
 * The plugin's outbox and its requests for a Skin, on a welcomed connection
 * that records what is sent on it and acknowledges nothing by itself. Its
 * `ask` asks for a page of Shots, which follows the tablet's reports, where
 * `follows`, and otherwise for the status, which follows nothing.
 */
async function connected(options: { follows: boolean; restored?: boolean }) {
  const logs: string[] = [];
  const log = (message: string) => void logs.push(message);
  // Decaid's plugin storage, never written: each read answers null, in a later turn, as Decaid's events come.
  const host = {
    log,
    storage: (command: StorageCommand) =>
      queueMicrotask(() => (command.type === "read" ? storage.answered("storageRead", { key: command.key, value: null }) : storage.answered("storageWrite", command.data))),
  } as PluginHost;
  const storage = new PluginStorage(host);
  const reads = new Map<string, Read>();
  const outbox = new Outbox(
    log,
    {
      shot: (id, deliveryId) =>
        new Promise((resolve, reject) => {
          reads.set(id, {
            found: () => resolve({ type: "shot", id: deliveryId, shotId: id, shot: { id } }),
            gone: () => resolve(null),
            fail: () => reject(new Error("Record unavailable")),
          });
        }),
      steam: () => Promise.resolve(null),
    },
    new KeptDeliveries(storage, log, "a token"),
  );
  const requests = new SkinRequests(outbox);
  const sent: PluginMessage[] = [];
  const welcome = () => {
    outbox.welcome(async (message) => void sent.push(message));
    requests.welcomed(async (request) => void sent.push(request), WIRE_REVISION);
  };
  welcome();
  if (options.restored !== false) await outbox.restore();
  opened.push(outbox);

  /** What was sent, by type, with a Shot's id. */
  const sentAs = () => sent.map((message) => (message.type === "shot" ? `shot ${message.shotId}` : message.type));
  /** A delivery that is not kept in Decaid's plugin storage, queued as a Shot's edit is. */
  const queue = (shotId: string): Delivery => {
    const delivery: Delivery = { type: "shotUpdated", id: outbox.nextId(), shotId, shot: {} };
    outbox.enqueue(delivery);
    return delivery;
  };
  /** The server's acknowledgment of the delivery sent last. */
  const acknowledge = () => {
    const delivery = sent.filter((message) => message.type !== "request").at(-1) as Delivery;
    outbox.acknowledge(delivery.id);
  };
  /** Asks, and gives what became of it once it is settled. */
  const ask = () => {
    const asked: { settled?: Asked } = {};
    void requests.ask(options.follows ? { ask: "shots", limit: 50 } : { ask: "status" }).then((settled) => (asked.settled = settled));
    return asked;
  };
  /** The server's answer to the request sent last. */
  const answer = () => {
    const request = sent.filter((message) => message.type === "request").at(-1) as { id: string };
    const answered: SkinAnswer = options.follows ? { type: "answer", id: request.id, ask: "shots", result: PAGE } : { type: "answer", id: request.id, ask: "status", result: SERVED };
    requests.answered(answered);
  };
  /** The read of that Shot, once the outbox has begun it. */
  const read = async (id: string) => {
    await vi.waitFor(() => expect(reads.has(id)).toBe(true));
    return reads.get(id)!;
  };
  const disconnect = () => {
    outbox.disconnected();
    requests.disconnected();
  };
  return { outbox, requests, sent, sentAs, queue, acknowledge, ask, answer, read, welcome, disconnect, logs };
}

const opened: Outbox[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const outbox of opened.splice(0)) outbox.stop();
});

/** Lets the outbox do what it has been given: its sends and reads take turns of their own. */
const turns = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("A request that follows the tablet's reports", () => {
  it("goes out once the server has acknowledged the deliveries queued as the Skin asked, and waits for none queued after", async () => {
    const { queue, ask, acknowledge, answer, sentAs } = await connected({ follows: true });
    queue("before");
    await turns();
    const asked = ask();
    queue("after");
    await turns();
    expect(sentAs()).toEqual(["shotUpdated"]);

    acknowledge();
    await turns();
    // Behind the delivery that waited, and ahead of the one queued since, which the server has yet to acknowledge.
    expect(sentAs()).toEqual(["shotUpdated", "request", "shotUpdated"]);
    expect(asked.settled).toBeUndefined();
    answer();
    await turns();
    expect(asked.settled).toEqual({ answer: expect.objectContaining({ type: "answer", ask: "shots", result: PAGE }) });
  });

  it("follows a record new on the tablet, read only as it is sent, but not the records the server asked for", async () => {
    const { outbox, ask, acknowledge, read, sentAs } = await connected({ follows: true });
    // A backfill's Shots, the first of them being read, and a Shot Decaid just stored, which goes ahead of the rest.
    outbox.request("shot", ["old-1", "old-2"]);
    outbox.request("shot", ["new"], { first: true });
    const asked = ask();
    (await read("old-1")).found();
    await turns();
    acknowledge();
    (await read("new")).found();
    await turns();
    expect(sentAs()).toEqual(["shot old-1", "shot new"]);

    // Once the new Shot is acknowledged, with the backfill's second Shot still to be read.
    acknowledge();
    await turns();
    expect(sentAs()).toEqual(["shot old-1", "shot new", "request"]);
    expect(asked.settled).toBeUndefined();
    (await read("old-2")).found();
    await turns();
    expect(sentAs()).toEqual(["shot old-1", "shot new", "request", "shot old-2"]);
  });

  it("is not held back by a new record the tablet no longer holds, nor by one Decaid fails to read, then or afterwards", async () => {
    const { outbox, ask, read, sentAs, logs } = await connected({ follows: true });
    outbox.request("shot", ["gone"], { first: true });
    ask();
    (await read("gone")).gone();
    await turns();
    expect(sentAs()).toEqual(["request"]);

    outbox.request("shot", ["unreadable"], { first: true });
    ask();
    (await read("unreadable")).fail();
    await turns();
    expect(sentAs()).toEqual(["request", "request"]);
    expect(logs).toContainEqual(expect.stringContaining("Could not read Shot unreadable"));
    // It is tried again after the other records, and holds back nothing meanwhile.
    ask();
    await turns();
    expect(sentAs()).toEqual(["request", "request", "request"]);
  });

  it("is answered as unreachable, and never sent, when its time runs out or its connection closes while it waits", async () => {
    const { queue, ask, acknowledge, disconnect, welcome, sentAs } = await connected({ follows: true });
    queue("unacknowledged");
    await turns();
    vi.useFakeTimers();
    const late = ask();
    await vi.advanceTimersByTimeAsync(SKIN_REQUEST_MS - 1);
    expect(late.settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(late.settled).toEqual({ unanswered: "unreachable" });
    vi.useRealTimers();

    const cut = ask();
    disconnect();
    await turns();
    expect(cut.settled).toEqual({ unanswered: "unreachable" });

    // The delivery goes again on the next connection, and is acknowledged at last: neither request follows it.
    welcome();
    await turns();
    acknowledge();
    await turns();
    expect(sentAs()).toEqual(["shotUpdated", "shotUpdated"]);
  });

  it("is answered as unreachable at once while the outbox is still reading back what earlier loads kept", async () => {
    const { outbox, ask, sentAs } = await connected({ follows: true, restored: false });
    const early = ask();
    await turns();
    expect(early.settled).toEqual({ unanswered: "unreachable" });

    await outbox.restore();
    ask();
    await turns();
    expect(sentAs()).toEqual(["request"]);
  });
});

describe("A request that follows nothing, as the status", () => {
  it("goes out at once, whatever the outbox still holds", async () => {
    const { outbox, queue, ask, answer, sentAs } = await connected({ follows: false });
    queue("unacknowledged");
    outbox.request("shot", ["new"], { first: true });
    await turns();
    const asked = ask();
    await turns();
    expect(sentAs()).toEqual(["shotUpdated", "request"]);
    answer();
    await turns();
    expect(asked.settled).toEqual({ answer: expect.objectContaining({ result: SERVED }) });
  });

  it("goes out at once while the outbox is still reading back what earlier loads kept", async () => {
    const { ask, sentAs } = await connected({ follows: false, restored: false });
    ask();
    await turns();
    expect(sentAs()).toEqual(["request"]);
  });
});

describe("A request to bring a scanned Bean Batch (#708)", () => {
  /** The plugin's requests alone, on a connection welcomed by a server at that wire revision, with an outbox that holds nothing. */
  function welcomedAt(serverRevision: number) {
    let ids = 0;
    const requests = new SkinRequests({ nextId: () => `request-${++ids}`, whenDelivered: () => () => {} });
    const sent: SkinRequest[] = [];
    requests.welcomed(async (request) => void sent.push(request), serverRevision);
    return { requests, sent };
  }

  it("goes out at once to any server the plugin works with, the previous release's too, with the text and the barista given", async () => {
    for (const revision of [WIRE_REVISION, WIRE_REVISION - 1]) {
      const { requests, sent } = welcomedAt(revision);
      const asking = requests.ask({ ask: "bringBatch", text: "PR-0470", barista: "Sam" });
      expect(sent).toEqual([{ type: "request", id: "request-1", ask: "bringBatch", text: "PR-0470", barista: "Sam" }]);
      const answer: SkinAnswer = { type: "answer", id: "request-1", ask: "bringBatch", result: { outcome: "noMatch" } };
      requests.answered(answer);
      expect(await asking).toEqual({ answer });
    }
  });

  it("waits only the time it is given, as a scan gives what the read of its Workflow left, and drops an answer after it", async () => {
    vi.useFakeTimers();
    const { requests, sent } = welcomedAt(WIRE_REVISION);
    let asked: Asked | undefined;
    void requests.ask({ ask: "bringBatch", text: "PR-0470" }, 4_000).then((each) => (asked = each));
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(asked).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(asked).toEqual({ unanswered: "unreachable" });
    requests.answered({ type: "answer", id: "request-1", ask: "bringBatch", result: { outcome: "noMatch" } });
    expect(asked).toEqual({ unanswered: "unreachable" });
    vi.useRealTimers();
  });

  it("is refused as unreachable, and brings nothing, while no connection is welcomed", async () => {
    let ids = 0;
    const requests = new SkinRequests({ nextId: () => `request-${++ids}`, whenDelivered: () => () => {} });
    expect(await requests.ask({ ask: "bringBatch", text: "PR-0470" })).toEqual({ unanswered: "unreachable" });
  });
});

describe("A request that puts a Question (#771)", () => {
  const question = { ask: "question", text: "Why are my shots sour?", language: "en" } as const;

  /** The plugin's requests alone, on a connection welcomed by a server at that wire revision, whose outbox has delivered everything once `deliver` is called. */
  function welcomedAt(serverRevision: number) {
    let ids = 0;
    const waiting: ((delivered: boolean) => void)[] = [];
    const requests = new SkinRequests({ nextId: () => `request-${++ids}`, whenDelivered: (then) => (waiting.push(then), () => {}) });
    const sent: SkinRequest[] = [];
    requests.welcomed(async (request) => void sent.push(request), serverRevision);
    return { requests, sent, deliver: () => waiting.splice(0).forEach((then) => then(true)) };
  }

  it("follows what the tablet has still to report, so a Shot just pulled is among those the built-in assistant is given, and is answered with its ids", async () => {
    expect(FOLLOWS_REPORTS.question).toBe(true);
    const { requests, sent, deliver } = welcomedAt(WIRE_REVISION);
    expect(requests.takesQuestions).toBe(true);
    const asking = requests.ask({ ...question, barista: "Sam", shotId: "shot-1" });
    expect(sent).toEqual([]);
    deliver();
    expect(sent).toEqual([{ type: "request", id: "request-1", ...question, barista: "Sam", shotId: "shot-1" }]);
    const answer: SkinAnswer = { type: "answer", id: "request-1", ask: "question", result: { questionId: "019a2f3e-7c41-7b9e-8a1d-5f3c2e4b6a72", conversationId: "019a2f3e-7c41-4b9e-8a1d-5f3c2e4b6a73" } };
    requests.answered(answer);
    expect(await asking).toEqual({ answer });
  });

  it("is never sent to the previous release's server, which would close the connection on it: it is answered as too old to ask, while every other ask goes out", async () => {
    const { requests, sent, deliver } = welcomedAt(WIRE_REVISION - 1);
    expect([requests.connected, requests.takesQuestions]).toEqual([true, false]);
    expect(await requests.ask(question)).toEqual({ unanswered: "serverTooOld" });
    deliver();
    expect(sent).toEqual([]);
    void requests.ask({ ask: "status" });
    void requests.ask({ ask: "bringBatch", text: "PR-0470" });
    expect(sent.map((request) => request.ask)).toEqual(["status", "bringBatch"]);
    requests.disconnected();
  });

  it("reads a Conversation and stops a Question at once, behind nothing the tablet has still to report, and sends neither to the previous release's server (#772)", async () => {
    const [questionId, conversationId] = ["019a2f3e-7c41-7b9e-8a1d-5f3c2e4b6a72", "019a2f3e-7c41-4b9e-8a1d-5f3c2e4b6a73"];
    expect([FOLLOWS_REPORTS.conversation, FOLLOWS_REPORTS.stopQuestion]).toEqual([false, false]);
    const { requests, sent } = welcomedAt(WIRE_REVISION);
    const reading = requests.ask({ ask: "conversation", conversationId });
    const stopping = requests.ask({ ask: "stopQuestion", questionId });
    expect(sent).toEqual([
      { type: "request", id: "request-1", ask: "conversation", conversationId },
      { type: "request", id: "request-2", ask: "stopQuestion", questionId },
    ]);
    const stopped: SkinAnswer = { type: "answer", id: "request-2", ask: "stopQuestion", result: { questionId, ended: null } };
    const read: SkinAnswer = { type: "answer", id: "request-1", ask: "conversation", refused: "noSuchConversation" };
    requests.answered(stopped);
    requests.answered(read);
    expect([await reading, await stopping]).toEqual([{ answer: read }, { answer: stopped }]);

    const old = welcomedAt(WIRE_REVISION - 1);
    expect(await old.requests.ask({ ask: "conversation", conversationId })).toEqual({ unanswered: "serverTooOld" });
    expect(await old.requests.ask({ ask: "stopQuestion", questionId })).toEqual({ unanswered: "serverTooOld" });
    expect(old.sent).toEqual([]);
  });

  it("is refused as unreachable while no connection is welcomed, when none takes Questions either", async () => {
    let ids = 0;
    const requests = new SkinRequests({ nextId: () => `request-${++ids}`, whenDelivered: () => () => {} });
    expect(requests.takesQuestions).toBe(false);
    expect(await requests.ask(question)).toEqual({ unanswered: "unreachable" });
  });
});
