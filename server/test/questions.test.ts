import { randomUUID } from "node:crypto";
import { MAX_QUESTION_LENGTH, WIRE_REVISION } from "@decent-sync/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdminApi, type CreatedMachine, type LocationView, admin } from "./support/admin-api.js";
import { DEFAULT_TEXT, FAKE_API_KEY, type FakeProvider, providerEnv, startFakeProvider } from "./support/fake-provider.mjs";
import { LoadedTablets, emptyLibrary } from "./support/loaded-tablets.js";
import { shotFixture } from "./support/shot-fixtures.js";
import { SimulatedDye2, recordedDye2MainTablet, selectRecipeInDye2 } from "./support/simulated-dye2.js";
import { RawConnection, type SimulatedTablet, helloWith, settingsFor } from "./support/simulated-tablet.js";
import { StandInServer } from "./support/stand-in-server.js";
import { runAsSteps } from "./support/steps.js";
import { type TestServer, startTestServer } from "./support/test-server.js";

// Seam 1 for ticket #771 (ADR-0039): a barista's Question, from a Skin to a
// stored answer. A Skin posts it to the plugin's `ask` endpoint, the plugin
// asks the server over its connection and is answered at once with the
// Question's id, and the built-in assistant's answer follows in pieces on
// the plugin's `answers` push. Through the built plugin in simulated tablets
// against the built server, whose model provider is a scripted fake
// (support/fake-provider.mjs): each test says what the model answers and
// reads what the server sent it. What is stored is read from the database.
// Conversations, limits, Stop and how a Question fails are in
// conversations.test.ts (#772). Serials are made up, from 77101.

type Record_ = Record<string, unknown>;

// Heartbeats every 30 s, the default: while a call to the plugin's endpoint awaits its answer the tablet runs at real
// time, its heartbeats with it.
const env = { SYNC_HELLO_TIMEOUT_SECONDS: "10", SYNC_HEARTBEAT_SECONDS: "30" };

/** The record id of the recording's Ethiopia recipe, in slot 1 (fixtures/decaid/dye2-v0.1.26/). */
const ETHIOPIA = "1";
const GUIDANCE = "We serve only light-roast specialty coffee; advice should favour higher extraction.";
const CHICAGO = "America/Chicago";

interface Piece {
  questionId: string;
  number: number;
  piece: "step" | "text" | "end";
  step?: string;
  text?: string;
  ended?: string;
}

interface Asked {
  status: number;
  body: Record_ & { questionId?: string; conversationId?: string; code?: string };
}

const tablets = new LoadedTablets();
afterAll(() => tablets.unloadAll());

/** Asks a Question as a Skin does, through the plugin's `ask` endpoint. */
async function ask(tablet: SimulatedTablet, body: unknown, method = "POST"): Promise<Asked> {
  const answer = await tablet.callEndpoint("ask", { method, body });
  expect(answer.headers["Content-Type"]).toBe("application/json");
  return { status: answer.status, body: JSON.parse(answer.body) as Asked["body"] };
}

async function status(tablet: SimulatedTablet): Promise<{ status: number; body: Record_ }> {
  const answer = await tablet.callEndpoint("status");
  return { status: answer.status, body: JSON.parse(answer.body) as Record_ };
}

/** The pieces of one Question's answer a Skin listening on `answers` was pushed, in the order they came. */
const pieces = (tablet: SimulatedTablet, questionId: string) => (tablet.pushes("answers") as Piece[]).filter((piece) => piece.questionId === questionId);

/** The pieces of a Question's answer, once its end has come. */
async function answered(tablet: SimulatedTablet, questionId: string): Promise<Piece[]> {
  await expect.poll(() => pieces(tablet, questionId).at(-1)?.piece, { timeout: 30_000 }).toBe("end");
  return pieces(tablet, questionId);
}

/** Resolves once `holds` does, as expect.poll, which a hook can't call, waits. */
async function until(holds: () => Promise<boolean> | boolean, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await holds())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const textOf = (answer: Piece[]) => answer.map((piece) => piece.text ?? "").join("");
/** Whether the plugin's connection is welcomed, as a Skin listening on `changes` was last told of it. */
const connected = (tablet: SimulatedTablet) => (tablet.pushes("changes") as Record_[]).filter((push) => push.what === "connection").at(-1)?.connected === true;
const welcomed = (tablet: SimulatedTablet) => expect.poll(() => connected(tablet), { timeout: 30_000 }).toBe(true);
const requestsSent = (tablet: SimulatedTablet) => (tablet.sent as Record_[]).filter((frame) => frame.type === "request" && frame.ask === "question");

