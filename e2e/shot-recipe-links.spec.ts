import { expect, type Browser, type Page, test } from "@playwright/test";
import { dye2GlobalIdOf, dye2RecipeIdOf } from "@decent-sync/protocol";
import { shotFixture } from "../server/test/support/shot-fixtures.js";
import { SimulatedDye2, dye2List, openDye2Dashboard, recordedDye2MainTablet, selectRecipeInDye2 } from "../server/test/support/simulated-dye2.js";
import { NO_DYE2_LISTS, SimulatedTablet, derivedDe1Pro, settingsFor } from "../server/test/support/simulated-tablet.js";
import { useFreshServer } from "./support/fresh-server.js";
import { createLocation, signInAsAdmin } from "./support/seed.js";
import { chooseFilter, closeFilters, field, filterChip, openCard, openFilters, recipeAction, recipeActions, rows } from "./support/locators.js";

// Shots linked to their Recipe and Basket (tickets #147 and #216): each
// Recipe's and Basket's page lists its Shots, linked by the `recipeId` their
// Workflow named, in a Recipe Slot or not, and the Shots list filters by
// them; an Admin hard-deletes a Recipe no Shot was pulled with, which leaves
// every tablet, but not one a Shot was, nor a Basket a Recipe names, and
// Staff delete nothing. Simulated tablets running the built plugin act as
// DYE2 v0.1.33 does with the steps recorded from it
// (server/test/fixtures/decaid/dye2-v0.1.26/ and later). Serials are made up, from
// 49501.
const server = useFreshServer({ env: { SYNC_HEARTBEAT_SECONDS: "1" } });

const sam = { name: "Sam Staff", email: "sam@example.com", password: "staff password 1" };

type Record_ = Record<string, unknown>;

test.beforeEach(({ page }) => signInAsAdmin(page));

test("each Recipe's and Basket's page counts its Shots and opens them in the Shots list, which filters by Recipe and by Basket", async ({ page }) => {
  const { bar1, one, two } = await lab(page, "Uptown", 49501);
  await pullWith(page, bar1, ETHIOPIA, one, "uptown-ethiopia", 49501);
  await pullWith(page, bar1, BRAZIL, two, "uptown-brazil", 49501);
  const basket = (await recipe(page, two)).content.basketId as string;

  // A Recipe's page says how many Shots it has in the period chosen (#547), and opens them in the Shots list, at its
  // preset of the same days: the last 7 here, which hold a Shot pulled just now whatever the hour.
  await page.goto(`/library/recipes/${one}?period=week`);
  const shots = page.getByRole("region", { name: "Shots" });
  await expect(shots).toHaveText("Shots1 Shot in the last 7 daysOpen in the Shots list");
  await expect(shots.getByRole("table")).toHaveCount(0);
  await shots.getByRole("link", { name: "Open in the Shots list" }).click();
  await expect(page).toHaveURL(new RegExp(`/shots\\?recipeId=${one}&period=7days$`));
  await expect(rows(page.getByRole("table", { name: "Shots" }))).toHaveCount(1);
  await rows(page.getByRole("table", { name: "Shots" })).first().getByRole("link").first().click();
  await expect(page).toHaveURL(/\/shots\/uptown-ethiopia$/);
  // Its Details name its Recipe, in no Recipe Slot, and its title links to it.
  await expect(field(await openCard(page, "Details"), "Recipe")).toHaveText("Fixture Ethiopia Espresso");
  await page.getByRole("heading", { level: 1 }).getByRole("link", { name: "Fixture Ethiopia Espresso" }).click();
  await expect(page.getByRole("heading", { name: "Fixture Ethiopia Espresso", level: 1 })).toBeVisible();

  // The Brazil's Shot, by its Recipe in the Shots list.
  await page.goto(`/shots?recipeId=${two}`);
  const list = page.getByRole("table", { name: "Shots" });
  await expect(rows(list)).toHaveCount(1);
  await expect(filterChip(page, "Recipe")).toHaveText("Recipe:Fixture Brazil Espresso, Uptown");
  await chooseFilter(page, "Recipe", "Any Recipe");
  await expect(rows(list)).toHaveCount(2);

  // By its Basket, which its page lists it under too.
  const basketName = (await page.request.get(`/api/baskets/${basket}`).then((response) => response.json()) as { basket: { name: string } }).basket.name;
  await chooseFilter(page, "Basket", basketName);
  await expect(page).toHaveURL(new RegExp(`basketId=${basket}`));
  await expect(list.getByRole("link", { name: /./ }).first()).toBeVisible();
  await page.goto(`/shots/uptown-brazil`);
  // The Brazil's Shot names the Recipe Slot the Brazil is in, and links to its Basket.
  const details = await openCard(page, "Details");
  await expect(field(details, "Recipe")).toHaveText("Fixture Brazil Espresso (slot 2)");
  await expect(field(details, "Basket")).toHaveText(basketName);
  await field(details, "Basket").getByRole("link").click();
  await expect(page.getByRole("heading", { name: basketName, level: 1 })).toBeVisible();
  // The Basket's page counts the Shot, of any day, and opens it in the Shots list.
  await expect(shots).toHaveText("Shots1 ShotOpen in the Shots list");
  await expect(shots.getByRole("link", { name: "Open in the Shots list" })).toHaveAttribute("href", `/shots?basketId=${basket}`);
});

