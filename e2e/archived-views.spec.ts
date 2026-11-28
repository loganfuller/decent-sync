import { type Browser, expect, type Locator, type Page, test } from "@playwright/test";
import { NO_DYE2_LISTS } from "../server/test/support/simulated-tablet.js";
import { useFreshServer } from "./support/fresh-server.js";
import { contrasts, expectFits, textContrast } from "./support/layout.js";
import { rows } from "./support/locators.js";
import { createLocation, signInAsAdmin } from "./support/seed.js";
import { tabletAt } from "./support/tablets.js";
import { expectTip } from "./support/tooltips.js";

// The two views of every Library list and of the accounts (ticket #738):
// each opens on what is current, with its Archived items, or the batches
// finished everywhere, or the deactivated accounts, in a view of their own,
// kept in the address, searched on its own, and restored from a row by
// whoever restores the item on its page. A simulated tablet running the
// built plugin brings the Profiles; its serial is made up.
const server = useFreshServer({ env: { SYNC_HEARTBEAT_SECONDS: "1" } });
const PHONE = { width: 393, height: 852 };
const TABLET = { width: 820, height: 1180 };
const WIDE = { width: 1280, height: 800 };

async function post<T>(page: Page, path: string, data: unknown): Promise<T> {
  const response = await page.request.post(path, { data });
  expect(response.status(), `${path}: ${await response.text()}`).toBe(201);
  return (await response.json()) as T;
}

async function put(page: Page, path: string, data: unknown): Promise<void> {
  const response = await page.request.put(path, { data });
  expect(response.status(), `${path}: ${await response.text()}`).toBe(200);
}

const archive = (page: Page, path: string) => put(page, `/api/${path}/archived`, { archived: true });

interface Seeded {
  downtown: { id: string };
  riverside: { id: string };
  /** The title of the Profile Archived, and of one that is not. */
  profiles: { archived: string; current: string };
  /** The Archived batch whose Batch Code another batch has since taken. */
  taken: string;
}
let seeded: Seeded;

/**
 * Downtown and Riverside, and of each kind something current and something
 * Archived: Beans, one of them offered nowhere; batches at a Location,
 * Archived, finished everywhere and of an Archived Bean; Grinders, Profiles,
 * Baskets, Tools, and Recipes at both Locations.
 */
async function seed(page: Page): Promise<Seeded> {
  const downtown = await createLocation(page, "Downtown");
  const riverside = await createLocation(page, "Riverside");
  await tabletAt(page, server, "Downtown 1", downtown, "73801", { "/beans": [], "/bean-batches": [], "/grinders": [], ...NO_DYE2_LISTS });

  const bean = async (name: string) => (await post<{ bean: { id: string } }>(page, "/api/beans", { content: { roaster: "Lantern Coffee Roasters", name } })).bean.id;
  const batch = async (beanId: string, content: Record<string, unknown>) =>
    (await post<{ batch: { id: string } }>(page, "/api/bean-batches", { beanId, content, locations: [{ locationId: downtown.id }] })).batch.id;
  const house = await bean("House Espresso");
  // Offered nowhere, having no batch, and not Archived.
  await bean("Guji Natural");
  const lantern = await bean("Guji Lantern");
  const decaf = await bean("Old Decaf");
  await batch(house, { roastDate: "2026-11-17", batchCode: "LR-0411" });
  const taken = await batch(house, { roastDate: "2026-11-10", batchCode: "LR-0405" });
  const finished = await batch(house, { roastDate: "2026-11-03", batchCode: "LR-0398" });
  await batch(decaf, { roastDate: "2026-10-20", batchCode: "LR-0380" });
  await archive(page, `bean-batches/${taken}`);
  // Archived, its code is free, and the next roast takes it: restoring it is then refused.
  await batch(house, { roastDate: "2026-11-24", batchCode: "LR-0405" });
  await put(page, `/api/bean-batches/${finished}/locations/${downtown.id}`, { atLocation: false });
  await archive(page, `beans/${lantern}`);
  await archive(page, `beans/${decaf}`);

  const grinder = async (model: string, at: { id: string }) => (await post<{ grinder: { id: string } }>(page, "/api/grinders", { locationId: at.id, content: { model } })).grinder.id;
  await grinder("Lab EK43", downtown);
  await archive(page, `grinders/${await grinder("Old Mythos", riverside)}`);

  const basket = async (name: string) => (await post<{ basket: { id: string } }>(page, "/api/baskets", { locationId: downtown.id, content: { name, size: "double" } })).basket.id;
  await basket("Lab 20g High-flow");
  await archive(page, `baskets/${await basket("Old 18g Ridged")}`);
  const tool = async (name: string) => (await post<{ tool: { id: string } }>(page, "/api/tools", { locationId: downtown.id, content: { name } })).tool.id;
  await tool("Lab WDT");
  await archive(page, `tools/${await tool("Old Tamper")}`);

  const recipe = async (at: { id: string }, slot: number | null, content: Record<string, unknown>) =>
    (await post<{ recipe: { id: string } }>(page, "/api/recipes", { locationId: at.id, slot, content })).recipe.id;
  await recipe(downtown, 1, { name: "House", beanId: house });
  await archive(page, `recipes/${await recipe(downtown, null, { name: "Guest Lantern", beanId: lantern })}`);
  await recipe(riverside, 1, { name: "River House" });
  await archive(page, `recipes/${await recipe(riverside, null, { name: "River Guest" })}`);

  // The tablet's Profiles, once they have joined the Library: the first is Archived.
  let profiles: { id: string; profileId?: string | null; title: string | null }[] = [];
  await expect
    .poll(async () => {
      profiles = ((await (await page.request.get("/api/profiles")).json()) as { profiles: typeof profiles }).profiles.filter((profile) => profile.title);
      return profiles.length;
    })
    .toBeGreaterThan(1);
  const [gone, kept] = profiles as [(typeof profiles)[number], (typeof profiles)[number]];
  await archive(page, `profiles/${encodeURIComponent(gone.profileId ?? gone.id)}`);

  return { downtown, riverside, profiles: { archived: gone.title!, current: kept.title! }, taken };
}