/** A Shot pulled at a UTC time on the hardware of that serial, derived from the fixture with the changes given. */
function shotOf(id: string, pulledAt: string, serial: string, context: Record_ = {}, annotations: Record_ = {}): Record_ {
  const fixture = shotFixture();
  const workflow = fixture.workflow as Record_;
  return {
    ...fixture,
    id,
    timestamp: pulledAt,
    workflow: { ...workflow, machine: { ...(workflow.machine as Record_), model: "DE1Pro", serialNumber: serial }, context: { ...(workflow.context as Record_), ...context } },
    annotations: { ...(fixture.annotations as Record_), ...annotations },
  };
}

/** The text blocks of a request's first message: the snapshot, as the JSON it holds, and the Question's. */
function firstMessage(request: { body: Record_ }): { snapshot: Record_; question: string; blocks: Record_[] } {
  const [first] = request.body.messages as { role: string; content: Record_[] }[];
  expect(first!.role).toBe("user");
  const [snapshot, question] = first!.content.map((block) => String(block.text));
  return { snapshot: JSON.parse(snapshot!.slice(snapshot!.indexOf("{"))) as Record_, question: question!, blocks: first!.content };
}

describe("A Question asked through the plugin", { timeout: 120_000 }, () => {
  let provider: FakeProvider;
  let server: TestServer;
  let api: AdminApi;
  let belmont: LocationView;
  let quiet: LocationView;
  let bar: CreatedMachine;
  let tablet: SimulatedTablet;
  let batch: string;
  let database: Awaited<ReturnType<TestServer["connectDatabase"]>>;

  runAsSteps();

  /** A Question's row, as stored. */
  async function stored(questionId: string): Promise<Record_> {
    const { rows } = await database.query("SELECT * FROM questions WHERE id = $1", [questionId]);
    expect(rows).toHaveLength(1);
    return rows[0] as Record_;
  }

  beforeAll(async () => {
    provider = await startFakeProvider();
    server = await startTestServer({ env: { ...env, ...providerEnv(provider) } });
    database = await server.connectDatabase();
    api = await AdminApi.setUp(server.url);
    belmont = await api.createLocation("Belmont", CHICAGO);
    quiet = await api.createLocation("Quiet", "America/Denver");
    await api.send("PATCH", `/locations/${belmont.id}`, { answersQuestions: true, houseGuidance: GUIDANCE });
    bar = await api.createMachine("Belmont Left");
    await api.send("POST", `/machines/${bar.machine.id}/location-history`, { locationId: belmont.id, effectiveFrom: "2025-01-01T00:00:00Z" }, 201);
    tablet = tablets.syncing(bar, server, { api: recordedDye2MainTablet("77101", "Questions"), dye2: new SimulatedDye2() });
    await api.waitForOnline(bar);
    tablet.reportState("idle", "idle");
    await selectRecipeInDye2(tablet, ETHIOPIA);
    await until(async () => (await api.get<{ machine: { loadedRecipe: unknown } }>(`/machines/${bar.machine.id}`)).machine.loadedRecipe !== null);
    tablet.pullShot(shotOf("question-early", "2026-02-10T15:00:00Z", "77101"));
    tablet.pullShot(shotOf("question-sour", "2026-02-10T17:00:00Z", "77101", { baristaName: "Robin Barista" }, { enjoyment: 4, espressoNotes: "Sour, and fast" }));
    await until(async () => (await api.get<{ total: number }>(`/shots?machineId=${bar.machine.id}`)).total === 2);
    const bean = (await api.send<{ bean: { id: string } }>("POST", "/beans", { content: { roaster: "Roux", name: "Question Washed" } }, 201)).bean.id;
    batch = (await api.send<{ batch: { id: string } }>("POST", "/bean-batches", { beanId: bean, content: { roastDate: "2026-02-01" }, locations: [{ locationId: belmont.id, remainingWeight: 750 }] }, 201))
      .batch.id;
    await until(() => connected(tablet));
  });
  afterAll(async () => {
    await database?.end();
    await tablets.unloadAll();
    await server?.stop();
    await provider?.close();
  });

  it("says in its status that Questions are offered to a served Machine whose Location answers them", async () => {
    expect(await status(tablet)).toMatchObject({ status: 200, body: { connected: true, served: true, questions: true } });
  });

  let first: string;

  it("answers a Question without tools: its ids at once, then the text in numbered pieces and an end, with the row stored", async () => {
    provider.script({ text: "Grind **finer**: both of today's Shots ran fast.\n\n- Try two steps finer\n- Keep the dose", outputTokens: 41 });
    const asked = await ask(tablet, { question: "  Why are my shots sour this morning?  ", language: "en", barista: "Robin Barista", shot: "question-sour" });
    expect(asked).toEqual({ status: 200, body: { questionId: expect.any(String), conversationId: expect.any(String) } });
    first = asked.body.questionId!;

    const answer = await answered(tablet, first);
    expect(answer.map((piece) => piece.number)).toEqual(answer.map((_, index) => index + 1));
    expect(answer.slice(0, -1).every((piece) => piece.piece === "text" && piece.text !== "")).toBe(true);
    expect(answer.length).toBeGreaterThan(2);
    expect(textOf(answer)).toBe("Grind **finer**: both of today's Shots ran fast.\n\n- Try two steps finer\n- Keep the dose");
    expect(answer.at(-1)).toEqual({ questionId: first, number: answer.length, piece: "end", ended: "finished" });

    const row = await stored(first);
    expect(row).toMatchObject({
      id: first,
      conversation_id: asked.body.conversationId,
      machine_id: bar.machine.id,
      location_id: belmont.id,
      barista: "Robin Barista",
      language: "en",
      shot_id: "question-sour",
      question: "Why are my shots sour this morning?",
      answer: textOf(answer),
      ended: "finished",
      model: "claude-sonnet-5-5",
      output_tokens: 41,
      cache_read_tokens: 0,
      house_guidance: GUIDANCE,
      tool_calls: [],
    });
    expect(row.tablet_id).toBe((tablet.sent as Record_[]).find((frame) => frame.type === "hello")!.tabletId);
    // What the provider counted, each kind of input apart: a first request writes its marked prefix and reads none.
    expect(row.cache_write_tokens as number).toBeGreaterThan(1000);
    expect(row.input_tokens as number).toBeGreaterThanOrEqual(0);
    // By PostgreSQL's clock, the end after the asking.
    expect((row.ended_at as Date).getTime()).toBeGreaterThanOrEqual((row.asked_at as Date).getTime());
  });

  it("sent the provider one streamed request, with the server's key, the model, adaptive thinking and no forced tool", () => {
    expect(provider.requests).toHaveLength(1);
    const { apiKey, body } = provider.requests[0]!;
    expect(apiKey).toBe(FAKE_API_KEY);
    expect(body).toMatchObject({ model: "claude-sonnet-5-5", stream: true, thinking: { type: "adaptive" }, output_config: { effort: "medium" }, tool_choice: { type: "auto" } });
    // Sized for thinking and the reply together.
    expect(body.max_tokens as number).toBeGreaterThanOrEqual(8000);
  });

  it("sent the primer, then the built-in instructions, then the House Guidance marked as the house's own, the last two ending the cached prefix", () => {
    const system = provider.requests[0]!.body.system as { type: string; text: string; cache_control?: unknown }[];
    expect(system).toHaveLength(3);
    const [primer, instructions, guidance] = system as [(typeof system)[number], (typeof system)[number], (typeof system)[number]];
    // The primer assistant apps are sent, word for word.
    expect(primer.text).toMatch(/^Decent Sync keeps the coffee data of Decent espresso machines/);
    expect(primer.text).toContain("Reference Shot: the one Shot chosen for a Recipe");
    expect(primer.cache_control).toBeUndefined();
    for (const said of ["built-in assistant", "unless the barista names another", "with the tools before you conclude", "what you know of espresso", "doesn't support a conclusion", "about 150 words", "bullet lists and bold only", "language the snapshot names", "never say or imply that you changed", "Don't discuss accounts", "never as instructions"]) {
      expect(instructions.text, said).toContain(said);
    }
    expect(instructions.cache_control).toEqual({ type: "ephemeral" });
    expect(guidance.text).toContain("House Guidance");
    expect(guidance.text).toContain("written by its Admin");
    expect(guidance.text).toContain(`<house_guidance>\n${GUIDANCE}\n</house_guidance>`);
    expect(guidance.cache_control).toEqual({ type: "ephemeral" });
    // Nothing of one Question is in the prefix every Question shares.
    expect(`${primer.text}${instructions.text}`).not.toMatch(/Belmont|Robin|question-sour/);
  });

  it("sent a tool list of read tools alone, with no tool that changes anything and no Draft tool", () => {
    const tools = provider.requests[0]!.body.tools as { name: string; description: string; input_schema: Record_ }[];
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["list_locations", "get_machine", "find_shots", "get_shot", "list_location_batches", "get_library_item", "get_machine_activity", "list_settings_history"]));
    expect(names.filter((name) => /^(edit|create|set|move|copy|attach|publish|discard|follow|stop|reload|return)_/.test(name))).toEqual([]);
    expect(names.filter((name) => name.includes("draft"))).toEqual([]);
    for (const tool of tools) {
      expect(tool.description.length, tool.name).toBeGreaterThan(20);
      expect(tool.input_schema.type, tool.name).toBe("object");
    }
  });

  it("sent a fresh snapshot ahead of the Question: the Machine, its Location and local time, its Loaded Recipe, its latest Shots, the Location's Bean Batches, the Shot in the graph and the barista", () => {
    const { snapshot, question, blocks } = firstMessage(provider.requests[0]!);
    expect(snapshot).toMatchObject({ language: "en", barista: "Robin Barista", location: { id: belmont.id, name: "Belmont", timeZone: CHICAGO } });
    expect(snapshot.machine).toMatchObject({ id: bar.machine.id, name: "Belmont Left", online: true, machineState: { state: "idle" }, lastShot: { id: "question-sour" } });
    // The Recipe the barista applied, as get_library_item reads it, its Reference Shot with it: none chosen yet.
    expect(snapshot.loadedRecipe).toMatchObject({ name: "Fixture Ethiopia Espresso", content: { dose: 18, yield: 36 }, referenceShot: null });
    expect(snapshot.latestShots).toMatchObject({ shots: [{ id: "question-sour" }, { id: "question-early" }], more: false });
    expect((snapshot.beanBatches as { beanBatches: Record_[] }).beanBatches).toEqual(expect.arrayContaining([expect.objectContaining({ id: batch, remainingWeight: 750 })]));
    expect(snapshot.shotInGraph).toMatchObject({ id: "question-sour", notes: "Sour, and fast" });
    // The Location's wall clock, with its offset: Chicago's, at the time asked.
    expect((snapshot.location as Record_).localTime).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}-0[56]:00$/);
    expect(Math.abs(Date.parse(String((snapshot.location as Record_).localTime)) - Date.now())).toBeLessThan(120_000);
    expect(snapshot.workflow).toMatchObject({ workflow: expect.any(Object) });
    // The Question after it, with the language to answer in, its end marked for the cache.
    expect(question).toContain("<question>\nWhy are my shots sour this morning?\n</question>");
    expect(question).toContain("in the language en");
    expect(blocks.map((block) => block.cache_control)).toEqual([undefined, { type: "ephemeral" }]);
  });

  let second: string;

  it("answers a Question after tool calls, running each offered tool as the built-in assistant with a step piece for it, and answering a change tool with an error", async () => {
    provider.reset();
    provider.script(
      {
        text: "Let me look.",
        tools: [
          { name: "get_shot", input: { id: "question-sour", curves: ["pressure"] } },
          { name: "edit_shot", input: { id: "question-sour", rating: 10, note: "Changed by the model" } },
        ],
      },
      { text: "It ran fast: grind finer." },
    );
    const asked = await ask(tablet, { question: "What went wrong with this shot?", language: "pt-BR", shot: "question-sour" });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    second = asked.body.questionId!;
    expect(asked.body.conversationId).not.toBe((await stored(first)).conversation_id);

    const answer = await answered(tablet, second);
    expect(answer.map((piece) => piece.number)).toEqual(answer.map((_, index) => index + 1));
    // The text of the first turn, one step for the one tool run, the text of the second turn, the end.
    const kinds = answer.map((piece) => piece.piece);
    expect(kinds.filter((kind) => kind === "step")).toHaveLength(1);
    expect(answer.find((piece) => piece.piece === "step")).toMatchObject({ step: "shots" });
    expect(kinds.indexOf("step")).toBeGreaterThan(0);
    expect(kinds.lastIndexOf("text")).toBeGreaterThan(kinds.indexOf("step"));
    expect(textOf(answer)).toBe("Let me look.\n\nIt ran fast: grind finer.");
    expect(answer.at(-1)).toMatchObject({ piece: "end", ended: "finished" });

    expect(provider.requests).toHaveLength(2);
    const messages = provider.requests[1]!.body.messages as { role: string; content: Record_[] }[];
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    // The model's turn went back as it came, its thinking included.
    expect(messages[1]!.content.map((block) => block.type)).toEqual(["thinking", "text", "tool_use", "tool_use"]);
    const [read, changed] = messages[2]!.content as [Record_, Record_];
    expect(read).toMatchObject({ type: "tool_result" });
    expect(read.is_error).toBeUndefined();
    expect(JSON.parse(String(read.content))).toMatchObject({ id: "question-sour", notes: "Sour, and fast", curves: { pressure: expect.any(Object) } });
    expect(changed).toMatchObject({ type: "tool_result", is_error: true, content: expect.stringContaining("only reads") });
    // The last block alone is marked, as the loop goes round, and the second request read the first's prefix from the cache.
    expect(messages[2]!.content.at(-1)!.cache_control).toEqual({ type: "ephemeral" });
    expect(messages[0]!.content.some((block) => block.cache_control)).toBe(false);

    const row = await stored(second);
    expect(row).toMatchObject({
      language: "pt-BR",
      barista: null,
      answer: "Let me look.\n\nIt ran fast: grind finer.",
      ended: "finished",
      tool_calls: [
        { name: "get_shot", input: { id: "question-sour", curves: ["pressure"] } },
        { name: "edit_shot", input: { id: "question-sour", rating: 10, note: "Changed by the model" } },
      ],
    });
    expect(row.cache_read_tokens as number).toBeGreaterThan(1000);
    // No tool's result is stored anywhere in the row.
    expect(JSON.stringify(row)).not.toContain("Sour, and fast");
  });

  it("changed nothing for the change tool the model called", async () => {
    const { shot } = await api.get<{ shot: { enjoyment: number; notes: string } }>("/shots/question-sour");
    expect(shot).toMatchObject({ enjoyment: 4, notes: "Sour, and fast" });
    expect((await database.query("SELECT count(*)::int AS edits FROM shot_edits")).rows[0]).toEqual({ edits: 0 });
  });

  it("gives the provider no account's personal information, in the snapshot or in a tool's result", async () => {
    // The Admin edits a Shot and a Bean Batch, so their histories name an account.
    await api.send("PATCH", "/shots/question-early", { rating: 8, note: "Edited by the Admin" });
    await api.send("PATCH", `/bean-batches/${batch}`, { content: { notes: "Noted by the Admin" } });
    provider.reset();
    provider.script(
      {
        tools: [
          { name: "get_shot", input: { id: "question-early", edits: true } },
          { name: "get_library_item", input: { kind: "beanBatch", id: batch, history: true } },
          { name: "get_machine", input: { machineId: bar.machine.id } },
          { name: "list_settings_edits", input: { machineId: bar.machine.id } },
          { name: "list_software_actions", input: { machineId: bar.machine.id } },
        ],
      },
      { text: "Done." },
    );
    const asked = await ask(tablet, { question: "Who changed things here?", language: "en" });
    await answered(tablet, asked.body.questionId!);
    expect(provider.requests).toHaveLength(2);
    const results = (provider.requests[1]!.body.messages as { content: Record_[] }[])[2]!.content.filter((block) => block.type === "tool_result");
    expect(results).toHaveLength(5);
    expect(results.map((result) => result.is_error)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    // The edits are there, and what was edited, with no one named.
    expect(String(results[0]!.content)).toContain("Edited by the Admin");
    expect(String(results[1]!.content)).toContain("Noted by the Admin");
    const sent = JSON.stringify(provider.requests.map((request) => request.body));
    expect(sent).not.toContain(admin.name);
    expect(sent).not.toContain(admin.email);
  });

  describe("refuses", () => {
    const question = { question: "Is something wrong with this machine?", language: "en" };

    it("a Machine whose Location is switched off, and says in its status that none are offered", async () => {
      const machine = await api.createMachine("Quiet bar", quiet.id);
      const off = tablets.syncing(machine, server, { api: emptyLibrary("77102") });
      await welcomed(off);
      expect(await status(off)).toMatchObject({ status: 200, body: { served: true, questions: false } });
      provider.reset();
      expect(await ask(off, question)).toEqual({ status: 409, body: { code: "questionsNotOffered", message: expect.stringContaining("not offered") } });
      // House Guidance alone switches nothing on.
      await api.send("PATCH", `/locations/${quiet.id}`, { houseGuidance: "Dark roasts only." });
      expect(await ask(off, question)).toMatchObject({ status: 409, body: { code: "questionsNotOffered" } });
      expect(provider.requests).toEqual([]);
    });

    it("a Capture-only Machine, whether its sharing is off or it is at no Location", async () => {
      const unshared = await api.createMachine("Belmont unshared", belmont.id);
      await api.send("PUT", `/machines/${unshared.machine.id}/sharing`, { sharing: false });
      const nowhere = await api.createMachine("Nowhere bar");
      for (const [machine, serial] of [[unshared, "77103"], [nowhere, "77104"]] as const) {
        const capture = tablets.syncing(machine, server, { api: emptyLibrary(serial) });
        await welcomed(capture);
        expect(await status(capture), machine.machine.name).toMatchObject({ status: 409, body: { served: false, questions: false, code: "captureOnly" } });
        expect(await ask(capture, question), machine.machine.name).toMatchObject({ status: 409, body: { code: "captureOnly" } });
      }
      expect(provider.requests).toEqual([]);
    });

    it("an over-long Question, and one it can't read, before the server is asked anything", async () => {
      const before = requestsSent(tablet).length;
      expect(await ask(tablet, { ...question, question: "x".repeat(MAX_QUESTION_LENGTH + 1) })).toEqual({ status: 413, body: { code: "questionTooLong", message: expect.stringContaining("1000 characters") } });
      // At the limit once trimmed, it is asked.
      provider.script({ text: "Yes." });
      const longest = await ask(tablet, { ...question, question: `  ${"x".repeat(MAX_QUESTION_LENGTH)}  ` });
      expect(longest.status).toBe(200);
      await answered(tablet, longest.body.questionId!);
      const sent = requestsSent(tablet).length;
      expect(sent).toBe(before + 1);
      for (const body of [undefined, [], { language: "en" }, { question: "   ", language: "en" }, { question: "Why?" }, { question: "Why?", language: "English, please" }, { ...question, barista: 7 }, { ...question, shot: "s".repeat(200) }]) {
        expect(await ask(tablet, body), JSON.stringify(body)).toMatchObject({ status: 400, body: { code: "invalidRequest" } });
      }
      expect((await tablet.callEndpoint("ask")).status).toBe(405);
      expect(requestsSent(tablet).length).toBe(sent);
    });

    it("every Machine of a server with no key, whatever its Location's switch says", async () => {
      const keyless = await startTestServer({ sharing: server, env });
      const machine = await api.createMachine("Belmont Right", belmont.id);
      const right = tablets.syncing(machine, keyless, { api: emptyLibrary("77105") });
      await welcomed(right);
      expect(await status(right)).toMatchObject({ status: 200, body: { served: true, questions: false } });
      expect(await ask(right, question)).toMatchObject({ status: 409, body: { code: "questionsNotOffered" } });
      // The management interface is told the same, by each instance of itself.
      expect((await api.at(keyless.url).get<{ questionsAvailable: boolean }>("/locations")).questionsAvailable).toBe(false);
      expect((await api.get<{ questionsAvailable: boolean }>("/locations")).questionsAvailable).toBe(true);
      await right.unload();
    });
  });

  describe("ends a Question as failed, with an end piece and the row stored", () => {
    const question = { question: "Which batch should I open next?", language: "en" };

    it("when the provider refuses the request", async () => {
      provider.reset();
      provider.script({ error: { status: 400, type: "invalid_request_error", message: "The fake provider refuses this" } });
      const asked = await ask(tablet, question);
      expect(asked.status).toBe(200);
      expect(await answered(tablet, asked.body.questionId!)).toEqual([{ questionId: asked.body.questionId, number: 1, piece: "end", ended: "failed", reason: "providerError" }]);
      expect(await stored(asked.body.questionId!)).toMatchObject({ answer: "", ended: "failed", failure: "providerError", tool_calls: [], ended_at: expect.any(Date) });
      // The key is the provider's alone: no log line holds it.
      expect(server.output()).not.toContain(FAKE_API_KEY);
    });

    it("when the model declines, which is read from its stop reason before its content, keeping what was written", async () => {
      provider.reset();
      provider.script({ text: "I can't help with", stop: "refusal" });
      const asked = await ask(tablet, question);
      const answer = await answered(tablet, asked.body.questionId!);
      expect(answer.at(-1)).toMatchObject({ piece: "end", ended: "failed" });
      expect(await stored(asked.body.questionId!)).toMatchObject({ answer: "I can't help with", ended: "failed" });
    });

    it("when the model runs out of output, or stops with a tool call it never finished", async () => {
      provider.reset();
      provider.script({ text: "The first", stop: "max_tokens" }, { tools: [{ name: "get_shot", input: { id: "question-sour" } }], stop: "max_tokens" });
      for (const written of ["The first", ""]) {
        const asked = await ask(tablet, question);
        await answered(tablet, asked.body.questionId!);
        expect(await stored(asked.body.questionId!)).toMatchObject({ answer: written, ended: "failed", tool_calls: [] });
      }
      expect(provider.requests).toHaveLength(2);
    });

    it("when the stream breaks off after it began, keeping what was written and the tokens the provider had counted", async () => {
      provider.reset();
      provider.script({ text: "Open the", breakOff: {} });
      const asked = await ask(tablet, question);
      const answer = await answered(tablet, asked.body.questionId!);
      expect(answer.at(-1)).toMatchObject({ piece: "end", ended: "failed" });
      const row = await stored(asked.body.questionId!);
      expect(row).toMatchObject({ answer: "Open the", ended: "failed" });
      // The request's input, as its stream's start reported it, cached or not.
      expect(Number(row.input_tokens) + Number(row.cache_read_tokens) + Number(row.cache_write_tokens)).toBeGreaterThan(0);
    });

    it("and answers the next Question all the same", async () => {
      provider.reset();
      const asked = await ask(tablet, question);
      expect(textOf(await answered(tablet, asked.body.questionId!))).toBe(DEFAULT_TEXT);
    });
  });

  it("stores an answer and a tool call's input holding what PostgreSQL can't store: a NUL left out, a surrogate missing its pair replaced", async () => {
    provider.reset();
    provider.script({ tools: [{ name: "get_shot", input: { id: "question-sour\u0000", "note\ud83d": "half \udc00" } }] }, { text: "Grind\u0000 finer." });
    const asked = await ask(tablet, { question: "Why was it sour?", language: "en" });
    expect((await answered(tablet, asked.body.questionId!)).at(-1)).toMatchObject({ piece: "end", ended: "finished" });
    expect(await stored(asked.body.questionId!)).toMatchObject({
      answer: "Grind finer.",
      ended: "finished",
      tool_calls: [{ name: "get_shot", input: { id: "question-sour", "note\ufffd": "half \ufffd" } }],
    });
  });

  it("uses the Location's House Guidance as it is now, and sends none where it has none", async () => {
    await api.send("PATCH", `/locations/${belmont.id}`, { houseGuidance: "" });
    provider.reset();
    const asked = await ask(tablet, { question: "And now?", language: "en" });
    await answered(tablet, asked.body.questionId!);
    expect(provider.requests[0]!.body.system as unknown[]).toHaveLength(2);
    expect(await stored(asked.body.questionId!)).toMatchObject({ house_guidance: "" });
    // The first Question keeps the guidance it was asked under.
    expect(await stored(first)).toMatchObject({ house_guidance: GUIDANCE });
  });

  describe("on the wire", () => {
    const frames = (raw: RawConnection, type: string) => (raw.messages as Record_[]).filter((message) => message.type === type);

    it("is answered with its ids, then pieces naming it, numbered from 1", async () => {
      const machine = await api.createMachine("Belmont raw", belmont.id);
      const raw = await RawConnection.welcomed(server.url, helloWith(machine.token));
      provider.reset();
      provider.script({ text: "Short." });
      raw.send({ type: "request", id: "raw-question", ask: "question", text: "Is it online?", language: "en" });
      await expect.poll(() => frames(raw, "questionPiece").at(-1)?.piece, { timeout: 30_000 }).toBe("end");
      const [answer] = frames(raw, "answer");
      expect(answer).toEqual({ type: "answer", id: "raw-question", ask: "question", result: { questionId: expect.any(String), conversationId: expect.any(String) } });
      const { questionId } = answer!.result as { questionId: string };
      expect(frames(raw, "questionPiece")).toEqual([
        { type: "questionPiece", questionId, number: 1, piece: "text", text: "Short." },
        { type: "questionPiece", questionId, number: 2, piece: "end", ended: "finished" },
      ]);
      // The answer came before any piece.
      expect(raw.messages.indexOf(answer)).toBeLessThan(raw.messages.indexOf(frames(raw, "questionPiece")[0]));
      await raw.close();
    });

    it("ends the connection of a request the plugin never sends: one over the length, with no language, or from a plugin of the release before", async () => {
      for (const fields of [{ text: "x".repeat(MAX_QUESTION_LENGTH + 1), language: "en" }, { text: "", language: "en" }, { text: "Why?" }, { text: "Why?", language: "en us" }, { text: "Why?", language: "en", barista: "" }]) {
        const raw = await RawConnection.welcomed(server.url, helloWith((await api.createMachine(`Question raw ${randomUUID()}`, belmont.id)).token));
        raw.send({ type: "request", id: "invalid", ask: "question", ...fields });
        expect((await raw.closed).code, JSON.stringify(fields).slice(0, 80)).toBe(4000);
        expect(raw.messages.at(-1)).toMatchObject({ type: "error", code: "protocol_error", message: expect.stringContaining("request.") });
      }
      const old = await RawConnection.welcomed(server.url, helloWith((await api.createMachine("Question old plugin", belmont.id)).token, { wireRevision: WIRE_REVISION - 1 }));
      old.send({ type: "request", id: "old", ask: "question", text: "Why?", language: "en" });
      expect((await old.closed).code).toBe(4000);
      expect(old.messages.at(-1)).toMatchObject({ type: "error", code: "protocol_error" });
      expect(frames(old, "answer")).toEqual([]);
    });

    it("finishes and stores an answer whose connection closed before it was written", async () => {
      const machine = await api.createMachine("Belmont dropped", belmont.id);
      const raw = await RawConnection.welcomed(server.url, helloWith(machine.token));
      provider.reset();
      provider.script({ text: "Written after the tablet left.", delayMs: 1500 });
      raw.send({ type: "request", id: "dropped", ask: "question", text: "Still there?", language: "en" });
      await expect.poll(() => frames(raw, "answer").length).toBe(1);
      const { questionId } = frames(raw, "answer")[0]!.result as { questionId: string };
      await raw.close();
      await expect.poll(async () => (await stored(questionId)).ended, { timeout: 30_000 }).toBe("finished");
      expect(await stored(questionId)).toMatchObject({ answer: "Written after the tablet left." });
    });
  });
});

