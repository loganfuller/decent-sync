import { type Browser, expect, type Page, test } from "@playwright/test";
import { useFreshServer } from "./support/fresh-server.js";
import { createLocation, signInAsAdmin } from "./support/seed.js";

// Questions in the main nav only where they are in use (#779): the server
// has a key for the model provider, made up here as nothing asks a Question,
// and at least one Location answers Questions. As an Admin, who switches
// Locations on and off on the Locations page and sees the nav follow without
// a reload, and as a Viewer. The Questions page still opens by its address
// when the link is hidden. Without a key: locations-no-key.spec.ts; stored
// Questions read once the link is gone: questions.spec.ts.
const server = useFreshServer({ env: { ANTHROPIC_API_KEY: "a-made-up-key-no-provider-knows" } });

const val = { name: "Val Viewer", email: "val@example.com", password: "viewer password 1" };
const WITHOUT = ["Overview", "Shots", "Steam Records", "Library", "Machines", "Locations"];
const WITH = ["Overview", "Shots", "Steam Records", "Questions", "Library", "Machines", "Locations"];

test.beforeEach(({ page }) => signInAsAdmin(page));

test("with a key but no Location answering Questions, no account's main nav has Questions, in the top bar or the narrow-screen menu", async ({ page, browser }) => {
  await createLocation(page, "Lab");
  await createLocation(page, "Uptown");
  const invited = await page.request.post("/api/invites", { data: { email: val.email, role: "viewer", locationIds: [] } });
  expect(invited.status()).toBe(201);
  const secret = new URL(((await invited.json()) as { link: string }).link).pathname.split("/").at(-1)!;
  // Accepted in a browser of their own: accepting signs it in.
  const valsBrowser = await browser.newContext({ baseURL: server.url() });
  expect((await valsBrowser.request.post(`/api/invite-links/${secret}/accept`, { data: { name: val.name, password: val.password } })).status()).toBe(201);
  await valsBrowser.close();

  await page.goto("/");
  await expect(topBar(page)).toHaveText([...WITHOUT, "Accounts"]);
  await expect(await narrowMenu(page)).toHaveText([...WITHOUT, "Accounts"]);
  await asViewer(browser, async (page) => {
    await page.goto("/");
    await expect(topBar(page)).toHaveText(WITHOUT);
  });
});

test("once an Admin switches the first Location on, Questions shows in the main nav without a reload, for them and a Viewer", async ({ page, browser }) => {
  await page.goto("/locations");
  await expect(topBar(page)).toHaveText([...WITHOUT, "Accounts"]);
  const loaded = await markLoad(page);
  await switchQuestions(page, "Lab", true);
  await expect(topBar(page)).toHaveText([...WITH, "Accounts"]);
  await expectSameLoad(page, loaded);
  await expect(await narrowMenu(page)).toHaveText([...WITH, "Accounts"]);

  await asViewer(browser, async (page) => {
    await page.goto("/");
    await expect(topBar(page)).toHaveText(WITH);
    await page.getByRole("banner").getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Questions" }).click();
    await expect(page.getByRole("heading", { name: "Questions", level: 1 })).toBeVisible();
  });
});

test("Questions stay in the main nav while one Location answers them, leave it without a reload once the last is switched off, and the page still opens by its address", async ({ page, browser }) => {
  await page.goto("/locations");
  await switchQuestions(page, "Uptown", true);
  const loaded = await markLoad(page);
  await switchQuestions(page, "Lab", false);
  await expect(topBar(page)).toHaveText([...WITH, "Accounts"]);
  await switchQuestions(page, "Uptown", false);
  await expect(topBar(page)).toHaveText([...WITHOUT, "Accounts"]);
  await expectSameLoad(page, loaded);

  await page.goto("/questions");
  await expect(page.getByRole("heading", { name: "Questions", level: 1 })).toBeVisible();
  await expect(page.getByText("No Questions yet.")).toBeVisible();
  await expect(topBar(page)).toHaveText([...WITHOUT, "Accounts"]);
  await asViewer(browser, async (page) => {
    await page.goto("/questions");
    await expect(page.getByRole("heading", { name: "Questions", level: 1 })).toBeVisible();
    await expect(topBar(page)).toHaveText(WITHOUT);
  });
});