/** One of the Library's lists: where it is, what it holds, and one current and one Archived item of the seed by the name its row links. */
interface List {
  path: string;
  /** What it holds, which names the control and the search's count. */
  title: string;
  find: string;
  /** Its tables' names, in the first view and in the second. */
  tables: [string, string];
  current: string | RegExp;
  archived: string | RegExp;
  /** How the second view's line says what Archived means. */
  note: RegExp;
}

function lists(): List[] {
  return [
    { path: "/library/recipes", title: "Recipes", find: "Find a Recipe", tables: ["Recipes at Downtown", "Archived Recipes at Downtown"], current: "House", archived: "Guest Lantern", note: /^Archived Recipes are offered nowhere/ },
    { path: "/library/beans", title: "Beans", find: "Find a Bean", tables: ["Beans", "Archived Beans"], current: "House Espresso", archived: "Guji Lantern", note: /^Archived Beans are offered nowhere and are on no tablet's list\. They are kept so past Shots still name them\.$/ },
    {
      path: "/library/bean-batches",
      title: "Bean Batches",
      find: "Find a batch",
      tables: ["Bean Batches", "Finished and Archived Bean Batches"],
      current: /^House Espresso LR-0411, /,
      archived: /^House Espresso LR-0398, /,
      note: /^A finished batch is at no Location now\./,
    },
    { path: "/library/grinders", title: "Grinders", find: "Find a Grinder", tables: ["Grinders", "Archived Grinders"], current: "Lab EK43", archived: "Old Mythos", note: /^Archived Grinders are offered nowhere/ },
    { path: "/library/profiles", title: "Profiles", find: "Find a Profile", tables: ["Profiles", "Archived Profiles"], current: seeded.profiles.current, archived: seeded.profiles.archived, note: /^Archived Profiles are shown nowhere/ },
    { path: "/library/baskets", title: "Baskets", find: "Find a Basket", tables: ["Baskets", "Archived Baskets"], current: "Lab 20g High-flow", archived: "Old 18g Ridged", note: /^Archived Baskets are shown nowhere/ },
    { path: "/library/tools", title: "Tools", find: "Find a Tool", tables: ["Tools", "Archived Tools"], current: "Lab WDT", archived: "Old Tamper", note: /^Archived Tools are shown nowhere/ },
  ];
}

const control = (page: Page, title: string) => page.getByRole("radiogroup", { name: `Which ${title}` });
// A choice is named as its view and its count apart, "Archived, 2 items", where its text runs them together as "Archived 2" (#751).
const choice = (page: Page, title: string, name: string) => control(page, title).getByRole("radio", { name: new RegExp(`^${name}, \\d+ items?$`) });
const second = (list: List) => (list.title === "Bean Batches" ? "Finished and Archived" : "Archived");
const item = (scope: Page | Locator, name: string | RegExp) => scope.getByRole("link", { name, exact: true });

/**
 * That a segmented control's chosen item is told apart from its track by its fill or its border at 3:1 or more, and
 * its text reads, while the other item has neither, so it is the choice that stands out and not every item.
 */
async function expectChosenStandsOut(chosen: Locator, other: Locator, theme: string) {
  await expect(chosen).toBeChecked();
  await expect(other).not.toBeChecked();
  const measured = await contrasts(chosen);
  expect(Math.max(measured.fill, measured.border), `${theme}: the chosen segment's fill or border against the track`).toBeGreaterThanOrEqual(3);
  expect(measured.text, `${theme}: the chosen segment's text`).toBeGreaterThanOrEqual(4.5);
  const unchosen = await contrasts(other);
  expect(Math.max(unchosen.fill, unchosen.border), `${theme}: the other segment's fill or border against the track`).toBeLessThan(3);
}

/** That every button of a table's rows is in view at the width just set, with nothing to scroll sideways to reach one (#751). */
async function expectActionsInView(table: Locator, width: number) {
  await expect(table.getByRole("button").first()).toBeVisible();
  // Measured until the layout has settled at the width just set.
  await expect
    .poll(() =>
      table.evaluate((element) => {
        const container = element.parentElement!;
        return {
          scrolls: container.scrollWidth > container.clientWidth,
          beyond: Math.max(...[...element.querySelectorAll("button")].map((button) => button.getBoundingClientRect().right)) > window.innerWidth,
        };
      }),
    )
    .toEqual({ scrolls: false, beyond: false });
  expect(await table.page().evaluate(() => window.innerWidth)).toBe(width);
}

/** Runs `work` with a page signed in as a new account: Staff working at the Location, or a Viewer, named Sam Staff or Val Viewer unless `name` says otherwise. */
async function asNew(page: Page, browser: Browser, role: "staff" | "viewer", locationId: string | undefined, work: (page: Page) => Promise<void>, name = role === "staff" ? "Sam Staff" : "Val Viewer") {
  const { link } = await post<{ link: string }>(page, "/api/invites", { email: `${role}-${Date.now()}@example.com`, role, locationIds: locationId ? [locationId] : [] });
  const context = await browser.newContext({ baseURL: server.url() });
  try {
    const accepted = await context.request.post(`/api/invite-links/${new URL(link).pathname.split("/").at(-1)}/accept`, { data: { name, password: "account password 1" } });
    expect(accepted.status()).toBe(201);
    await work(await context.newPage());
  } finally {
    await context.close();
  }
}

test.beforeEach(({ page }) => signInAsAdmin(page));

test("every Library list opens on what is current, with the same toolbar, and has its Archived items in a view of their own that the address keeps", async ({ page }) => {
  seeded = await seed(page);

  for (const list of lists()) {
    await test.step(list.title, async () => {
      await page.goto(list.path);
      const [first, rest] = list.tables;
      const table = page.getByRole("table", { name: first, exact: true });
      // It opens on the current view, which names nothing Archived.
      await expect(item(table, list.current)).toBeVisible();
      await expect(item(page.getByRole("main"), list.archived)).toHaveCount(0);
      await expect(table).not.toContainText("Archived");
      await expect(choice(page, list.title, "Current")).toBeChecked();
      await expect(control(page, list.title).getByRole("radio")).toHaveText([/^Current \d+$/, new RegExp(`^${second(list)} \\d+$`)]);
      await expect(choice(page, list.title, second(list))).toBeVisible();

      // One toolbar: New, the search, named with no label drawn, and the control at the right end.
      const search = page.getByRole("search", { name: list.find });
      const box = search.getByRole("searchbox", { name: list.find });
      await expect(page.getByText(list.find, { exact: true })).toHaveCSS("position", "absolute");
      await expect(box).toHaveAttribute("placeholder", /\S/);
      const [newBox, searchBox, controlBox] = await Promise.all([page.getByRole("main").getByRole(list.title === "Profiles" ? "link" : "button", { name: /^New / }), box, control(page, list.title)].map((each) => each.boundingBox()));
      expect(Math.abs(newBox!.y + newBox!.height / 2 - (searchBox!.y + searchBox!.height / 2))).toBeLessThan(3);
      expect(searchBox!.x).toBeGreaterThan(newBox!.x + newBox!.width);
      expect(controlBox!.x).toBeGreaterThan(searchBox!.x + searchBox!.width);
      expect(Math.abs(controlBox!.y + controlBox!.height / 2 - (searchBox!.y + searchBox!.height / 2))).toBeLessThan(3);

      // The second view, kept in the address: only what is not current, with what that means in a tooltip beside the control.
      await choice(page, list.title, second(list)).click();
      await expect(page).toHaveURL(new RegExp(`${list.path}\\?view=archived$`));
      const archived = page.getByRole("table", { name: rest, exact: true });
      await expect(item(archived, list.archived)).toBeVisible();
      await expect(item(page.getByRole("main"), list.current)).toHaveCount(0);
      await expectTip(page.getByRole("main"), `${second(list)} ${list.title}`, list.note);
      await expect(archived.getByRole("button", { name: /^Restore / }).first()).toBeVisible();
      await page.reload();
      await expect(choice(page, list.title, second(list))).toBeChecked();
      await expect(item(archived, list.archived)).toBeVisible();

      // Both views read in the dark theme and fit a phone's width, the toolbar wrapping.
      await page.emulateMedia({ colorScheme: "dark" });
      await expect(page.locator("html")).toHaveClass(/\bdark\b/);
      expect(await textContrast(archived.getByRole("button", { name: /^Restore / }).first()), "dark: Restore").toBeGreaterThanOrEqual(4.5);
      // The chosen view is told apart by more than its text's brightness: its fill or border stands 3:1 from the track (#751).
      await expectChosenStandsOut(choice(page, list.title, second(list)), choice(page, list.title, "Current"), "dark");
      await page.setViewportSize(PHONE);
      await expectFits(page, PHONE.width);
      // Back returns to the current view, opened afresh without the address naming one.
      await page.goBack();
      await expect(page).toHaveURL(new RegExp(`${list.path}$`));
      await expect(choice(page, list.title, "Current")).toBeChecked();
      await expect(item(table, list.current)).toBeVisible();
      await expectFits(page, PHONE.width);
      await page.setViewportSize(WIDE);
      await page.emulateMedia({ colorScheme: "light" });
    });
  }

  // The Recipes list's checkbox and the Baskets' and Tools' Status filter are gone, and an address in their old forms opens the current view.
  for (const [path, title, current, archived] of [
    ["/library/recipes?archived=1", "Recipes", "House", "Guest Lantern"],
    ["/library/baskets?status=archived", "Baskets", "Lab 20g High-flow", "Old 18g Ridged"],
    ["/library/tools?status=archived", "Tools", "Lab WDT", "Old Tamper"],
  ] as const) {
    await page.goto(path);
    await expect(choice(page, title, "Current")).toBeChecked();
    await expect(item(page.getByRole("main"), current)).toBeVisible();
    await expect(item(page.getByRole("main"), archived)).toHaveCount(0);
    await expect(page.getByRole("checkbox", { name: /^Show archived/ })).toHaveCount(0);
    await expect(page.getByRole("combobox", { name: "Status" })).toHaveCount(0);
  }
});

test("the columns that only ever said Archived are gone, the Recipes list keeps a table for each Location, and a Bean offered nowhere is current", async ({ page }) => {
  const headers = (name: string) => page.getByRole("table", { name, exact: true }).getByRole("columnheader");
  await page.goto("/library/grinders");
  await expect(headers("Grinders")).toHaveText(["Model", "Burrs", "Location"]);
  await page.goto("/library/baskets");
  await expect(headers("Baskets")).toHaveText(["Name", "Size", "Diameter", "Shown at", "Created at"]);
  await page.goto("/library/tools");
  await expect(headers("Tools")).toHaveText(["Name", "Attributes", "Shown at", "Created at"]);
  await page.goto("/library/bean-batches");
  await expect(headers("Bean Batches")).toHaveText(["Batch", "Batch Code", "Roaster", "At", "Remaining in all"]);
  // Beans and Profiles keep theirs, which say other things.
  await page.goto("/library/profiles");
  await expect(headers("Profiles")).toHaveText(["Title", "Author", "Shown at", "Created at", "Kind", "Versions"]);
  await page.goto("/library/beans");
  await expect(headers("Beans")).toHaveText(["Name", "Roaster", "Offered at", "Created at", "Attention", "Batches", "Remaining in all"]);
  // A Bean with no batch anywhere is offered nowhere, and is still current.
  await expect(rows(page.getByRole("table", { name: "Beans", exact: true })).filter({ has: item(page, "Guji Natural") }).getByRole("cell").nth(2)).toHaveText("Nowhere");

  // Recipes: a table for each Location in both views, the Archived view with only the Locations that have one.
  await page.goto("/library/recipes");
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(["Downtown", "Riverside"]);
  await expect(headers("Recipes at Downtown")).toHaveText(["Slot", "Recipe", "Bean Batch", "Profile", "Dose and yield", "Grinder", "Reference Shot"]);
  await put(page, `/api/recipes/${await recipeId(page, seeded.riverside, "River Guest")}/archived`, { archived: false });
  await page.goto("/library/recipes?view=archived");
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(["Downtown"]);
  await expect(rows(page.getByRole("table", { name: "Archived Recipes at Downtown" }))).toHaveText([/^Guest LanternGuji Lantern.*Restore$/]);
  await archive(page, `recipes/${await recipeId(page, seeded.riverside, "River Guest")}`);
  // A Location whose Recipes are all Archived says so in the current view.
  const house = await recipeId(page, seeded.downtown, "House");
  await archive(page, `recipes/${house}`);
  await page.goto("/library/recipes");
  await expect(page.getByRole("region", { name: "Recipes at Downtown" })).toContainText("Its Recipes are all Archived.");
  await put(page, `/api/recipes/${house}/archived`, { archived: false });
});

async function recipeId(page: Page, location: { id: string }, name: string): Promise<string> {
  const { recipes } = (await (await page.request.get(`/api/locations/${location.id}/recipes`)).json()) as { recipes: { id: string; name: string | null }[] };
  return recipes.find((recipe) => recipe.name === name)!.id;
}

test("the Bean Batches list's second view has the batches finished everywhere, Archived or of an Archived Bean, each saying which, with Restore on the Archived alone", async ({ page }) => {
  await page.goto("/library/bean-batches");
  // Current: at a Location now, not Archived, of a Bean that is not.
  const current = page.getByRole("table", { name: "Bean Batches", exact: true });
  await expect(rows(current)).toHaveCount(2);
  await expect(rows(current).filter({ hasText: "LR-0411" })).toHaveCount(1);
  await expect(rows(current).filter({ hasText: "LR-0405" })).toHaveCount(1);
  await expect(control(page, "Bean Batches").getByRole("radio")).toHaveText(["Current 2", "Finished and Archived 3"]);
  // A screen reader hears each as a view and a count, not "Finished and Archived 3".
  await expect(control(page, "Bean Batches").getByRole("radio").first()).toHaveAccessibleName("Current, 2 items");
  await expect(control(page, "Bean Batches").getByRole("radio").last()).toHaveAccessibleName("Finished and Archived, 3 items");

  await choice(page, "Bean Batches", "Finished and Archived").click();
  const done = page.getByRole("table", { name: "Finished and Archived Bean Batches" });
  await expect(done.getByRole("columnheader")).toHaveText(["Batch", "Batch Code", "Status", "Actions"]);
  const row = (code: string) => rows(done).filter({ hasText: code });
  await expect(row("LR-0398").getByRole("cell").nth(2)).toHaveText("Finished");
  // With the day it was Archived (#740).
  await expect(row("LR-0405").getByRole("cell").nth(2)).toHaveText(/^Archivedon \w{3} \d+$/);
  // A batch of an Archived Bean is at its Location still, and says whose it is, the Bean linked.
  await expect(row("LR-0380").getByRole("cell").nth(2)).toHaveText("Bean ArchivedOld Decaf");
  await expect(row("LR-0380").getByRole("link", { name: "Old Decaf", exact: true })).toHaveAttribute("href", /^\/library\/beans\//);
  await expect(done.getByRole("button", { name: /^Restore / })).toHaveCount(1);
  await expect(row("LR-0405").getByRole("button", { name: /^Restore House Espresso LR-0405/ })).toBeVisible();

  // A restore refused says why, as the batch's page does: another batch has taken its Batch Code.
  await row("LR-0405").getByRole("button", { name: /^Restore / }).click();
  const refusal = page.getByRole("alert").filter({ hasText: "Another batch holds the Batch Code LR-0405" });
  await expect(refusal).toContainText("A code is one batch's until that batch is Archived.");
  await expect(refusal.getByRole("link")).toHaveAttribute("href", /^\/library\/bean-batches\//);
  await expect(row("LR-0405")).toHaveCount(1);
  // It is about this view, and goes with it.
  await choice(page, "Bean Batches", "Current").click();
  await expect(refusal).toHaveCount(0);
  await page.goBack();
  await expect(row("LR-0405")).toHaveCount(1);
  await expect(refusal).toHaveCount(0);

  // A restore allowed returns the batch to Current, as it is at a Location still, of a Bean that is not Archived.
  const { batches } = (await (await page.request.get("/api/bean-batches")).json()) as { batches: { bean: { id: string; name: string | null } }[] };
  const house = batches.find(({ bean }) => bean.name === "House Espresso")!.bean.id;
  const restored = (await post<{ batch: { id: string } }>(page, "/api/bean-batches", { beanId: house, content: { roastDate: "2026-11-26", batchCode: "LR-0420" }, locations: [{ locationId: seeded.downtown.id }] })).batch.id;
  await archive(page, `bean-batches/${restored}`);
  await page.goto("/library/bean-batches?view=archived");
  await row("LR-0420").getByRole("button", { name: /^Restore / }).click();
  await expect(row("LR-0420")).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: /^House Espresso LR-0420, .* restored\.$/ })).toBeFocused();
  await expect(control(page, "Bean Batches").getByRole("radio")).toHaveText(["Current 3", "Finished and Archived 3"]);
  await choice(page, "Bean Batches", "Current").click();
  await expect(rows(current).filter({ hasText: "LR-0420" })).toHaveCount(1);
  // Gone again, so the later tests count the seed's batches alone.
  expect((await page.request.delete(`/api/bean-batches/${restored}`)).status()).toBe(204);

  // Without the Beans the page can't tell a batch of an Archived Bean from a current one, so it says so and lists none.
  await page.route("**/api/beans", (route) => route.fulfill({ status: 503, json: { message: "The Beans could not be read" } }));
  await page.goto("/library/bean-batches");
  await expect(page.getByRole("alert").filter({ hasText: "The Beans could not be read" })).toBeVisible();
  await expect(page.getByText("LR-0380")).toHaveCount(0);
  await expect(page.getByRole("table", { name: "Bean Batches", exact: true })).toHaveCount(0);
});

