import { type Browser, expect, type Locator, type Page, test } from "@playwright/test";
import { type FakeProvider, providerEnv, startFakeProvider } from "../server/test/support/fake-provider.mjs";
import { emptyLibrary, syncingTablet } from "../server/test/support/loaded-tablets.js";
import type { SimulatedTablet } from "../server/test/support/simulated-tablet.js";
import { farFromMidnight } from "./support/calendar.js";
import { useFreshServer } from "./support/fresh-server.js";
import { chooseFilter, datesPreset, field, filterChip, openFilters, closeFilters, rows } from "./support/locators.js";
import { createLocation, createMachine, signInAsAdmin } from "./support/seed.js";
import { expectTip } from "./support/tooltips.js";

// The Questions page (#773), as an Admin whose browser is in Tokyo while the
// Locations are in the US, and as a Viewer: the Questions asked, newest
// first, at each one's own Location's time, its filters and each Location's
// tokens, and a Question's page. Questions are asked through the built
// plugin in simulated tablets, of a scripted stand-in for the model provider
// (fake-provider.mjs); a Question is asked at PostgreSQL's time, so those
// whose times the page is read for are moved to a time in the database
// after they end. Serials are made up, from 18001.
let provider: FakeProvider;
const server = useFreshServer(async () => {
  provider = await startFakeProvider();
  return { env: { SYNC_HEARTBEAT_SECONDS: "1", ...providerEnv(provider) } };
});
test.afterAll(async () => {
  provider?.release();
  await provider?.close();
});
test.use({ timezoneId: "Asia/Tokyo" });

const GUIDANCE = "We serve only light-roast specialty coffee; advice should favour higher extraction.";
const SOUR = "Why are my shots sour this morning?";
const SOUR_ANSWER = "Grind **finer**: your last Shots ran fast.\n\n- Try two steps finer\n- Keep the dose";

