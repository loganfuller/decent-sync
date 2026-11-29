import { randomUUID } from "node:crypto";
import { MAX_CONVERSATION_QUESTIONS } from "@decent-sync/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdminApi, type CreatedMachine, type LocationView } from "./support/admin-api.js";
import { DEFAULT_TEXT, FALLBACK_MODEL, type FakeProvider, providerEnv, startFakeProvider } from "./support/fake-provider.mjs";
import { LoadedTablets, emptyLibrary } from "./support/loaded-tablets.js";
import { shotFixture } from "./support/shot-fixtures.js";
import { type SimulatedTablet, settingsFor } from "./support/simulated-tablet.js";
import { runAsSteps } from "./support/steps.js";
import { type TestServer, startTestServer } from "./support/test-server.js";

// Seam 1 for ticket #772 (ADR-0039): Conversations, a Question's limits, Stop
// and how a Question fails. A Skin asks through the plugin's `ask`,
// `conversation` and `stop` endpoints and listens on its `answers` push, the
// built plugin in simulated tablets against the built server, whose model
// provider is the scripted fake (support/fake-provider.mjs). A turn the fake
// holds stays part-written until the test releases it, so a test acts on a
// Question mid-answer without waiting on a clock. Serials are made up, from
// 77201.

type Record_ = Record<string, unknown>;

const env = { SYNC_HELLO_TIMEOUT_SECONDS: "10", SYNC_HEARTBEAT_SECONDS: "30" };
const CHICAGO = "America/Chicago";

interface Piece {
  questionId: string;
  number: number;
  piece: "step" | "text" | "end";
  text?: string;
  ended?: string;
  reason?: string;
}

interface Answer {
  status: number;
  body: Record_ & { questionId?: string; conversationId?: string; code?: string; ended?: string | null };
}

interface ConversationQuestion {
  questionId: string;
  question: string;
  answer: string;
  ended: string | null;
  reason?: string;
  lastPiece: number;
  askedAt: string;
}

const tablets = new LoadedTablets();
afterAll(() => tablets.unloadAll());

async function call(tablet: SimulatedTablet, endpoint: string, options: { method?: string; body?: unknown; query?: Record<string, string> } = {}): Promise<Answer> {
  const answer = await tablet.callEndpoint(endpoint, options);
  expect(answer.headers["Content-Type"]).toBe("application/json");
  return { status: answer.status, body: JSON.parse(answer.body) as Answer["body"] };
}

/** Asks a Question as a Skin does, in a Conversation where one is named. */
const ask = (tablet: SimulatedTablet, question: string, conversation?: string) => call(tablet, "ask", { method: "POST", body: { question, language: "en", ...(conversation !== undefined && { conversation }) } });
/** Reads a Conversation as a Skin does. */
const read = (tablet: SimulatedTablet, conversation: string) => call(tablet, "conversation", { query: { id: conversation } });
/** Asks for a Question to be stopped as a Skin does. */
const stop = (tablet: SimulatedTablet, question: string) => call(tablet, "stop", { method: "POST", body: { question } });
/** The Questions of a Conversation, as its read gives them. */
const questionsOf = async (tablet: SimulatedTablet, conversation: string) => ((await read(tablet, conversation)).body.questions ?? []) as ConversationQuestion[];

const pieces = (tablet: SimulatedTablet, questionId: string) => (tablet.pushes("answers") as Piece[]).filter((piece) => piece.questionId === questionId);
const textOf = (answer: Piece[]) => answer.map((piece) => piece.text ?? "").join("");

/** The pieces of a Question's answer, once its end has come. */
async function answered(tablet: SimulatedTablet, questionId: string): Promise<Piece[]> {
  await expect.poll(() => pieces(tablet, questionId).at(-1)?.piece, { timeout: 30_000 }).toBe("end");
  return pieces(tablet, questionId);
}

/** Asks a Question and waits for its answer's end. */
async function askAndAnswer(tablet: SimulatedTablet, question: string, conversation?: string): Promise<{ questionId: string; conversationId: string; answer: Piece[] }> {
  const asked = await ask(tablet, question, conversation);
  expect(asked.status, JSON.stringify(asked.body)).toBe(200);
  const { questionId, conversationId } = asked.body as { questionId: string; conversationId: string };
  return { questionId, conversationId, answer: await answered(tablet, questionId) };
}

