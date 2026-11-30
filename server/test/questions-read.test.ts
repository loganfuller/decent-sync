import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdminApi, type CreatedMachine, type LocationView, acceptInvite, admin, signIn } from "./support/admin-api.js";
import { ASSISTANT_ENV, Assistant, type TestApp, serveTestApp } from "./support/assistants.js";
import { type FakeProvider, providerEnv, startFakeProvider } from "./support/fake-provider.mjs";
import { LoadedTablets, emptyLibrary } from "./support/loaded-tablets.js";
import type { SimulatedTablet } from "./support/simulated-tablet.js";
import { runAsSteps } from "./support/steps.js";
import { type TestServer, startTestServer } from "./support/test-server.js";

// Seam 1 for ticket #773 (ADR-0039): the Questions asked, read. Questions
// are asked through the built plugin in simulated tablets at two Locations,
// of a scripted fake provider (support/fake-provider.mjs), and read back
// through the REST routes the Questions page uses, as an Admin, Staff and a
// Viewer, and through find_questions as an assistant app: the list newest
// first, its filters by Location, Machine, Conversation and time, each
// Location's token totals, a Question with its tool calls, House Guidance
// and Conversation, one still being answered, and one left with no end past
// its time. When a Question was asked is PostgreSQL's clock's, so the tests
// of dates move a stored Question's time there. Serials are made up, from
// 77301.

type Record_ = Record<string, unknown>;

const GUIDANCE = "We serve only light-roast specialty coffee; advice should favour higher extraction.";
/** A tool input with numbers finer than hundredths, which a Question gives back as the model gave them. */
const SHOT_WINDOW = { id: "sour-shot", window: { from: 12.345, until: 12.349 } };
const TOKENS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;

interface Listed extends Record<(typeof TOKENS)[number], number> {
  id: string;
  conversationId: string;
  askedAt: string;
  endedAt: string | null;
  ended: string | null;
  reason: string | null;
  machine: { id: string; name: string };
  location: { id: string; name: string; timeZone: string };
  barista: string | null;
  language: string;
  question: string;
  answer: string;
  model: string;
  toolCalls?: { name: string; input: unknown }[];
  houseGuidance?: string;
  shotId?: string | null;
}

interface ListPage {
  questions: Listed[];
  total: number;
  limit: number;
  offset: number;
}

interface Totals extends Record<(typeof TOKENS)[number], number> {
  location: { id: string; name: string; timeZone: string };
  questions: number;
}

interface Found {
  total: number;
  offset: number;
  more: boolean;
  questions: Listed[];
  totals: { locations: Totals[] };
}

interface Piece {
  questionId: string;
  piece: "step" | "text" | "end";
  text?: string;
}

const tablets = new LoadedTablets();
afterAll(() => tablets.unloadAll());

const pieces = (tablet: SimulatedTablet, questionId: string) => (tablet.pushes("answers") as Piece[]).filter((piece) => piece.questionId === questionId);
const connected = (tablet: SimulatedTablet) => (tablet.pushes("changes") as Record_[]).filter((push) => push.what === "connection").at(-1)?.connected === true;

/** Resolves once `holds` does, as expect.poll, which a hook can't call, waits. */
async function until(holds: () => Promise<boolean> | boolean, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await holds())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Asks a Question as a Skin does, and gives its ids at once. */
async function ask(tablet: SimulatedTablet, body: Record_): Promise<{ questionId: string; conversationId: string }> {
  const answer = await tablet.callEndpoint("ask", { method: "POST", body: { language: "en", ...body } });
  expect(answer.status, answer.body).toBe(200);
  return JSON.parse(answer.body) as { questionId: string; conversationId: string };
}

/** Asks a Question whose answer the provider was scripted with, and resolves with its ids once it has ended. */
async function asked(tablet: SimulatedTablet, body: Record_): Promise<{ questionId: string; conversationId: string }> {
  const ids = await ask(tablet, body);
  await until(() => pieces(tablet, ids.questionId).at(-1)?.piece === "end");
  return ids;
}