test("a search looks only in the view shown, counts its matches, and says what the other view has too, leading there with the search kept", async ({ page }) => {
  await page.goto("/library/beans");
  const beans = page.getByRole("search", { name: "Find a Bean" });
  // The status line is there, empty, before anything is typed, so the first search's count is heard as it changes (#751).
  await expect(beans.getByRole("status")).toHaveText("");
  await beans.getByRole("searchbox").fill("guji");
  await expect(page).toHaveURL(/\/library\/beans\?q=guji$/);
  await expect(rows(page.getByRole("table", { name: "Beans", exact: true }))).toHaveText([/^Guji Natural/]);
  await expect(beans.getByRole("status")).toHaveText("1 of 2 Beans, 1 Archived Bean matches too");
  // By roaster too, and what is hidden never just reads as no match.
  await beans.getByRole("searchbox").fill("lantern guji");
  await expect(beans.getByRole("status")).toHaveText("1 of 2 Beans, 1 Archived Bean matches too");
  await beans.getByRole("searchbox").fill("guji lantern coffee");
  await expect(beans.getByRole("link", { name: "1 Archived Bean matches too" })).toBeVisible();
  // The status line says the other view's matches too, so a screen reader typing hears more than a dead end (#751),
  // and a search matching nothing here says so once, there, with no count of none (#751).
  await expect(beans.getByRole("status")).toHaveText("1 of 2 Beans, 1 Archived Bean matches too");
  await beans.getByRole("searchbox").fill("decaf");
  await expect(beans.getByRole("status")).toHaveText("No Bean matches, 1 Archived Bean matches too");
  await expect(beans.getByRole("status").getByRole("link", { name: "1 Archived Bean matches too" })).toBeVisible();
  await expect(page.getByRole("main").getByText(/No Bean matches|0 of/)).toHaveCount(1);
  await beans.getByRole("link", { name: "1 Archived Bean matches too" }).click();
  await expect(page).toHaveURL(/\/library\/beans\?q=decaf&view=archived$/);
  await expect(rows(page.getByRole("table", { name: "Archived Beans" }))).toHaveText([/^Old Decaf/]);
  await expect(beans.getByRole("status")).toHaveText("1 of 2 Beans");
  await beans.getByRole("searchbox").fill("o");
  await expect(beans.getByRole("link", { name: "2 current Beans match too" })).toBeVisible();
  await expect(beans.getByRole("status")).toHaveText(/^\d+ of \d+ Beans, 2 current Beans match too$/);
  await beans.getByRole("link", { name: "2 current Beans match too" }).click();
  await expect(page).toHaveURL(/\/library\/beans\?q=o$/);
  await page.setViewportSize(PHONE);
  await expectFits(page, PHONE.width);
  await page.setViewportSize(WIDE);

  // Bean Batches, found as before, with the other view's line in its own words.
  await page.goto("/library/bean-batches?q=LR-03");
  const batches = page.getByRole("search", { name: "Find a batch" });
  await expect(batches.getByRole("status")).toHaveText("No batch matches, 2 finished or Archived batches match too");
  await expect(page.getByRole("main").getByText(/No batch matches|0 of/)).toHaveCount(1);
  await batches.getByRole("link", { name: "2 finished or Archived batches match too" }).click();
  await expect(rows(page.getByRole("table", { name: "Finished and Archived Bean Batches" }))).toHaveCount(2);
  await batches.getByRole("searchbox").fill("LR-04");
  await expect(batches.getByRole("link", { name: "2 current batches match too" })).toBeVisible();

  // Recipes by name, Bean or Profile; Grinders by model; Profiles by title; Baskets and Tools as before.
  await page.goto("/library/recipes?q=lantern");
  const recipes = page.getByRole("search", { name: "Find a Recipe" });
  await expect(recipes.getByRole("status")).toHaveText("No Recipe matches, 1 Archived Recipe matches too");
  await expect(page.getByRole("main").getByText(/No Recipe matches|0 of/)).toHaveCount(1);
  await expect(page.getByRole("heading", { level: 2 })).toHaveCount(0);
  await recipes.getByRole("link", { name: "1 Archived Recipe matches too" }).click();
  await expect(rows(page.getByRole("table", { name: "Archived Recipes at Downtown" }))).toHaveCount(1);
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(["Downtown"]);
  await recipes.getByRole("searchbox").fill("river");
  await expect(recipes.getByRole("status")).toHaveText("1 of 2 Recipes, 1 current Recipe matches too");
  await expect(recipes.getByRole("link", { name: "1 current Recipe matches too" })).toBeVisible();
  // By its Bean alone: the current House is of House Espresso.
  await recipes.getByRole("searchbox").fill("espresso");
  await expect(recipes.getByRole("status")).toHaveText("No Recipe matches, 1 current Recipe matches too");
  await expect(recipes.getByRole("link", { name: "1 current Recipe matches too" })).toBeVisible();

  await page.goto("/library/grinders?q=mythos");
  await expect(page.getByRole("search", { name: "Find a Grinder" }).getByRole("link", { name: "1 Archived Grinder matches too" })).toBeVisible();
  await page.goto(`/library/profiles?q=${encodeURIComponent(seeded.profiles.archived)}`);
  await page.getByRole("search", { name: "Find a Profile" }).getByRole("link", { name: /^\d+ Archived Profiles? match(es)? too$/ }).click();
  await expect(item(page.getByRole("table", { name: "Archived Profiles" }), seeded.profiles.archived)).toBeVisible();
  // The Archived view of Baskets has no Shown at filter, being shown nowhere, and a Location chosen in the current view doesn't hide what matches there.
  await page.goto(`/library/baskets?q=ridged&shownAt=${seeded.downtown.id}`);
  const baskets = page.getByRole("search", { name: "Find a Basket" });
  await expect(baskets.getByRole("combobox", { name: "Shown at" })).toBeVisible();
  await baskets.getByRole("link", { name: "1 Archived Basket matches too" }).click();
  await expect(item(page.getByRole("table", { name: "Archived Baskets" }), "Old 18g Ridged")).toBeVisible();
  await expect(baskets.getByRole("combobox", { name: "Shown at" })).toHaveCount(0);
  // A Location chosen with nothing typed narrows the current view alone: an Archived Basket, shown nowhere, matches no Location.
  await page.goto(`/library/baskets?shownAt=${seeded.riverside.id}`);
  await expect(baskets.getByRole("status")).toHaveText("No Basket matches");
  await expect(baskets.getByRole("link")).toHaveCount(0);
});