const connections = (tablet: SimulatedTablet) => (tablet.pushes("changes") as Record_[]).filter((push) => push.what === "connection").map((push) => push.connected === true);

/** Resolves once `holds` does, as expect.poll, which a hook can't call, waits. */
async function until(holds: () => Promise<boolean> | boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await holds())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const welcomed = (tablet: SimulatedTablet) => until(() => connections(tablet).at(-1) === true);

/** A Shot pulled at a UTC time on the hardware of that serial. */
function shotOf(id: string, pulledAt: string, serial: string): Record_ {
  const fixture = shotFixture();
  const workflow = fixture.workflow as Record_;
  return { ...fixture, id, timestamp: pulledAt, workflow: { ...workflow, machine: { ...(workflow.machine as Record_), model: "DE1Pro", serialNumber: serial } } };
}

type Message = { role: string; content: Record_[] };
const messagesOf = (request: { body: Record_ }) => request.body.messages as Message[];
/** The snapshot a request's last message opens with, as the JSON it holds. */
function snapshotOf(request: { body: Record_ }): Record_ {
  const text = String(messagesOf(request).at(-1)!.content[0]!.text);
  return JSON.parse(text.slice(text.indexOf("{"))) as Record_;
}

describe("A Conversation through the plugin", { timeout: 180_000 }, () => {
  let provider: FakeProvider;
  let server: TestServer;
  let other: TestServer;
  let api: AdminApi;
  let belmont: LocationView;
  let bar: CreatedMachine;
  let tablet: SimulatedTablet;
  let database: Awaited<ReturnType<TestServer["connectDatabase"]>>;

  runAsSteps();

  async function stored(questionId: string): Promise<Record_> {
    const { rows } = await database.query("SELECT * FROM questions WHERE id = $1", [questionId]);
    expect(rows).toHaveLength(1);
    return rows[0] as Record_;
  }

  beforeAll(async () => {
    provider = await startFakeProvider();
    server = await startTestServer({ env: { ...env, ...providerEnv(provider) } });
    other = await startTestServer({ sharing: server, env: { ...env, ...providerEnv(provider) } });
    database = await server.connectDatabase();
    api = await AdminApi.setUp(server.url);
    belmont = await api.createLocation("Belmont", CHICAGO);
    await api.send("PATCH", `/locations/${belmont.id}`, { answersQuestions: true, houseGuidance: "Light roasts only." });
    bar = await api.createMachine("Belmont Left", belmont.id);
    tablet = tablets.syncing(bar, server, { api: emptyLibrary("77201") });
    await welcomed(tablet);
    tablet.pullShot(shotOf("conversation-first", "2026-02-10T15:00:00Z", "77201"));
    await until(async () => (await api.get<{ total: number }>(`/shots?machineId=${bar.machine.id}`)).total === 1);
  });
  afterAll(async () => {
    provider?.release();
    await database?.end();
    await tablets.unloadAll();
    await other?.stop();
    await server?.stop();
    await provider?.close();
  });

  let conversation: string;
  let first: string;
  let second: string;

  it("adds a follow-up to a Conversation: the provider is sent the earlier Question and its answer as text alone, then the new Question with a fresh snapshot and the House Guidance as it is now", async () => {
    provider.script({ text: "Let me look.", tools: [{ name: "get_shot", input: { id: "conversation-first" } }] }, { text: "It ran fast: grind **finer**." });
    const began = await askAndAnswer(tablet, "Why was that shot sour?");
    [conversation, first] = [began.conversationId, began.questionId];

    // A Shot pulled since, and guidance changed since: the follow-up is about now.
    tablet.pullShot(shotOf("conversation-since", "2026-02-10T15:20:00Z", "77201"));
    await expect.poll(async () => (await api.get<{ total: number }>(`/shots?machineId=${bar.machine.id}`)).total, { timeout: 30_000 }).toBe(2);
    await api.send("PATCH", `/locations/${belmont.id}`, { houseGuidance: "Light roasts only. Favour higher extraction." });

    provider.reset();
    provider.script({ text: "Better. One more step finer." });
    const followed = await ask(tablet, "That was better but still sour.", conversation);
    expect(followed).toEqual({ status: 200, body: { questionId: expect.any(String), conversationId: conversation } });
    second = followed.body.questionId!;
    expect(second).not.toBe(first);
    expect(textOf(await answered(tablet, second))).toBe("Better. One more step finer.");

    expect(provider.requests).toHaveLength(1);
    const messages = messagesOf(provider.requests[0]!);
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    // The earlier Question as its text, with no snapshot, and its answer as its text: both turns' text, and nothing of
    // the tool it called, of what the tool returned, or of its thinking.
    expect(messages[0]!.content).toEqual([{ type: "text", text: expect.stringContaining("<question>\nWhy was that shot sour?\n</question>") }]);
    expect(String(messages[0]!.content[0]!.text)).not.toContain("Snapshot");
    expect(messages[1]!.content).toEqual([{ type: "text", text: "Let me look.\n\nIt ran fast: grind **finer**." }]);
    const replayed = JSON.stringify(messages.slice(0, 2));
    for (const kept of ["tool_use", "tool_result", "thinking", "get_shot", "conversation-first"]) expect(replayed, kept).not.toContain(kept);
    // The new Question, behind a snapshot taken now.
    expect(String(messages[2]!.content[1]!.text)).toContain("<question>\nThat was better but still sour.\n</question>");
    expect(snapshotOf(provider.requests[0]!).latestShots).toMatchObject({ shots: [{ id: "conversation-since" }, { id: "conversation-first" }] });
    const system = provider.requests[0]!.body.system as { text: string }[];
    expect(system.at(-1)!.text).toContain("<house_guidance>\nLight roasts only. Favour higher extraction.\n</house_guidance>");

    expect(await stored(second)).toMatchObject({ conversation_id: conversation, house_guidance: "Light roasts only. Favour higher extraction.", ended: "finished", failure: null });
    expect(await stored(first)).toMatchObject({ conversation_id: conversation, house_guidance: "Light roasts only." });
  });

  it("asks the provider for its server-side refusal fallback on every request", () => {
    const { body, headers } = provider.requests[0]!;
    expect(body.fallbacks).toBe("default");
    expect(headers["anthropic-beta"]).toContain("server-side-fallback-2026-07-01");
  });

  it("serves the Conversation to a Skin: each Question with its answer and how it ended, oldest first", async () => {
    const answer = await read(tablet, conversation);
    expect(answer).toEqual({
      status: 200,
      body: {
        conversationId: conversation,
        questions: [
          { questionId: first, question: "Why was that shot sour?", answer: "Let me look.\n\nIt ran fast: grind **finer**.", ended: "finished", lastPiece: expect.any(Number), askedAt: expect.any(String) },
          { questionId: second, question: "That was better but still sour.", answer: "Better. One more step finer.", ended: "finished", lastPiece: expect.any(Number), askedAt: expect.any(String) },
        ],
      },
    });
    const [one, two] = answer.body.questions as ConversationQuestion[];
    // The last piece of each is its end's number, and the times are the server's, in order.
    expect(one!.lastPiece).toBe(pieces(tablet, first).at(-1)!.number);
    expect(Date.parse(two!.askedAt)).toBeGreaterThan(Date.parse(one!.askedAt));
  });

  it("refuses what it can't read, before the server is asked: an id that is none, a missing one, another method", async () => {
    const sent = () => (tablet.sent as Record_[]).filter((frame) => frame.type === "request" && (frame.ask === "conversation" || frame.ask === "stopQuestion")).length;
    const before = sent();
    for (const query of [{}, { id: "first" }] as Record<string, string>[]) expect((await call(tablet, "conversation", { query })).body.code).toBe("invalidRequest");
    for (const body of [undefined, {}, { question: "first" }, { question: 7 }]) expect((await call(tablet, "stop", { method: "POST", body })).body.code, JSON.stringify(body)).toBe("invalidRequest");
    expect((await ask(tablet, "Why?", "first")).body.code).toBe("invalidRequest");
    expect((await tablet.callEndpoint("conversation", { method: "POST", body: {} })).status).toBe(405);
    expect((await tablet.callEndpoint("stop")).status).toBe(405);
    expect(sent()).toBe(before);
  });

  it("keeps a Conversation to the Machine that started it: another Machine can neither add to it, read it nor stop its Questions", async () => {
    const machine = await api.createMachine("Belmont Right", belmont.id);
    const right = tablets.syncing(machine, server, { api: emptyLibrary("77202") });
    await welcomed(right);
    provider.reset();
    expect(await ask(right, "And for me?", conversation)).toEqual({ status: 404, body: { code: "noSuchConversation", message: expect.any(String) } });
    expect(await read(right, conversation)).toMatchObject({ status: 404, body: { code: "noSuchConversation" } });
    expect(await stop(right, second)).toMatchObject({ status: 404, body: { code: "noSuchQuestion" } });
    // As one that was never there, for the Machine itself too.
    expect(await read(tablet, randomUUID())).toMatchObject({ status: 404, body: { code: "noSuchConversation" } });
    expect(await ask(tablet, "And for me?", randomUUID())).toMatchObject({ status: 404, body: { code: "noSuchConversation" } });
    expect(await stop(tablet, randomUUID())).toMatchObject({ status: 404, body: { code: "noSuchQuestion" } });
    expect(provider.requests).toEqual([]);
    expect((await database.query("SELECT count(*)::int AS held FROM questions WHERE conversation_id = $1", [conversation])).rows[0]).toEqual({ held: 2 });
    await right.unload();
  });

  describe("ends a Question as failed, its end piece, its row and its Conversation each saying why", () => {
    it("when a request to the provider fails", async () => {
      provider.reset();
      provider.script({ error: { status: 400, type: "invalid_request_error", message: "The fake provider refuses this" } });
      const { questionId, answer } = await askAndAnswer(tablet, "Which batch next?", conversation);
      expect(answer).toEqual([{ questionId, number: 1, piece: "end", ended: "failed", reason: "providerError" }]);
      expect(await stored(questionId)).toMatchObject({ answer: "", ended: "failed", failure: "providerError", ended_at: expect.any(Date) });
      expect((await questionsOf(tablet, conversation)).at(-1)).toMatchObject({ questionId, answer: "", ended: "failed", reason: "providerError", lastPiece: 1 });
    });

    it("when the provider declines, keeping what it wrote", async () => {
      provider.reset();
      provider.script({ text: "I can't help with", stop: "refusal" });
      const { questionId, answer } = await askAndAnswer(tablet, "Which batch next, then?", conversation);
      expect(answer.at(-1)).toEqual({ questionId, number: answer.length, piece: "end", ended: "failed", reason: "providerDeclined" });
      expect(await stored(questionId)).toMatchObject({ answer: "I can't help with", ended: "failed", failure: "providerDeclined" });
      expect((await questionsOf(tablet, conversation)).at(-1)).toMatchObject({ questionId, answer: "I can't help with", ended: "failed", reason: "providerDeclined" });
    });

    it("when the model runs out of output, as incomplete", async () => {
      provider.reset();
      provider.script({ text: "The first", stop: "max_tokens" });
      const { questionId, answer } = await askAndAnswer(tablet, "And the one after?", conversation);
      expect(answer.at(-1)).toMatchObject({ piece: "end", ended: "failed", reason: "incomplete" });
      expect(await stored(questionId)).toMatchObject({ ended: "failed", failure: "incomplete" });
    });

    it("and replays none of them to the provider in the follow-up after", async () => {
      provider.reset();
      const { questionId } = await askAndAnswer(tablet, "So which batch?", conversation);
      expect(await stored(questionId)).toMatchObject({ ended: "finished", answer: DEFAULT_TEXT });
      const messages = messagesOf(provider.requests[0]!);
      // The two answered, then this one: the three that failed are left out, what the decline wrote among them.
      expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
      expect(JSON.stringify(messages)).not.toContain("I can't help with");
      expect(JSON.stringify(messages)).not.toContain("Which batch next?");
    });
  });

  it("answers a turn the provider's fallback served: the declined model's tool call is neither run nor sent back, and the fallback block stays in its place", async () => {
    provider.reset();
    provider.script(
      { fellBack: { text: "Let me ", tools: [{ name: "get_machine", input: { machineId: bar.machine.id } }] }, text: "look.", tools: [{ name: "get_shot", input: { id: "conversation-since" } }] },
      { text: "It ran well." },
    );
    const { questionId, answer } = await askAndAnswer(tablet, "And the last shot?", conversation);
    expect(textOf(answer)).toBe("Let me look.\n\nIt ran well.");
    expect(answer.filter((piece) => piece.piece === "step")).toHaveLength(1);
    expect(answer.at(-1)).toMatchObject({ piece: "end", ended: "finished" });
    expect(await stored(questionId)).toMatchObject({ ended: "finished", tool_calls: [{ name: "get_shot", input: { id: "conversation-since" } }] });

    expect(provider.requests).toHaveLength(2);
    const turn = messagesOf(provider.requests[1]!).at(-2)!;
    expect(turn.role).toBe("assistant");
    expect(turn.content.map((block) => block.type)).toEqual(["text", "fallback", "thinking", "text", "tool_use"]);
    expect(turn.content[1]).toMatchObject({ type: "fallback", to: { model: FALLBACK_MODEL } });
    const results = messagesOf(provider.requests[1]!).at(-1)!.content.filter((block) => block.type === "tool_result");
    expect(results).toHaveLength(1);
  });

  let running: string;

  it("takes one Question in flight for a Machine, and refuses a second with its own reason", async () => {
    provider.reset();
    provider.script({ text: "The first half of an answer", hold: true });
    const asked = await ask(tablet, "What about the grinder?", conversation);
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    running = asked.body.questionId!;
    await expect.poll(() => textOf(pieces(tablet, running))).toBe("The first half of an answer");

    expect(await ask(tablet, "And the basket?", conversation)).toEqual({ status: 409, body: { code: "questionInFlight", message: expect.any(String) } });
    // In a Conversation of its own too: the limit is the Machine's.
    expect(await ask(tablet, "And the basket?")).toMatchObject({ status: 409, body: { code: "questionInFlight" } });
    expect(provider.requests).toHaveLength(1);
  });

  it("serves a running Question with its answer so far, written to its row at short intervals", async () => {
    await expect.poll(async () => (await stored(running)).answer, { timeout: 15_000 }).toBe("The first half of an answer");
    expect(await stored(running)).toMatchObject({ ended: null, ended_at: null });
    const last = (await questionsOf(tablet, conversation)).at(-1)!;
    expect(last).toEqual({ questionId: running, question: "What about the grinder?", answer: "The first half of an answer", ended: null, lastPiece: pieces(tablet, running).at(-1)!.number, askedAt: expect.any(String) });
  });

  it("stops a Question: the answer written so far is kept, it ends as stopped, and an end piece says so", async () => {
    // Its id written in capitals, as a Skin may: the Question is stopped all the same.
    expect(await stop(tablet, running.toUpperCase())).toEqual({ status: 200, body: { questionId: running, ended: null } });
    const answer = await answered(tablet, running);
    expect(answer.at(-1)).toEqual({ questionId: running, number: answer.length, piece: "end", ended: "stopped" });
    expect(await stored(running)).toMatchObject({ answer: "The first half of an answer", ended: "stopped", failure: null, ended_at: expect.any(Date), stop_asked_at: expect.any(Date) });
    expect((await questionsOf(tablet, conversation)).at(-1)).toMatchObject({ questionId: running, answer: "The first half of an answer", ended: "stopped" });
    // Asked again, it says how the Question ended, and changes nothing.
    expect(await stop(tablet, running)).toEqual({ status: 200, body: { questionId: running, ended: "stopped" } });
    expect(await stop(tablet, first)).toEqual({ status: 200, body: { questionId: first, ended: "finished" } });
  });

  it("takes the Machine's next Question once the stopped one has ended, and replays what was written of it", async () => {
    provider.reset();
    const { questionId } = await askAndAnswer(tablet, "Go on about the grinder.", conversation);
    expect(await stored(questionId)).toMatchObject({ ended: "finished" });
    expect(JSON.stringify(messagesOf(provider.requests[0]!))).toContain("The first half of an answer");
  });

  it("holds at most ten Questions in a Conversation, and refuses an eleventh with its own reason", async () => {
    provider.reset();
    let held = (await questionsOf(tablet, conversation)).length;
    expect(held).toBeLessThan(MAX_CONVERSATION_QUESTIONS);
    for (; held < MAX_CONVERSATION_QUESTIONS; held++) await askAndAnswer(tablet, `Question ${held + 1} of the Conversation?`, conversation);
    expect(await questionsOf(tablet, conversation)).toHaveLength(MAX_CONVERSATION_QUESTIONS);

    const asked = provider.requests.length;
    expect(await ask(tablet, "One more?", conversation)).toEqual({ status: 409, body: { code: "conversationFull", message: expect.stringContaining("10 Questions") } });
    expect(provider.requests).toHaveLength(asked);
    expect(await questionsOf(tablet, conversation)).toHaveLength(MAX_CONVERSATION_QUESTIONS);
    // A new Conversation takes it.
    const fresh = await askAndAnswer(tablet, "One more?");
    expect(fresh.conversationId).not.toBe(conversation);
  });

  it("finishes and stores an answer whose tablet dropped off mid-answer, and a later read of the Conversation returns it whole", async () => {
    const machine = await api.createMachine("Belmont Dropped", belmont.id);
    const dropped = tablets.syncing(machine, server, { api: emptyLibrary("77203") });
    await welcomed(dropped);
    provider.reset();
    provider.script({ text: "Written while the tablet was away.", hold: true });
    const asked = await ask(dropped, "Still there?");
    const { questionId, conversationId } = asked.body as { questionId: string; conversationId: string };
    await expect.poll(() => textOf(pieces(dropped, questionId))).toBe("Written while the tablet was away.");

    // The connection goes, and the plugin connects anew: the Question's pieces were for the connection that asked.
    const before = connections(dropped).length;
    dropped.dropConnections();
    await expect.poll(() => connections(dropped).slice(before), { timeout: 30_000 }).toEqual([false, true]);
    expect((await questionsOf(dropped, conversationId))[0]).toMatchObject({ questionId, ended: null });
    provider.release();

    await expect.poll(async () => (await questionsOf(dropped, conversationId))[0]?.ended, { timeout: 30_000 }).toBe("finished");
    expect(await questionsOf(dropped, conversationId)).toEqual([
      { questionId, question: "Still there?", answer: "Written while the tablet was away.", ended: "finished", lastPiece: expect.any(Number), askedAt: expect.any(String) },
    ]);
    expect(await stored(questionId)).toMatchObject({ answer: "Written while the tablet was away.", ended: "finished", failure: null });
    // No end was pushed: the read is how the Skin learnt of it.
    expect(pieces(dropped, questionId).some((piece) => piece.piece === "end")).toBe(false);
    await dropped.unload();
  });

  it("with two instances: a Question asked on one is read, mid-answer, and stopped on the other", async () => {
    const machine = await api.createMachine("Belmont Moved", belmont.id);
    const asking = tablets.syncing(machine, server, { api: emptyLibrary("77204") });
    await welcomed(asking);
    provider.reset();
    provider.script({ text: "Half an answer, from the first instance", hold: true });
    const asked = await ask(asking, "Which instance answers?");
    const { questionId, conversationId } = asked.body as { questionId: string; conversationId: string };
    await expect.poll(() => textOf(pieces(asking, questionId))).toBe("Half an answer, from the first instance");

    // The tablet connects to the other instance, as after a deploy moves it: the Question goes on where it was asked.
    const moved = await asking.reload({ settings: { ...settingsFor({ token: machine.token, serverUrl: other.url }), PollSeconds: 5 } });
    try {
      await welcomed(moved);
      // Read on the other instance, from the row the first writes.
      await expect.poll(async () => (await questionsOf(moved, conversationId))[0]?.answer, { timeout: 15_000 }).toBe("Half an answer, from the first instance");
      expect((await questionsOf(moved, conversationId))[0]).toMatchObject({ questionId, ended: null });

      // Stopped on the other instance, which tells the first.
      expect(await stop(moved, questionId)).toEqual({ status: 200, body: { questionId, ended: null } });
      await expect.poll(async () => (await questionsOf(moved, conversationId))[0]?.ended, { timeout: 30_000 }).toBe("stopped");
      expect((await questionsOf(moved, conversationId))[0]).toMatchObject({ answer: "Half an answer, from the first instance", ended: "stopped" });
      expect(await stored(questionId)).toMatchObject({ answer: "Half an answer, from the first instance", ended: "stopped", failure: null });
      // The provider's request was ended with it, and the Machine asks again, on the other instance.
      provider.reset();
      const next = await askAndAnswer(moved, "And now?", conversationId);
      expect(textOf(next.answer)).toBe(DEFAULT_TEXT);
    } finally {
      await moved.unload();
    }
  });

  it("stops a Question asked to stop while its instance was not listening, once it listens again", async () => {
    const machine = await api.createMachine("Belmont Unheard", belmont.id);
    const asking = tablets.syncing(machine, server, { api: emptyLibrary("77205") });
    try {
      await welcomed(asking);
      provider.reset();
      provider.script({ text: "Half an answer, unheard", hold: true });
      const asked = await ask(asking, "Is anyone listening?");
      const { questionId } = asked.body as { questionId: string };
      await expect.poll(() => textOf(pieces(asking, questionId))).toBe("Half an answer, unheard");

      // Every instance loses its listening connection, so the Stop's notification reaches none: the row holds it.
      const notListening = () => server.output().split("Not listening for access changes").length - 1;
      const before = notListening();
      await database.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND query LIKE 'LISTEN %'");
      await expect.poll(notListening).toBeGreaterThan(before);
      expect(await stop(asking, questionId)).toEqual({ status: 200, body: { questionId, ended: null } });

      const answer = await answered(asking, questionId);
      expect(answer.at(-1)).toMatchObject({ piece: "end", ended: "stopped" });
      expect(await stored(questionId)).toMatchObject({ answer: "Half an answer, unheard", ended: "stopped", failure: null });
    } finally {
      await asking.unload();
    }
  });
});