test("the Recipe filter lists an Archived Recipe in a group headed Archived, which still finds its Shot, and the Basket filter, with none Archived, draws no group", async ({ page }) => {
  const { bar1, one, two } = await lab(page, "Archway", 49521);
  await pullWith(page, bar1, ETHIOPIA, one, "archway-ethiopia", 49521);
  await pullWith(page, bar1, BRAZIL, two, "archway-brazil", 49521);
  expect((await page.request.put(`/api/recipes/${one}/archived`, { data: { archived: true } })).status()).toBe(200);
  const [ethiopia, brazil] = ["Fixture Ethiopia Espresso, Archway", "Fixture Brazil Espresso, Archway"];

  await page.goto("/shots");
  const list = page.getByRole("table", { name: "Shots" });
  const filters = await openFilters(page);
  await filters.getByRole("combobox", { name: "Recipe", exact: true }).click();
  const offered = page.getByRole("listbox");
  // Those not Archived, as before, then the Archived, then the choice for none, last.
  // Every Shot of this file's was pulled with a Recipe loaded, so no choice for none follows the group, which may hold
  // other tests' Recipes too.
  await expect(offered.getByRole("option", { name: ethiopia, exact: true })).toBeVisible();
  const names = await offered.getByRole("option").allTextContents();
  const archived = await offered.getByRole("group", { name: "Archived" }).getByRole("option").allTextContents();
  expect(names[0]).toBe("Any Recipe");
  expect(archived).toContain(ethiopia);
  expect(archived).not.toContain(brazil);
  expect(names.slice(-archived.length)).toEqual(archived);
  expect(names.indexOf(brazil)).toBeLessThan(names.length - archived.length);
  // A Shot found by an Archived Recipe, whose chip reads as any other's.
  await page.getByRole("option", { name: ethiopia, exact: true }).click();
  await closeFilters(page);
  await expect(page).toHaveURL(new RegExp(`recipeId=${one}`));
  await expect(rows(list)).toHaveCount(1);
  await expect(list.locator('a[href="/shots/archway-ethiopia"]').first()).toBeVisible();
  await expect(filterChip(page, "Recipe")).toHaveText(`Recipe:${ethiopia}`);

  // No Basket is Archived: its filter draws no group.
  await (await openFilters(page)).getByRole("combobox", { name: "Basket", exact: true }).click();
  await expect(page.getByRole("listbox").getByRole("option").first()).toHaveText("Any Basket");
  await expect(page.getByRole("listbox").getByRole("group")).toHaveCount(0);
});