test("Restore is on a row for those who restore the item on its page: no Viewer, and Staff for a Recipe only where they work", async ({ page, browser }) => {
  await asNew(page, browser, "viewer", undefined, async (vals) => {
    for (const list of lists()) {
      await vals.goto(`${list.path}?view=archived`);
      await expect(item(vals.getByRole("table", { name: list.tables[1], exact: true }), list.archived)).toBeVisible();
      await expect(vals.getByRole("button", { name: /^Restore/ }), list.path).toHaveCount(0);
      await expect(vals.getByRole("main").getByRole("button", { name: /^New / }), list.path).toHaveCount(0);
    }
  });
  // Staff restore the Library's shared items anywhere, and a Recipe at a Location they work at.
  await asNew(page, browser, "staff", seeded.riverside.id, async (sams) => {
    for (const list of lists().filter(({ title }) => title !== "Recipes")) {
      await sams.goto(`${list.path}?view=archived`);
      await expect(sams.getByRole("table", { name: list.tables[1], exact: true }).getByRole("button", { name: /^Restore / }).first(), list.path).toBeVisible();
    }
    await sams.goto("/library/recipes?view=archived");
    await expect(item(sams.getByRole("table", { name: "Archived Recipes at Downtown" }), "Guest Lantern")).toBeVisible();
    await expect(sams.getByRole("table", { name: "Archived Recipes at Downtown" }).getByRole("button", { name: /^Restore/ })).toHaveCount(0);
    const atRiverside = sams.getByRole("table", { name: "Archived Recipes at Riverside" });
    await atRiverside.getByRole("button", { name: "Restore River Guest" }).click();
    // Restored with no confirmation, it leaves the view, and its Location with it.
    await expect(atRiverside).toHaveCount(0);
    await expect(sams.getByRole("alertdialog")).toHaveCount(0);
    await sams.goto("/library/recipes");
    await expect(item(sams.getByRole("table", { name: "Recipes at Riverside" }), "River Guest")).toBeVisible();
  });
});