interface Totals {
  location: { name: string };
  questions: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

let lab: { id: string };
let uptown: { id: string };
let labTablet: SimulatedTablet;
let uptownTablet: SimulatedTablet;
let labMachineId: string;
let sourId: string;

test.beforeEach(({ page }) => signInAsAdmin(page));

test("Questions from every Location are listed newest first, at their Location's time, with each Location's tokens", async ({ page }) => {
  lab = await createLocation(page, "Lab", "America/Denver");
  // Where no day begins while this runs, so a Question asked now is today's there.
  uptown = await createLocation(page, "Uptown", farFromMidnight().zone);
  expect((await page.request.patch(`/api/locations/${lab.id}`, { data: { answersQuestions: true, houseGuidance: GUIDANCE } })).status()).toBe(200);
  expect((await page.request.patch(`/api/locations/${uptown.id}`, { data: { answersQuestions: true } })).status()).toBe(200);
  ({ tablet: labTablet, machineId: labMachineId } = await tabletAt(page, "Lab 1", lab, "18001"));
  ({ tablet: uptownTablet } = await tabletAt(page, "Uptown 1", uptown, "18002"));

  // At the Lab, a Question answered after a tool call, and its follow-up; at Uptown, one the provider declined, and one asked now.
  provider.script({ tools: [{ name: "find_shots", input: { machineId: labMachineId, limit: 5 } }] }, { text: SOUR_ANSWER });
  const sour = await asked(labTablet, { question: SOUR, barista: "Robin Barista", shot: "sour-shot" });
  sourId = sour.questionId;
  await askedAt(sour.questionId, "2026-02-10T13:30:00Z");
  provider.script({ text: "Yes, two steps." });
  const followUp = await asked(labTablet, { question: "Two steps finer?", barista: "Robin Barista", conversation: sour.conversationId });
  await askedAt(followUp.questionId, "2026-02-10T13:32:00Z");
  provider.script({ text: "I can't help with", stop: "refusal" });
  await askedAt((await asked(uptownTablet, { question: "Who has access here?" })).questionId, "2026-02-10T13:00:00Z");
  provider.script({ text: "The newest batch: it was roasted nine days ago." });
  await asked(uptownTablet, { question: "Which batch should I open next?", barista: "Sam Barista" });

  await page.goto("/");
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Questions" }).click();
  await expect(page.getByRole("heading", { name: "Questions", level: 1 })).toBeVisible();
  await expectTip(page.getByRole("main"), "Questions", /^Every Question a barista asked on a tablet, with the built-in assistant's answer, newest first\./);
  await expect(questionRows(page)).toHaveCount(4);
  await expect(page.getByText("Questions 1–4 of 4")).toBeVisible();
  // The one asked now first, then each at its own Location's time, whatever the browser's.
  await expect(column(page, 1).nth(0)).toHaveText(/ (AM|PM) /);
  await expect(page.getByRole("table", { name: "Questions" }).getByRole("row").nth(2).getByRole("cell")).toHaveText(["Feb 10, 2026, 6:32 AM MST", "Lab", "Lab 1", "Robin Barista", "Finished", "Two steps finer?"]);
  await expect(page.getByRole("table", { name: "Questions" }).getByRole("row").nth(3).getByRole("cell")).toHaveText(["Feb 10, 2026, 6:30 AM MST", "Lab", "Lab 1", "Robin Barista", "Finished", SOUR]);
  await expect(page.getByRole("table", { name: "Questions" }).getByRole("row").nth(4).getByRole("cell").nth(0)).toHaveText(/^Feb 10, 2026, \d+:00 [AP]M /);
  await expect(column(page, 2)).toHaveText(["Uptown", "Lab", "Lab", "Uptown"]);
  await expect(column(page, 4)).toHaveText(["Sam Barista", "Robin Barista", "Robin Barista", "-"]);
  await expect(column(page, 5)).toHaveText(["Finished", "Finished", "Finished", "Failed"]);
  await expect(column(page, 6)).toHaveText(["Which batch should I open next?", "Two steps finer?", SOUR, "Who has access here?"]);

  // Each Location's Questions and tokens, in and out, as the REST API totals them, and their sum.
  const totals = await totalsOf(page);
  expect(totals.map((total) => [total.location.name, total.questions])).toEqual([
    ["Lab", 2],
    ["Uptown", 2],
  ]);
  await expectTip(page.getByRole("region", { name: "Tokens by Location" }), "Tokens by Location", /Tokens in is everything sent to the model.*Tokens out is what the model wrote/);
  await expectTotals(page, totals);
  const footer = page.getByRole("table", { name: "Tokens by Location" }).locator("tfoot").getByRole("cell");
  await expect(footer).toHaveText(cellsOf(sumOf(totals)));
  await expect(footer.nth(1)).toHaveText("4");
});

test("filters by Location, Machine and period narrow the list and the totals with it", async ({ page }) => {
  await page.goto("/questions");
  await expect(questionRows(page)).toHaveCount(4);
  await expectTip(page.getByRole("region", { name: "Filters" }), "dates and times", /^Today, Yesterday, 7 days and 30 days are each Question's Location's own days, .*Dates and times are read in each Question's Location's time zone/);

  // A Question is always a Machine's at a Location: no Pending Machine, and no choice of none.
  const filters = await openFilters(page);
  await expect(filters.getByRole("combobox")).toHaveCount(2);
  await filters.getByRole("combobox", { name: "Location", exact: true }).click();
  await expect(page.getByRole("option")).toHaveText(["Any Location", "Lab", "Uptown"]);
  await page.keyboard.press("Escape");
  await filters.getByRole("combobox", { name: "Machine", exact: true }).click();
  await expect(page.getByRole("option")).toHaveText(["Any Machine", "Lab 1", "Uptown 1"]);
  await page.keyboard.press("Escape");
  await closeFilters(page);

  await chooseFilter(page, "Location", "Lab");
  await expect(page).toHaveURL(new RegExp(`/questions\\?locationId=${lab.id}$`));
  await expect(column(page, 6)).toHaveText(["Two steps finer?", SOUR]);
  await expect(filterChip(page, "Location")).toHaveText("Location:Lab");
  // The totals are of what the filters give: the Lab's alone, with no sum of one Location.
  const labTotals = await totalsOf(page, `locationId=${lab.id}`);
  expect(labTotals.map((total) => total.location.name)).toEqual(["Lab"]);
  await expectTotals(page, labTotals);
  await expect(page.getByRole("table", { name: "Tokens by Location" }).locator("tfoot")).toHaveCount(0);

  await chooseFilter(page, "Machine", "Uptown 1");
  await expect(page.getByText("No Questions match these filters.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Tokens by Location" })).toHaveCount(0);
  await chooseFilter(page, "Location", "Any Location");
  await expect(column(page, 6)).toHaveText(["Which batch should I open next?", "Who has access here?"]);
  await page.getByRole("region", { name: "Filters" }).getByRole("button", { name: "Clear", exact: true }).click();
  await expect(questionRows(page)).toHaveCount(4);

  // Today's is the one asked now, at Uptown; the others were asked in February.
  await datesPreset(page, "Today").click();
  await expect(page).toHaveURL(/\/questions\?period=today$/);
  await expect(column(page, 6)).toHaveText(["Which batch should I open next?"]);
  const today = await totalsOf(page, "period=today");
  expect(today.map((total) => [total.location.name, total.questions])).toEqual([["Uptown", 1]]);
  await expectTotals(page, today);
  await datesPreset(page, "Yesterday").click();
  await expect(page.getByText("No Questions match these filters.")).toBeVisible();
  await datesPreset(page, "Yesterday").click();
  await expect(questionRows(page)).toHaveCount(4);

  // Dates chosen by hand are each Question's Location's: 6:31 on February 10 is after the first at the Lab and before its follow-up.
  await page.goto("/questions?from=2026-02-10T06:31&to=2026-02-10");
  await expect(datesPreset(page, "Custom")).toBeChecked();
  await expect(page.getByRole("button", { name: "From" })).toHaveText("Feb 10, 2026");
  await expect(column(page, 1).first()).toHaveText("Feb 10, 2026, 6:32 AM MST");
  await expect(column(page, 6)).toContainText(["Two steps finer?"]);
  await expect(column(page, 6)).not.toContainText([SOUR]);
});

test("a Question opens to its Conversation, its tool calls, its tokens, its model and the House Guidance in force", async ({ page }) => {
  // House Guidance changed since it was asked is not what its page shows.
  expect((await page.request.patch(`/api/locations/${lab.id}`, { data: { houseGuidance: "Changed since." } })).status()).toBe(200);
  await page.goto(`/questions?locationId=${lab.id}`);
  await questionRows(page).filter({ hasText: SOUR }).getByRole("link", { name: "Feb 10, 2026, 6:30 AM MST" }).click();
  await expect(page.getByRole("heading", { name: "Question from Feb 10, 2026, 6:30 AM MST", level: 1 })).toBeVisible();
  await expect(page.getByText("Asked on Lab 1 at Lab, by Robin Barista")).toBeVisible();

  const main = page.getByRole("main");
  await expect(field(main, "Asked")).toHaveText("Feb 10, 2026, 6:30 AM MST");
  await expect(field(main, "Ended")).toContainText("Finished");
  await expect(field(main, "Location")).toHaveText("Lab");
  await expect(field(main, "Machine")).toHaveText("Lab 1");
  await expect(field(main, "Barista")).toHaveText("Robin Barista");
  await expect(field(main, "Language")).toHaveText("en");
  await expect(field(main, "Shot in the graph")).toHaveText("sour-shot");

  // Its model, and its tokens as the REST API gives them: in, with what of it was cached, and out.
  const { questions } = (await (await page.request.get(`/api/questions?locationId=${lab.id}`)).json()) as { questions: (Totals & { id: string; question: string })[] };
  const stored = questions.find((question) => question.question === SOUR)!;
  const tokens = page.getByRole("region", { name: "Model and tokens" });
  await expect(field(tokens, "Model")).toHaveText("claude-sonnet-5-5");
  await expect(field(tokens, "Tokens in")).toHaveText(count(stored.inputTokens + stored.cacheReadTokens + stored.cacheWriteTokens));
  await expect(field(tokens, "Read from cache")).toHaveText(count(stored.cacheReadTokens));
  await expect(field(tokens, "Written to cache")).toHaveText(count(stored.cacheWriteTokens));
  await expect(field(tokens, "Not cached")).toHaveText(count(stored.inputTokens));
  await expect(field(tokens, "Tokens out")).toHaveText(count(stored.outputTokens));
  expect(stored.cacheReadTokens).toBeGreaterThan(0);

  // Its Conversation in order, each Question with its answer as it was written, this one marked.
  const conversation = page.getByRole("list", { name: "Conversation" }).getByRole("listitem");
  await expect(conversation).toHaveCount(2);
  await expect(conversation.nth(0)).toContainText("Feb 10, 2026, 6:30 AM MST");
  await expect(conversation.nth(0)).toContainText("This Question");
  await expect(conversation.nth(0)).toContainText(SOUR);
  await expect(conversation.nth(0)).toContainText("Grind **finer**: your last Shots ran fast.");
  await expect(conversation.nth(0)).toContainText("- Try two steps finer");
  await expect(conversation.nth(0)).toHaveAttribute("aria-current", "true");
  await expect(conversation.nth(1)).toContainText("Two steps finer?");
  await expect(conversation.nth(1)).toContainText("Yes, two steps.");
  await expect(conversation.nth(1)).not.toContainText("This Question");

  // Each tool call's name and input, and the House Guidance as it was then.
  const calls = page.getByRole("list", { name: "Tool calls" }).getByRole("listitem");
  await expect(calls).toHaveCount(1);
  await expect(calls.first()).toContainText("find_shots");
  await expect(calls.first()).toContainText(`"machineId": "${labMachineId}"`);
  await expect(calls.first()).toContainText('"limit": 5');
  await expect(page.getByRole("region", { name: "House Guidance" })).toContainText(GUIDANCE);
  await expect(page.getByRole("region", { name: "House Guidance" })).not.toContainText("Changed since.");

  // The follow-up's own page, from the Conversation: no tool was called for it.
  await conversation.nth(1).getByRole("link", { name: "Feb 10, 2026, 6:32 AM MST" }).click();
  await expect(page.getByRole("heading", { name: "Question from Feb 10, 2026, 6:32 AM MST", level: 1 })).toBeVisible();
  await expect(page.getByRole("region", { name: "Tool calls" })).toContainText("It called no tools.");
  await expect(page.getByRole("list", { name: "Conversation" }).getByRole("listitem").nth(1)).toHaveAttribute("aria-current", "true");
  // Back to the list it was opened from, with its filter.
  await page.getByRole("link", { name: "← Questions" }).click();
  await expect(page).toHaveURL(new RegExp(`/questions\\?locationId=${lab.id}$`));
  await expect(questionRows(page)).toHaveCount(2);

  // One that failed says why, with what was written before it did, at a Location with no House Guidance.
  await page.goto("/questions");
  await questionRows(page).filter({ hasText: "Who has access here?" }).getByRole("link").first().click();
  await expect(field(page.getByRole("main"), "Ended")).toContainText("Failed");
  await expect(field(page.getByRole("main"), "Ended")).toContainText("It failed because the model provider declined to answer.");
  await expect(field(page.getByRole("main"), "Barista")).toHaveText("-");
  await expect(field(page.getByRole("main"), "Shot in the graph")).toHaveText("None");
  await expect(page.getByRole("list", { name: "Conversation" }).getByRole("listitem")).toContainText(["I can't help with"]);
  await expect(page.getByRole("region", { name: "House Guidance" })).toContainText("Uptown had no House Guidance then.");

  await page.goto("/questions/0199c0de-0000-7000-8000-000000000001");
  await expect(page.getByRole("alert")).toHaveText("There is no such Question. Its Machine may have been deleted.");
});

test("a Question still being answered shows as running, with its answer so far, until it ends", async ({ page }) => {
  provider.script({ text: "The first half of an answer", hold: true });
  const answer = await labTablet.callEndpoint("ask", { method: "POST", body: { question: "What about the grinder?", language: "en" } });
  expect(answer.status, answer.body).toBe(200);

  await page.goto("/questions");
  const row = questionRows(page).filter({ hasText: "What about the grinder?" });
  await expect(row.getByRole("cell").nth(4)).toHaveText("Running");
  await row.getByRole("link").first().click();
  const main = page.getByRole("main");
  await expect(field(main, "Ended")).toContainText("Running");
  await expect(field(main, "Ended")).toContainText("It is still being answered. Its answer so far is below.");
  // Its answer so far, as its row is written at short intervals.
  const asked = page.getByRole("list", { name: "Conversation" }).getByRole("listitem");
  await expect(asked).toContainText(["The first half of an answer"]);
  await expect(page.getByRole("region", { name: "Tool calls" })).toContainText("It has called no tools so far.");

  // It ends while the page is open, which then says so with no reload.
  provider.release();
  await expect(field(main, "Ended")).toContainText("Finished");
  await expect(field(main, "Ended")).not.toContainText("still being answered");
});

test("a Viewer reads the Questions page and a Question as an Admin does, and nothing on either changes anything", async ({ page, browser }) => {
  const totals = await totalsOf(page);
  await asViewer(page, browser, async (page) => {
    await page.goto("/");
    await page.getByRole("banner").getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Questions" }).click();
    await expect(questionRows(page)).toHaveCount(5);
    await expect(column(page, 6)).toContainText([SOUR]);
    await expectTotals(page, totals);
    await chooseFilter(page, "Location", "Lab");
    await expect(questionRows(page)).toHaveCount(3);
    // What it offers narrows the list and turns its pages, and no more.
    await expect(page.getByRole("main").getByRole("button", { name: /edit|delete|remove the question|save|stop|ask/i })).toHaveCount(0);

    await questionRows(page).filter({ hasText: SOUR }).getByRole("link").first().click();
    await expect(page.getByRole("heading", { name: "Question from Feb 10, 2026, 6:30 AM MST", level: 1 })).toBeVisible();
    await expect(page.getByRole("list", { name: "Conversation" }).getByRole("listitem")).toHaveCount(2);
    await expect(page.getByRole("list", { name: "Tool calls" }).getByRole("listitem")).toContainText(["find_shots"]);
    await expect(page.getByRole("region", { name: "House Guidance" })).toContainText(GUIDANCE);
    // Its only buttons are the info icons beside its cards' titles.
    const buttons = page.getByRole("main").getByRole("button");
    await expect(buttons).toHaveCount(4);
    for (const button of await buttons.all()) await expect(button).toHaveAccessibleName(/^About /);
  });
});

test("once no Location answers Questions, the main nav has no Questions, and the Questions page and each Question still open by their address with what is stored", async ({ page }) => {
  for (const location of [lab, uptown]) {
    expect((await page.request.patch(`/api/locations/${location.id}`, { data: { answersQuestions: false } })).status()).toBe(200);
  }
  await page.goto("/");
  const nav = page.getByRole("banner").getByRole("navigation", { name: "Main" });
  await expect(nav.getByRole("link", { name: "Overview" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Questions" })).toHaveCount(0);

  await page.goto("/questions");
  await expect(page.getByRole("heading", { name: "Questions", level: 1 })).toBeVisible();
  await expect(questionRows(page)).toHaveCount(5);
  await expect(column(page, 6)).toContainText([SOUR]);
  await page.goto(`/questions/${sourId}`);
  await expect(page.getByRole("heading", { name: "Question from Feb 10, 2026, 6:30 AM MST", level: 1 })).toBeVisible();
  await expect(page.getByRole("list", { name: "Conversation" }).getByRole("listitem")).toHaveCount(2);
  await expect(nav.getByRole("link", { name: "Questions" })).toHaveCount(0);
});

/** A Machine at the Location, its tablet connected and kept for the file: the Questions here are asked on it. */
async function tabletAt(page: Page, name: string, location: { id: string }, serial: string): Promise<{ tablet: SimulatedTablet; machineId: string }> {
  const { machine, token } = await createMachine(page, name, location.id);
  const tablet = server.keep(() => syncingTablet({ token }, { url: server.url() }, { api: emptyLibrary(serial) }));
  await tablet.waitForLog(/^Connected to /);
  await expect.poll(async () => ((await (await page.request.get(`/api/machines/${machine.id}`)).json()) as { machine: { online: boolean } }).machine.online, { timeout: 15_000 }).toBe(true);
  return { tablet, machineId: machine.id };
}

/** Asks a Question as a Skin does, whose answer the provider was scripted with, and resolves with its ids once it has ended. */
async function asked(tablet: SimulatedTablet, body: Record<string, unknown>): Promise<{ questionId: string; conversationId: string }> {
  const answer = await tablet.callEndpoint("ask", { method: "POST", body: { language: "en", ...body } });
  expect(answer.status, answer.body).toBe(200);
  const ids = JSON.parse(answer.body) as { questionId: string; conversationId: string };
  await expect.poll(() => (tablet.pushes("answers") as { questionId: string; piece: string }[]).filter((piece) => piece.questionId === ids.questionId).at(-1)?.piece, { timeout: 30_000 }).toBe("end");
  return ids;
}

/** Moves a Question that has ended to a time, as no page or tablet can: one is asked at PostgreSQL's time. */
async function askedAt(questionId: string, at: string): Promise<void> {
  const database = await server.connectDatabase();
  try {
    await database.query("UPDATE questions SET ended_at = $2::timestamptz + (ended_at - asked_at), asked_at = $2::timestamptz WHERE id = $1", [questionId, at]);
  } finally {
    await database.end();
  }
}

/** Each Location's totals as the REST API gives them for a query. */
async function totalsOf(page: Page, query = ""): Promise<Totals[]> {
  return ((await (await page.request.get(`/api/questions/totals?${query}`)).json()) as { totals: Totals[] }).totals;
}

const count = (tokens: number) => tokens.toLocaleString("en-US");

/** A total's cells as the page writes them: its Location, its Questions, its tokens in, those of them from the cache, and its tokens out. */
function cellsOf(total: Totals): string[] {
  return [total.location.name, count(total.questions), count(total.inputTokens + total.cacheReadTokens + total.cacheWriteTokens), count(total.cacheReadTokens), count(total.outputTokens)];
}

function sumOf(totals: Totals[]): Totals {
  const sum: Totals = { location: { name: "Every Location" }, questions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const total of totals) for (const key of ["questions", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) sum[key] += total[key];
  return sum;
}

/** That the Tokens by Location table has these Locations' rows, in order, each with its Questions and tokens. */
async function expectTotals(page: Page, totals: Totals[]): Promise<void> {
  const body = page.getByRole("table", { name: "Tokens by Location" }).locator("tbody").getByRole("row");
  await expect(body).toHaveCount(totals.length);
  for (const [index, total] of totals.entries()) {
    expect(total.inputTokens + total.cacheReadTokens + total.cacheWriteTokens).toBeGreaterThan(0);
    await expect(body.nth(index).getByRole("cell")).toHaveText(cellsOf(total));
  }
}

function questionRows(page: Page): Locator {
  return rows(page.getByRole("table", { name: "Questions" }));
}

/** The cells of one column of the Questions list, counted from 1. */
function column(page: Page, index: number): Locator {
  return page.getByRole("table", { name: "Questions" }).locator(`tbody td:nth-child(${index})`);
}

/** Runs `work` with a page signed in as a new Viewer. */
async function asViewer(page: Page, browser: Browser, work: (page: Page) => Promise<void>) {
  const response = await page.request.post("/api/invites", { data: { email: "val@example.com", role: "viewer", locationIds: [] } });
  expect(response.status()).toBe(201);
  const { link } = (await response.json()) as { link: string };
  const context = await browser.newContext({ baseURL: server.url(), timezoneId: "Asia/Tokyo" });
  try {
    const accepted = await context.request.post(`/api/invite-links/${new URL(link).pathname.split("/").at(-1)}/accept`, { data: { name: "Val Viewer", password: "viewer password 1" } });
    expect(accepted.status()).toBe(201);
    await work(await context.newPage());
  } finally {
    await context.close();
  }
}