describe("The Questions asked, read through the REST API and by an assistant app", { timeout: 180_000 }, () => {
  let provider: FakeProvider;
  let server: TestServer;
  let api: AdminApi;
  let staff: AdminApi;
  let viewer: AdminApi;
  let app: TestApp;
  let assistant: Assistant;
  let database: Awaited<ReturnType<TestServer["connectDatabase"]>>;
  let belmont: LocationView;
  let harbor: LocationView;
  let left: CreatedMachine;
  let dock: CreatedMachine;
  let leftTablet: SimulatedTablet;
  let dockTablet: SimulatedTablet;
  /** The Questions asked, by what each is here for. */
  const q: Record<"sour" | "followUp" | "declined" | "old" | "running", { questionId: string; conversationId: string }> = {} as never;

  runAsSteps();

  beforeAll(async () => {
    provider = await startFakeProvider();
    // Thirty seconds a Question, so one left with no end is overdue 35 s after it was asked.
    server = await startTestServer({ env: { ...ASSISTANT_ENV, SYNC_HELLO_TIMEOUT_SECONDS: "10", SYNC_HEARTBEAT_SECONDS: "30", QUESTION_TIME_LIMIT_SECONDS: "30", ...providerEnv(provider) } });
    database = await server.connectDatabase();
    api = await AdminApi.setUp(server.url);
    belmont = await api.createLocation("Belmont", "America/Chicago");
    harbor = await api.createLocation("Harbor", "Asia/Tokyo");
    await api.send("PATCH", `/locations/${belmont.id}`, { answersQuestions: true, houseGuidance: GUIDANCE });
    await api.send("PATCH", `/locations/${harbor.id}`, { answersQuestions: true });
    left = await api.createMachine("Belmont Left", belmont.id);
    dock = await api.createMachine("Harbor Dock", harbor.id);
    leftTablet = tablets.syncing(left, server, { api: emptyLibrary("77301") });
    dockTablet = tablets.syncing(dock, server, { api: emptyLibrary("77302") });
    await api.waitForOnline(left, dock);
    await until(() => connected(leftTablet) && connected(dockTablet));
    // Staff of the Harbor alone, who read every Location's Questions all the same, and a Viewer.
    staff = await api.staffAt("sam@example.com", harbor);
    const { link } = await api.invite("val@example.com", "viewer");
    viewer = AdminApi.signedInAs(server.url, await acceptInvite(server.url, link, { name: "Val Viewer", password: "val's password" }));
    app = await serveTestApp();
    assistant = await Assistant.connect(server.url, app, await signIn(server.url, admin), { allowed: ["read"] });

    // Oldest first: one at the Harbor, moved to three days ago; a Question answered after a tool call and its follow-up
    // at Belmont; and one the provider declined at the Harbor.
    provider.script({ text: "It was steady last week." });
    q.old = await asked(dockTablet, { question: "How was last week?" });
    await database.query("UPDATE questions SET asked_at = asked_at - interval '3 days', ended_at = ended_at - interval '3 days' WHERE id = $1", [q.old.questionId]);
    provider.script({ tools: [{ name: "find_shots", input: { machineId: left.machine.id, limit: 5 } }, { name: "get_shot", input: SHOT_WINDOW }] }, { text: "Grind **finer**: your last Shots ran fast.", outputTokens: 41 });
    q.sour = await asked(leftTablet, { question: "Why are my shots sour this morning?", barista: "Robin Barista", shot: "sour-shot" });
    provider.script({ text: "Yes, two steps." });
    q.followUp = await asked(leftTablet, { question: "Two steps finer?", barista: "Robin Barista", conversation: q.sour.conversationId });
    provider.script({ text: "I can't help with", stop: "refusal" });
    q.declined = await asked(dockTablet, { question: "Who has access here?", language: "ja" });
  });
  afterAll(async () => {
    provider?.release();
    await assistant?.close();
    await app?.close();
    await database?.end();
    await tablets.unloadAll();
    await server?.stop();
    await provider?.close();
  });

  const list = (query = "", as = api) => as.get<ListPage>(`/questions${query}`);
  const totals = (query = "", as = api) => as.get<{ totals: Totals[] }>(`/questions/totals${query}`);
  const idsOf = (page: { questions: Listed[] }) => page.questions.map((question) => question.id);
  /** What the rows given sum to at each Location, by its name, as the totals route gives them. */
  function summed(questions: Listed[]): Totals[] {
    const byLocation = new Map<string, Totals>();
    for (const question of questions) {
      const total = byLocation.get(question.location.id) ?? { location: question.location, questions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      total.questions++;
      for (const token of TOKENS) total[token] += question[token];
      byLocation.set(question.location.id, total);
    }
    return [...byLocation.values()].sort((a, b) => a.location.name.localeCompare(b.location.name));
  }

  it("lists Questions newest first, each with its Location, Machine, barista, time, how it ended, its text, model and tokens", async () => {
    const page = await list();
    expect(idsOf(page)).toEqual([q.declined, q.followUp, q.sour, q.old].map((each) => each.questionId));
    expect(page).toMatchObject({ total: 4, limit: 20, offset: 0 });
    const [declined, , sour] = page.questions;
    expect(sour).toEqual({
      id: q.sour.questionId,
      conversationId: q.sour.conversationId,
      askedAt: expect.any(String),
      endedAt: expect.any(String),
      ended: "finished",
      reason: null,
      machine: { id: left.machine.id, name: "Belmont Left" },
      location: { id: belmont.id, name: "Belmont", timeZone: "America/Chicago" },
      barista: "Robin Barista",
      language: "en",
      question: "Why are my shots sour this morning?",
      answer: "Grind **finer**: your last Shots ran fast.",
      model: "claude-sonnet-5-5",
      inputTokens: expect.any(Number),
      outputTokens: expect.any(Number),
      cacheReadTokens: expect.any(Number),
      cacheWriteTokens: expect.any(Number),
    });
    // Two requests, the second repeating the first's prefix from the provider's cache.
    expect(sour!.outputTokens).toBeGreaterThanOrEqual(41);
    expect(sour!.cacheWriteTokens).toBeGreaterThan(0);
    expect(sour!.cacheReadTokens).toBeGreaterThan(0);
    // One that failed says why, with what was written before it did.
    expect(declined).toMatchObject({ ended: "failed", reason: "providerDeclined", answer: "I can't help with", barista: null, language: "ja", machine: { name: "Harbor Dock" }, location: { name: "Harbor" } });

    // A page at a time, with the whole list's total.
    expect(await list("?limit=1&offset=1")).toMatchObject({ total: 4, limit: 1, offset: 1, questions: [{ id: q.followUp.questionId }] });
  });

  it("filters by Location, Machine, Conversation and time, with dates read in each Question's Location's time zone", async () => {
    expect(idsOf(await list(`?locationId=${belmont.id}`))).toEqual([q.followUp.questionId, q.sour.questionId]);
    expect(idsOf(await list(`?machineId=${dock.machine.id}`))).toEqual([q.declined.questionId, q.old.questionId]);
    expect(idsOf(await list(`?machineId=${dock.machine.id}&locationId=${belmont.id}`))).toEqual([]);
    expect(idsOf(await list(`?conversationId=${q.sour.conversationId}`))).toEqual([q.followUp.questionId, q.sour.questionId]);

    // Today leaves out the one of three days ago, which the 7 days hold; yesterday holds none.
    expect(idsOf(await list("?period=today"))).toEqual([q.declined, q.followUp, q.sour].map((each) => each.questionId));
    expect(idsOf(await list("?period=yesterday"))).toEqual([]);
    expect(idsOf(await list("?period=7days"))).toHaveLength(4);
    expect(idsOf(await list(`?period=7days&locationId=${harbor.id}`))).toEqual([q.declined.questionId, q.old.questionId]);

    // A day is the Question's own Location's: the old one's, in Tokyo.
    const { rows } = await database.query<{ day: string }>("SELECT to_char(asked_at AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD') AS day FROM questions WHERE id = $1", [q.old.questionId]);
    const day = rows[0]!.day;
    expect(idsOf(await list(`?from=${day}&to=${day}`))).toEqual([q.old.questionId]);
    expect(idsOf(await list(`?to=${day}`))).toEqual([q.old.questionId]);

    // Refused as every record list refuses them; a Pending Machine, which no Question has, is not a filter here.
    expect((await api.call("GET", "/questions?period=lastYear")).status).toBe(400);
    expect((await api.call("GET", `/questions?period=today&from=${day}`)).status).toBe(400);
    expect((await api.call("GET", "/questions/totals?period=lastYear")).status).toBe(400);
    expect((await api.call("GET", "/questions?conversationId=nothing")).status).toBe(404);
    expect(idsOf(await list("?pendingMachineId=0199c0de-0000-7000-8000-000000000001"))).toHaveLength(4);
  });

  it("totals the tokens in and out of each Location over the whole list the filters give, by the Location's name", async () => {
    const everything = (await list("?period=7days")).questions;
    const all = await totals();
    expect(all.totals).toEqual(summed(everything));
    expect(all.totals.map((total) => [total.location.name, total.questions])).toEqual([
      ["Belmont", 2],
      ["Harbor", 2],
    ]);
    for (const total of all.totals) expect(total.inputTokens + total.cacheReadTokens + total.cacheWriteTokens).toBeGreaterThan(0);
    // Narrowed as the list is: a Location with no Question that matches is left out.
    expect((await totals("?period=today")).totals).toEqual(summed((await list("?period=today")).questions));
    expect((await totals(`?machineId=${left.machine.id}`)).totals).toEqual(summed(everything.filter((question) => question.machine.id === left.machine.id)));
    expect((await totals("?period=yesterday")).totals).toEqual([]);
    // Not of one page.
    expect((await api.get<{ totals: Totals[] }>("/questions/totals?limit=1")).totals).toEqual(all.totals);
  });

  it("opens a Question to its Conversation in order, its tool calls with their inputs, its tokens, its model and the House Guidance in force", async () => {
    const { question, conversation } = await api.get<{ question: Listed; conversation: Listed[] }>(`/questions/${q.followUp.questionId}`);
    expect(question).toMatchObject({ id: q.followUp.questionId, question: "Two steps finer?", answer: "Yes, two steps.", ended: "finished", model: "claude-sonnet-5-5", toolCalls: [], houseGuidance: GUIDANCE, shotId: null });
    expect(conversation.map((each) => [each.id, each.question, each.answer, each.ended])).toEqual([
      [q.sour.questionId, "Why are my shots sour this morning?", "Grind **finer**: your last Shots ran fast.", "finished"],
      [q.followUp.questionId, "Two steps finer?", "Yes, two steps.", "finished"],
    ]);
    // Each of the Conversation is as the list gives it, with no tool call or House Guidance of its own.
    expect(conversation[0]).toEqual((await list()).questions.find((each) => each.id === q.sour.questionId));

    const first = await api.get<{ question: Listed; conversation: Listed[] }>(`/questions/${q.sour.questionId}`);
    expect(first.question).toMatchObject({ toolCalls: [{ name: "find_shots", input: { machineId: left.machine.id, limit: 5 } }, { name: "get_shot", input: SHOT_WINDOW }], houseGuidance: GUIDANCE, shotId: "sour-shot" });
    expect(first.conversation).toEqual(conversation);
    // What the tool returned is never kept.
    expect(JSON.stringify(first)).not.toContain('"shots"');

    // The Harbor had none, and its Question's failure is given with it.
    const declined = await api.get<{ question: Listed; conversation: Listed[] }>(`/questions/${q.declined.questionId}`);
    expect(declined.question).toMatchObject({ houseGuidance: "", ended: "failed", reason: "providerDeclined", toolCalls: [] });
    expect(declined.conversation.map((each) => each.id)).toEqual([q.declined.questionId]);

    // House Guidance changed since is not what was in force.
    await api.send("PATCH", `/locations/${belmont.id}`, { houseGuidance: "Changed since." });
    expect((await api.get<{ question: Listed }>(`/questions/${q.sour.questionId}`)).question.houseGuidance).toBe(GUIDANCE);

    expect((await api.call("GET", "/questions/0199c0de-0000-7000-8000-000000000001")).status).toBe(404);
    expect((await api.call("GET", "/questions/nothing")).status).toBe(404);
  });

  it("is read by Staff, of any Location, and by a Viewer, as an Admin reads it, and changed by no one", async () => {
    for (const as of [staff, viewer]) {
      expect(await list("?period=7days", as)).toEqual(await list("?period=7days"));
      expect(await totals("", as)).toEqual(await totals());
      expect(await as.get(`/questions/${q.sour.questionId}`)).toEqual(await api.get(`/questions/${q.sour.questionId}`));
    }
    expect((await fetch(`${server.url}/api/questions`)).status).toBe(401);
    // No route changes a Question, for an Admin either.
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect((await api.call(method, "/questions", {})).status, method).toBe(404);
      expect((await api.call(method, `/questions/${q.sour.questionId}`, {})).status, method).toBe(404);
    }
  });

  it("gives an assistant app the same through find_questions, a read tool: the list and its filters, with each Location's totals, and with details each Question's tool calls and House Guidance", async () => {
    const { tools } = await assistant.client.listTools();
    expect(tools.find((tool) => tool.name === "find_questions")).toMatchObject({ annotations: { readOnlyHint: true } });

    const found = await assistant.callWithinBudget<Found>("find_questions", {});
    expect(found.result).toMatchObject({ total: 4, offset: 0, more: false });
    expect(idsOf(found.result)).toEqual(idsOf(await list()));
    expect(found.result.totals.locations).toEqual((await totals()).totals);
    // Its paging comes before its list, so a client that cuts the end of a result keeps it.
    expect(found.text.indexOf('"more":')).toBeLessThan(found.text.indexOf('"questions":['));
    const sour = found.result.questions.find((each) => each.id === q.sour.questionId)!;
    expect(sour).toMatchObject({ question: "Why are my shots sour this morning?", answer: "Grind **finer**: your last Shots ran fast.", ended: "finished", reason: null, barista: "Robin Barista", model: "claude-sonnet-5-5" });
    expect(sour).not.toHaveProperty("toolCalls");
    expect(sour).not.toHaveProperty("houseGuidance");
    // Times with the offset of the Question's Location's time zone.
    expect(sour.askedAt).toMatch(/-0[56]:00$/);
    expect(found.result.questions.find((each) => each.id === q.declined.questionId)!.askedAt).toMatch(/\+09:00$/);
    expect(Date.parse(sour.askedAt)).toBe(Date.parse((await list()).questions.find((each) => each.id === q.sour.questionId)!.askedAt));

    // The REST API's filters, each alone and together, and a page at a time.
    const same = async (args: Record_, query: string) => {
      const { result } = await assistant.callWithinBudget<Found>("find_questions", args);
      expect(idsOf(result), query).toEqual(idsOf(await list(query)));
      expect(result.totals.locations, query).toEqual((await totals(query)).totals);
    };
    await same({ locationId: belmont.id }, `?locationId=${belmont.id}`);
    await same({ machineId: dock.machine.id }, `?machineId=${dock.machine.id}`);
    await same({ period: "today" }, "?period=today");
    await same({ period: "7days", locationId: harbor.id }, `?period=7days&locationId=${harbor.id}`);
    await same({ period: "yesterday" }, "?period=yesterday");
    const day = sour.askedAt.slice(0, 10);
    await same({ from: day, to: day, locationId: belmont.id }, `?from=${day}&to=${day}&locationId=${belmont.id}`);
    // A moment with its offset, which the REST API's dates have no word for: from the follow-up on.
    const followUp = found.result.questions.find((each) => each.id === q.followUp.questionId)!;
    expect(idsOf(await assistant.call<Found>("find_questions", { from: followUp.askedAt }))).toEqual([q.declined.questionId, q.followUp.questionId]);
    expect(idsOf(await assistant.call<Found>("find_questions", { to: followUp.askedAt, period: undefined }))).toEqual([q.sour.questionId, q.old.questionId]);
    expect(await assistant.call<Found>("find_questions", { limit: 1, offset: 1 })).toMatchObject({ total: 4, offset: 1, more: true, questions: [{ id: q.followUp.questionId }] });

    // One Conversation whole, with how each answer was reached.
    const conversation = await assistant.call<Found>("find_questions", { conversationId: q.sour.conversationId, details: true });
    expect(conversation.questions.map((each) => [each.id, each.toolCalls, each.houseGuidance, each.shotId])).toEqual([
      [q.followUp.questionId, [], GUIDANCE, null],
      // Each input as the model gave it, its numbers unrounded, as every other number a tool gives is to hundredths.
      [q.sour.questionId, [{ name: "find_shots", input: { machineId: left.machine.id, limit: 5 } }, { name: "get_shot", input: SHOT_WINDOW }], GUIDANCE, "sour-shot"],
    ]);

    const refused = await assistant.client.callTool({ name: "find_questions", arguments: { period: "today", from: day } });
    expect(refused.isError).toBe(true);
  });

  it("shows a Question still being answered as running, with its answer so far, and its end once it has one", async () => {
    provider.script({ text: "The first half of an answer", hold: true });
    q.running = await ask(leftTablet, { question: "What about the grinder?" });
    // Written to its row at short intervals, which any instance reads.
    await expect.poll(async () => (await list()).questions[0], { timeout: 15_000 }).toMatchObject({ id: q.running.questionId, ended: null, reason: null, endedAt: null, answer: "The first half of an answer" });
    expect((await api.get<{ question: Listed; conversation: Listed[] }>(`/questions/${q.running.questionId}`)).question).toMatchObject({ ended: null, answer: "The first half of an answer", toolCalls: [] });
    expect((await assistant.call<Found>("find_questions", { limit: 1 })).questions[0]).toMatchObject({ id: q.running.questionId, ended: null, endedAt: null, answer: "The first half of an answer" });
    // Counted among its Location's Questions already.
    expect((await totals(`?locationId=${belmont.id}`)).totals[0]).toMatchObject({ questions: 3 });
  });

  it("reads a Question left with no end past its time limit as failed, out of time, and writes nothing", async () => {
    // As one whose instance died a minute ago: 30 s is its limit here.
    await database.query("UPDATE questions SET asked_at = asked_at - interval '1 minute' WHERE id = $1", [q.running.questionId]);
    expect((await list(`?conversationId=${q.running.conversationId}`)).questions).toEqual([expect.objectContaining({ id: q.running.questionId, ended: "failed", reason: "timeLimit", endedAt: null, answer: "The first half of an answer" })]);
    expect((await api.get<{ question: Listed }>(`/questions/${q.running.questionId}`)).question).toMatchObject({ ended: "failed", reason: "timeLimit" });
    expect((await assistant.call<Found>("find_questions", { conversationId: q.running.conversationId })).questions).toEqual([expect.objectContaining({ ended: "failed", reason: "timeLimit", endedAt: null })]);
    // The row is as it was: a read ends nothing.
    const { rows } = await database.query("SELECT ended, failure, ended_at FROM questions WHERE id = $1", [q.running.questionId]);
    expect(rows).toEqual([{ ended: null, failure: null, ended_at: null }]);

    // The instance answering it was alive all along, and ends it as it finishes.
    await database.query("UPDATE questions SET asked_at = asked_at + interval '1 minute' WHERE id = $1", [q.running.questionId]);
    provider.release();
    await expect.poll(async () => (await list()).questions[0], { timeout: 30_000 }).toMatchObject({ id: q.running.questionId, ended: "finished", reason: null, endedAt: expect.any(String), answer: "The first half of an answer" });
  });
});