test("Restore in a row restores the item without a confirmation and takes it out of the view, whose control goes once nothing is Archived", async ({ page }) => {
  for (const list of lists().filter(({ title }) => title !== "Bean Batches")) {
    await test.step(list.title, async () => {
      await page.goto(`${list.path}?view=archived`);
      const archived = page.getByRole("table", { name: list.tables[1], exact: true });
      const row = rows(archived).filter({ has: item(page, list.archived) });
      await row.getByRole("button", { name: /^Restore / }).click();
      await expect(row).toHaveCount(0);
      // It says what it restored, and has the focus the row's button had.
      await expect(page.getByRole("status").filter({ hasText: / restored\.$/ })).toBeFocused();
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      await expect(page.getByRole("alert")).toHaveCount(0);
      await page.goto(list.path);
      await expect(item(page.getByRole("table", { name: list.tables[0], exact: true }), list.archived)).toBeVisible();
    });
  }

  // Grinders, Baskets and Tools have nothing Archived now: the view asked for says so and keeps its control, and the list opened afresh draws none.
  await page.goto("/library/grinders?view=archived");
  await expect(page.getByText("No Grinder is Archived.")).toBeVisible();
  await expect(control(page, "Grinders").getByRole("radio")).toHaveText(["Current 2", "Archived 0"]);
  await choice(page, "Grinders", "Current").click();
  await expect(rows(page.getByRole("table", { name: "Grinders", exact: true }))).toHaveCount(2);
  await expect(control(page, "Grinders")).toHaveCount(0);
  for (const [path, title] of [["/library/baskets", "Baskets"], ["/library/tools", "Tools"]] as const) {
    await page.goto(path);
    await expect(rows(page.getByRole("table", { name: title, exact: true }))).toHaveCount(2);
    await expect(control(page, title)).toHaveCount(0);
  }

  // A list whose items are all Archived says so.
  const { grinders } = (await (await page.request.get("/api/grinders")).json()) as { grinders: { id: string }[] };
  for (const { id } of grinders) await archive(page, `grinders/${id}`);
  await page.goto("/library/grinders");
  await expect(page.getByText("Every Grinder is Archived.")).toBeVisible();
  await expect(control(page, "Grinders").getByRole("radio")).toHaveText(["Current 0", "Archived 2"]);
  // Its "Archived" leads to them.
  await page.getByRole("main").getByRole("link", { name: "Archived", exact: true }).click();
  await expect(page).toHaveURL(/\/library\/grinders\?view=archived$/);
});