test("an Admin hard-deletes a Recipe no Shot was pulled with from every tablet, but not one a Shot was, nor a Basket a Recipe names, and Staff cannot", async ({
  page,
  browser,
}) => {
  const { location, bar1, bar2, one, two } = await lab(page, "Belmont", 49511);
  await pullWith(page, bar1, ETHIOPIA, one, "belmont-ethiopia", 49511);

  // Staff working there see no Delete, and are refused one.
  await asStaff(browser, page, location, async (samsPage) => {
    await samsPage.goto(`/library/recipes/${two}`);
    await expect(samsPage.getByRole("heading", { name: "Fixture Brazil Espresso", level: 1 })).toBeVisible();
    expect(await recipeActions(samsPage)).toEqual(["Take out of its slot", "Archive"]);
    expect((await samsPage.request.delete(`/api/recipes/${two}`)).status()).toBe(403);
  });

  // The Recipe a Shot was pulled with stays.
  await page.goto(`/library/recipes/${one}`);
  await recipeAction(page, "Delete");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByRole("alert")).toContainText("A Shot names this Recipe, so it cannot be deleted.");

  // A Basket a Recipe names stays.
  const created = await page.request.post("/api/baskets", { data: { locationId: location.id, content: { name: "Belmont 22 g" } } });
  expect(created.status()).toBe(201);
  const basket = ((await created.json()) as { basket: { id: string } }).basket.id;
  expect((await page.request.patch(`/api/recipes/${two}`, { data: { content: { basketId: basket } } })).status()).toBe(200);
  await page.goto(`/library/baskets/${basket}`);
  await page.getByRole("button", { name: "Delete" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByRole("alert")).toContainText("A Recipe names this Basket, so it cannot be deleted.");

  // The Recipe no Shot was pulled with goes, from both tablets.
  await page.goto(`/library/recipes/${two}`);
  await recipeAction(page, "Delete");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(page).toHaveURL(new RegExp(`/locations/${location.id}$`));
  for (const tablet of [bar1, bar2]) await expect.poll(() => recipeRecords(tablet).some((record) => dye2GlobalIdOf(record) === two)).toBe(false);
  expect(recipeRecords(bar1).some((record) => dye2GlobalIdOf(record) === one)).toBe(true);
  expect((await page.request.get(`/api/recipes/${two}`)).status()).toBe(404);
});

/** The record ids of the recording's Ethiopia, in no slot, and its Brazil, in slot 2, as DYE2 numbered recipes before v0.1.25 (fixtures/decaid/dye2-v0.1.26/library.json). */
const ETHIOPIA = "1";
const BRAZIL = "2";

/**
 * A Location with two Machines: Bar 1, the first there, the recording's
 * tablet running DYE2 v0.1.33 (recordedDye2MainTablet), whose eight recipes
 * become the Location's Recipes under their ids, its beans' names begun
 * with the Location's, and Bar 2, whose tablet has no DYE2 lists, written
 * every one of them. Resolves with the Recipes the Ethiopia and the Brazil
 * are.
 */
async function lab(page: Page, name: string, serial: number) {
  const location = await createLocation(page, name);
  const bar1 = await tabletAt(page, `${name} 1`, location, recordedDye2MainTablet(String(serial), name));
  const bar2 = await tabletAt(page, `${name} 2`, location, { ...derivedDe1Pro({ serial: String(serial + 1) }), "/beans": [], "/bean-batches": [], "/grinders": [], "/profiles": [], ...NO_DYE2_LISTS });
  const recordOf = (id: string) => dye2GlobalIdOf(recipeRecords(bar1).find((record) => record.id === id));
  await expect.poll(() => [recordOf(ETHIOPIA), recordOf(BRAZIL)]).not.toContain(null);
  const [one, two] = [recordOf(ETHIOPIA)!, recordOf(BRAZIL)!];
  for (const id of [one, two]) await expect.poll(() => recipeRecords(bar2).some((record) => dye2GlobalIdOf(record) === id)).toBe(true);
  return { location, bar1, bar2, one, two };
}