test("a save that changes no Location's switch reads no session, and a session read that fails after a switch leaves the page as it is", async ({ page }) => {
  await page.goto("/locations");
  await expect(topBar(page)).toHaveText([...WITHOUT, "Accounts"]);
  const sessionReads: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "GET" && new URL(request.url()).pathname === "/api/session") sessionReads.push(request.url());
  });
  await page.getByRole("button", { name: "Edit Uptown" }).click();
  const form = page.getByRole("form", { name: "Edit Uptown" });
  await form.getByLabel("Name", { exact: true }).fill("Uptown East");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Uptown East" })).toBeVisible();
  expect(sessionReads).toEqual([]);

  // The server doesn't answer the read that follows a switch, as an instance stopping during a deploy may not: the
  // switch is saved, the page stays, and the nav catches up at the next read, here a reload.
  await page.route("**/api/session", (route) => (route.request().method() === "GET" ? route.fulfill({ status: 503, body: "" }) : route.continue()), { times: 1 });
  const failed = page.waitForResponse((response) => response.request().method() === "GET" && new URL(response.url()).pathname === "/api/session");
  await switchQuestions(page, "Lab", true);
  await failed;
  expect(sessionReads).toHaveLength(1);
  // Still the page, which answers: its form opens with the switch saved.
  await page.getByRole("button", { name: "Edit Lab" }).click();
  await expect(page.getByRole("form", { name: "Edit Lab" }).getByRole("switch", { name: "Questions are answered here via AI" })).toBeChecked();
  await expect(page.getByText("can't be reached")).toHaveCount(0);
  await expect(topBar(page)).toHaveText([...WITHOUT, "Accounts"]);
  await page.reload();
  await expect(topBar(page)).toHaveText([...WITH, "Accounts"]);
});

/** The main nav's links in the top bar, on a screen wide enough for it. */
function topBar(page: Page) {
  return page.getByRole("banner").getByRole("navigation", { name: "Main" }).getByRole("link");
}

/** The main nav's links in the menu a narrow screen opens instead, after narrowing the page to a phone's width. */
async function narrowMenu(page: Page) {
  await page.setViewportSize({ width: 393, height: 852 });
  await page.getByRole("banner").getByRole("button", { name: "Menu" }).click();
  return page.getByRole("dialog", { name: "Decent Sync" }).getByRole("navigation", { name: "Main" }).getByRole("link");
}

/** Switches Questions on or off at a Location through its form on the Locations page, open already. */
async function switchQuestions(page: Page, name: string, on: boolean) {
  await page.getByRole("button", { name: `Edit ${name}` }).click();
  const form = page.getByRole("form", { name: `Edit ${name}` });
  const questions = form.getByRole("switch", { name: "Questions are answered here via AI" });
  await expect(questions).toBeChecked({ checked: !on });
  await questions.click();
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form).toHaveCount(0);
}

/** Marks the page as loaded now, so a reload, which clears the mark, is seen. */
async function markLoad(page: Page): Promise<string> {
  const mark = crypto.randomUUID();
  await page.evaluate((mark) => Object.assign(window, { loadMark: mark }), mark);
  return mark;
}

async function expectSameLoad(page: Page, mark: string) {
  expect(await page.evaluate(() => (window as unknown as { loadMark?: string }).loadMark)).toBe(mark);
}

/** Runs `work` with a page signed in as the Viewer the first test invited. */
async function asViewer(browser: Browser, work: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ baseURL: server.url() });
  try {
    expect((await context.request.post("/api/session", { data: { email: val.email, password: val.password } })).status()).toBe(200);
    await work(await context.newPage());
  } finally {
    await context.close();
  }
}