test("the accounts table opens on the active accounts, with the deactivated in a view of their own that has Reactivate", async ({ page, browser }) => {
  let samsId = "";
  await asNew(page, browser, "staff", seeded.downtown.id, async () => undefined);
  // A name as long as one may be, with no space to break at, which a phone's table must still fit (#751).
  const longName = "Wilhelmina".repeat(10);
  await asNew(page, browser, "viewer", undefined, async () => undefined, longName);
  const { accounts } = (await (await page.request.get("/api/accounts")).json()) as { accounts: { id: string; name: string; deactivatedAt: string | null }[] };
  // The accounts earlier tests made are deactivated, all but the last, which this one deactivates on the page.
  const others = accounts.filter(({ name }) => name !== "Ada Admin");
  samsId = [...others].reverse().find(({ name }) => name === "Sam Staff")!.id;
  for (const { id } of others.filter(({ id }) => id !== samsId)) expect((await page.request.post(`/api/accounts/${id}/deactivate`)).status()).toBeLessThan(300);
  const deactivated = others.length - 1;

  await page.goto("/accounts");
  const active = page.getByRole("table", { name: "Accounts", exact: true });
  // No Status column, which would say only Active.
  await expect(active.getByRole("columnheader")).toHaveText(["Name", "Email", "Role", "Actions"]);
  await expect(rows(active)).toHaveCount(2);
  await expect(active).not.toContainText("Active");
  const which = page.getByRole("radiogroup", { name: "Which accounts" });
  await expect(which.getByRole("radio")).toHaveText(["Active 2", `Deactivated ${deactivated}`]);
  await expect(which.getByRole("radio").first()).toHaveAccessibleName("Active, 2 accounts");
  await expect(which.getByRole("radio").last()).toHaveAccessibleName(`Deactivated, ${deactivated} account${deactivated === 1 ? "" : "s"}`);
  await expect(which.getByRole("radio", { name: /^Active/ })).toBeChecked();
  // A row's dialog stays open as the table folds to a phone's width and back, its button's cell drawn at both (#751).
  await active.getByRole("button", { name: "Edit Sam Staff's role" }).click();
  const roleDialog = page.getByRole("dialog", { name: "Role of Sam Staff" });
  await expect(roleDialog).toBeVisible();
  // Read by selector, as the open dialog hides the page behind it from its roles.
  const headers = page.locator('table[aria-label="Accounts"] th');
  await page.setViewportSize(PHONE);
  await expect(headers).toHaveText(["Name", "Actions"]);
  await expect(roleDialog).toBeVisible();
  await page.setViewportSize(WIDE);
  await expect(headers).toHaveText(["Name", "Email", "Role", "Actions"]);
  await expect(roleDialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(roleDialog).toHaveCount(0);
  // At a phone's width every row's buttons are in view, its email and role under its name (#751).
  await page.setViewportSize(PHONE);
  await expect(active.getByRole("columnheader")).toHaveText(["Name", "Actions"]);
  await expect(rows(active).filter({ hasText: "Sam Staff" }).getByRole("cell").first()).toContainText("Staff at Downtown");
  await expectActionsInView(active, PHONE.width);
  await expect(active.getByRole("button", { name: "Reset Sam Staff's password" })).toBeInViewport();
  await expectFits(page, PHONE.width);
  await page.setViewportSize(WIDE);
  await expect(active.getByRole("columnheader")).toHaveText(["Name", "Email", "Role", "Actions"]);

  const sam = rows(active).filter({ has: page.getByRole("button", { name: "Deactivate Sam Staff" }) });
  await sam.getByRole("button", { name: "Deactivate Sam Staff" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Deactivate" }).click();
  await expect(rows(active)).toHaveCount(1);
  await expect(which.getByRole("radio")).toHaveText(["Active 1", `Deactivated ${deactivated + 1}`]);

  await which.getByRole("radio", { name: /^Deactivated/ }).click();
  await expect(page).toHaveURL(/\/accounts\?view=deactivated$/);
  const gone = page.getByRole("table", { name: "Deactivated accounts" });
  await expect(gone.getByRole("columnheader")).toHaveText(["Name", "Email", "Role", "Deactivated", "Actions"]);
  await expect(rows(gone)).toHaveCount(deactivated + 1);
  await expect(page.getByRole("button", { name: "Deactivate Ada Admin" })).toHaveCount(0);
  // Each says when it was deactivated, and has Reactivate.
  await expect(rows(gone).first().getByRole("cell").nth(3)).toHaveText(/\d/);
  await expect(gone.getByRole("button", { name: /^Reactivate / })).toHaveCount(deactivated + 1);
  await page.reload();
  await expect(which.getByRole("radio", { name: /^Deactivated/ })).toBeChecked();
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator("html")).toHaveClass(colorScheme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/);
    expect(await textContrast(rows(gone).first().getByRole("cell").nth(3)), colorScheme).toBeGreaterThanOrEqual(4.5);
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize(PHONE);
  await expect(gone.getByRole("columnheader")).toHaveText(["Name", "Actions"]);
  await expectActionsInView(gone, PHONE.width);
  await expect(rows(gone).first().getByRole("cell").first()).toContainText(/Deactivated .*\d/);
  await expect(gone.getByRole("button", { name: `Reactivate ${longName}` })).toBeInViewport();
  await expectFits(page, PHONE.width);
  // As on an iPad held upright, where the table has its columns but not a desktop's room: the long name wraps there too.
  await page.setViewportSize(TABLET);
  await expect(gone.getByRole("columnheader")).toHaveText(["Name", "Email", "Role", "Deactivated", "Actions"]);
  await expectActionsInView(gone, TABLET.width);
  await expectFits(page, TABLET.width);
  await page.setViewportSize(WIDE);

  // Reactivated, each leaves the view; with none left it says so, and the table opened afresh has no control.
  for (let left = deactivated + 1; left > 0; left--) {
    await gone.getByRole("button", { name: /^Reactivate / }).first().click();
    await expect(rows(gone)).toHaveCount(left - 1);
  }
  await expect(page.getByText("No account is deactivated.")).toBeVisible();
  await expect(which).toBeVisible();
  await page.goto("/accounts");
  await expect(rows(active)).toHaveCount(deactivated + 2);
  await expect(which).toHaveCount(0);
  // Invitations and Connected Apps are as they were.
  await expect(page.getByRole("heading", { name: "Invites", level: 2 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Connected Apps", level: 2 })).toBeVisible();
});