/**
 * Applies the recipe on the tablet's DYE2 dashboard, by its pill where it
 * shows one, as for one in a slot, and otherwise from DYE2's Select Recipe
 * page, then pulls a Shot with the Workflow as it stands, its samples a
 * tenth of a second apart, once the Workflow names it and the server has
 * the Recipe loaded on a Machine, as this Shot lasts too little to span the
 * plugin's report of it, and waits for the Shot to be linked to the Recipe.
 */
async function pullWith(page: Page, tablet: SimulatedTablet, recordId: string, recipeId: string, id: string, serial: number): Promise<void> {
  const dashboard = await openDye2Dashboard(tablet);
  const applied = dashboard.recipePills().some((pill) => pill.id === recordId) ? await dashboard.applyRecipe(recordId) : (await selectRecipeInDye2(tablet, recordId)).applied;
  expect(applied?.workflow?.status).toBe(200);
  await expect.poll(() => dye2RecipeIdOf(tablet.workflow())).toBe(recordId);
  await expect
    .poll(async () => {
      const { machines } = (await (await page.request.get("/api/machines")).json()) as { machines: { loadedRecipe: { recipe: { id: string } } | null }[] };
      return machines.some((machine) => machine.loadedRecipe?.recipe.id === recipeId);
    })
    .toBe(true);
  const fixture = shotFixture();
  const samples = fixture.measurements as Record_[];
  const startedAt = Date.now() - (samples.length - 1) * 100;
  tablet.pullShot({
    ...fixture,
    id,
    timestamp: new Date(startedAt).toISOString(),
    measurements: samples.map((sample, index) => ({ ...sample, machine: { ...(sample.machine as Record_), timestamp: new Date(startedAt + index * 100).toISOString().slice(0, -1) } })),
    workflow: { ...structuredClone(tablet.workflow()), machine: { ...((fixture.workflow as Record_).machine as Record_), serialNumber: String(serial) } },
  });
  await expect
    .poll(async () => {
      const response = await page.request.get(`/api/shots/${id}`);
      return response.ok() ? ((await response.json()) as { shot: { recipe: { id: string } | null } }).shot.recipe?.id : undefined;
    })
    .toBe(recipeId);
}

async function recipe(page: Page, id: string): Promise<{ content: Record_ }> {
  return ((await (await page.request.get(`/api/recipes/${id}`)).json()) as { recipe: { content: Record_ } }).recipe;
}

/** The tablet's DYE2 recipes. */
function recipeRecords(tablet: SimulatedTablet): Record_[] {
  const list = dye2List(tablet, "recipes");
  return Array.isArray(list) ? (list as Record_[]) : [];
}

/** Runs `act` as Sam, Staff at the Location, signed in in a browser of their own. */
async function asStaff(browser: Browser, page: Page, location: { id: string }, act: (samsPage: Page) => Promise<void>): Promise<void> {
  const response = await page.request.post("/api/invites", { data: { email: sam.email, role: "staff", locationIds: [location.id] } });
  expect(response.status()).toBe(201);
  const { link } = (await response.json()) as { link: string };
  const samsBrowser = await browser.newContext({ baseURL: server.url() });
  try {
    const accepted = await samsBrowser.request.post(`/api/invite-links/${new URL(link).pathname.split("/").at(-1)}/accept`, { data: sam });
    expect(accepted.status()).toBe(201);
    await act(await samsBrowser.newPage());
  } finally {
    await samsBrowser.close();
  }
}

/** A Machine at the Location, its tablet connected, polling every 5 s of its time, which runs 50 times faster here. */
async function tabletAt(page: Page, name: string, location: { id: string }, api: Record<string, unknown>): Promise<SimulatedTablet> {
  const response = await page.request.post("/api/machines", { data: { name, locationId: location.id } });
  expect(response.status()).toBe(201);
  const { token } = (await response.json()) as { token: string };
  const tablet = SimulatedTablet.load({ settings: { ...settingsFor({ serverUrl: server.url(), token }), PollSeconds: 5 }, api, dye2: new SimulatedDye2(), timeScale: 50 });
  await tablet.waitForLog(/^Connected to /);
  return tablet;
}