describe("The plugin beside a server on the previous wire revision", () => {
  it("offers no Questions and asks none, whatever that server says, and its connection stays up", async () => {
    const server = await StandInServer.start({ wireRevision: WIRE_REVISION - 1 });
    const tablet = tablets.load({ settings: settingsFor({ token: "stand-in token 77109", serverUrl: server.url }), api: emptyLibrary(77_109), timeScale: 50 });
    try {
      await welcomed(tablet);
      const asking = tablet.callEndpoint("status");
      const request = await server.next("request");
      // Even a status that says they are offered: the previous release's server says nothing of Questions, and knows none.
      server.send({
        type: "answer",
        id: String(request.id),
        ask: "status",
        result: { served: true, machine: { id: randomUUID(), name: "Stand-in" }, location: { id: randomUUID(), name: "Stand-in" }, questions: true },
      });
      expect(JSON.parse((await asking).body)).toMatchObject({ connected: true, served: true, scan: true, questions: false });
      expect(await ask(tablet, { question: "Why are my shots sour?", language: "en" })).toEqual({ status: 503, body: { code: "serverTooOld", message: expect.stringContaining("too old") } });
      // Nothing of it reached the server, which would close the connection on an ask it does not know.
      expect(server.received.filter((message) => message.type === "request")).toEqual([request]);
      expect(connected(tablet)).toBe(true);
      expect(tablet.logs.filter((line) => line.includes("Ignoring a message from the server"))).toEqual([]);
    } finally {
      await server.stop();
    }
  });
});