describe("A Machine's limits on Questions", { timeout: 180_000 }, () => {
  // A Question may take 3 s here, and a Machine ask 4 an hour.
  const limits = { QUESTION_TIME_LIMIT_SECONDS: "3", QUESTIONS_PER_HOUR: "4" };
  let provider: FakeProvider;
  let server: TestServer;
  let api: AdminApi;
  let belmont: LocationView;
  let database: Awaited<ReturnType<TestServer["connectDatabase"]>>;

  runAsSteps();

  async function stored(questionId: string): Promise<Record_> {
    const { rows } = await database.query("SELECT * FROM questions WHERE id = $1", [questionId]);
    return rows[0] as Record_;
  }

  beforeAll(async () => {
    provider = await startFakeProvider();
    server = await startTestServer({ env: { ...env, ...limits, ...providerEnv(provider) } });
    database = await server.connectDatabase();
    api = await AdminApi.setUp(server.url);
    belmont = await api.createLocation("Belmont", CHICAGO);
    await api.send("PATCH", `/locations/${belmont.id}`, { answersQuestions: true });
  });
  afterAll(async () => {
    provider?.release();
    await database?.end();
    await tablets.unloadAll();
    await server?.stop();
    await provider?.close();
  });

  it("ends a Question past its time limit as failed, as out of time, with what was written, and the Machine can ask again", async () => {
    const machine = await api.createMachine("Belmont Slow", belmont.id);
    const tablet = tablets.syncing(machine, server, { api: emptyLibrary("77211") });
    await welcomed(tablet);
    provider.script({ text: "Too slow an answer", hold: true });
    const asked = await ask(tablet, "Will this take long?");
    const { questionId, conversationId } = asked.body as { questionId: string; conversationId: string };
    const answer = await answered(tablet, questionId);
    expect(textOf(answer)).toBe("Too slow an answer");
    expect(answer.at(-1)).toEqual({ questionId, number: answer.length, piece: "end", ended: "failed", reason: "timeLimit" });
    const row = await stored(questionId);
    expect(row).toMatchObject({ answer: "Too slow an answer", ended: "failed", failure: "timeLimit" });
    // At its limit, by PostgreSQL's clock, and not before.
    expect((row.ended_at as Date).getTime() - (row.asked_at as Date).getTime()).toBeGreaterThanOrEqual(2_900);
    expect((await questionsOf(tablet, conversationId))[0]).toMatchObject({ ended: "failed", reason: "timeLimit" });

    provider.reset();
    const next = await askAndAnswer(tablet, "And this?", conversationId);
    expect(next.answer.at(-1)).toMatchObject({ ended: "finished" });
    await tablet.unload();
  });

  let limited: SimulatedTablet;
  let conversation: string;

  it("ends a Question whose instance died as failed once its time is up, so its Machine is not left blocked", async () => {
    const doomed = await startTestServer({ sharing: server, env: { ...env, ...limits, ...providerEnv(provider) } });
    const machine = await api.createMachine("Belmont Orphaned", belmont.id);
    const asking = tablets.syncing(machine, doomed, { api: emptyLibrary("77212") });
    await welcomed(asking);
    provider.reset();
    provider.script({ text: "Written before the instance died", hold: true });
    const asked = await ask(asking, "Will the instance last?");
    const { questionId, conversationId } = asked.body as { questionId: string; conversationId: string };
    conversation = conversationId;
    await expect.poll(async () => (await stored(questionId)).answer, { timeout: 15_000 }).toBe("Written before the instance died");
    await doomed.kill();
    expect(await stored(questionId)).toMatchObject({ ended: null });

    // On the instance that is left: refused while the dead one's Question is within its time, then ended as failed by
    // whichever of a read and an ask comes first after it.
    limited = await asking.reload({ settings: { ...settingsFor({ token: machine.token, serverUrl: server.url }), PollSeconds: 5 } });
    await welcomed(limited);
    await expect.poll(async () => (await questionsOf(limited, conversationId))[0]?.ended, { timeout: 30_000 }).toBe("failed");
    expect((await questionsOf(limited, conversationId))[0]).toMatchObject({ questionId, answer: "Written before the instance died", ended: "failed", reason: "timeLimit" });
    expect(await stored(questionId)).toMatchObject({ ended: "failed", failure: "timeLimit", ended_at: expect.any(Date) });

    provider.reset();
    const next = await askAndAnswer(limited, "And on this instance?", conversationId);
    expect(next.answer.at(-1)).toMatchObject({ ended: "finished" });
  });

  it("lets a Machine ask a set number of Questions an hour, counted from the stored Questions whichever instance took them and however they ended, and refuses one over it with its own reason", async () => {
    // Two so far: the one the dead instance took, which failed, and the one after. Two more make the four it may ask.
    for (const question of ["A third?", "A fourth?"]) await askAndAnswer(limited, question, conversation);
    const asked = provider.requests.length;
    expect(await ask(limited, "A fifth?", conversation)).toEqual({ status: 429, body: { code: "tooManyQuestions", message: expect.any(String) } });
    expect(await ask(limited, "A fifth?")).toMatchObject({ status: 429, body: { code: "tooManyQuestions" } });
    expect(provider.requests).toHaveLength(asked);

    // The hour is the last one: once the first Question is over an hour old, another is taken.
    const { rows } = await database.query("UPDATE questions SET asked_at = asked_at - interval '61 minutes' WHERE id = (SELECT id FROM questions WHERE conversation_id = $1 ORDER BY asked_at LIMIT 1) RETURNING id", [conversation]);
    expect(rows).toHaveLength(1);
    expect((await askAndAnswer(limited, "A fifth?", conversation)).answer.at(-1)).toMatchObject({ ended: "finished" });
    expect(await ask(limited, "A sixth?", conversation)).toMatchObject({ status: 429, body: { code: "tooManyQuestions" } });
    await limited.unload();
  });
});
