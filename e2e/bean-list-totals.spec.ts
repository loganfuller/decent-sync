import { expect, type Page, test } from "@playwright/test";
import { useFreshServer } from "./support/fresh-server.js";
import { rows } from "./support/locators.js";
import { createLocation, signInAsAdmin } from "./support/seed.js";

// The Beans list's Batches and Remaining in all columns (ticket #764): how
// many of each Bean's batches are at a Location now, and what the Locations
// that track them hold in all, as the server counts them, saying what the
// line beside the title of the Batches card on the Bean's own page does.
// Everything is made through the REST API, on no tablet.
useFreshServer();

type Record_ = Record<string, unknown>;
type Place = Awaited<ReturnType<typeof createLocation>>;

test.beforeEach(({ page }) => signInAsAdmin(page));

async function post<T>(page: Page, path: string, data: unknown): Promise<T> {
  const response = await page.request.post(path, { data });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as T;
}

async function put(page: Page, path: string, data: unknown): Promise<void> {
  const response = await page.request.put(path, { data });
  expect(response.status(), await response.text()).toBe(200);
}

const bean = async (page: Page, name: string) => (await post<{ bean: { id: string } }>(page, "/api/beans", { content: { roaster: "Lantern Coffee Roasters", name } })).bean.id;

/** A batch of the Bean, created at the Location with the weight, or untracked with none given. */
const batch = async (page: Page, beanId: string, at: Place, remainingWeight?: number) =>
  (await post<{ batch: { id: string } }>(page, "/api/bean-batches", { beanId, content: {}, locations: [{ locationId: at.id, ...(remainingWeight !== undefined && { remainingWeight }) }] })).batch.id;

/** The Beans this file's tests share, made by the first of them: one for each wording of the two cells. */
let seeded: { tracked: string; untracked: string; finished: string; none: string; retired: string } | undefined;

async function seed(page: Page) {
  if (seeded) return seeded;
  const downtown = await createLocation(page, "Downtown");
  const riverside = await createLocation(page, "Riverside");
  // At two Locations, each with a weight, with an untracked batch, a finished one and an Archived one beside it.
  const tracked = await bean(page, "Ethiopia Guji Natural");
  const both = await batch(page, tracked, downtown, 3240);
  await put(page, `/api/bean-batches/${both}/locations/${riverside.id}`, { atLocation: true, remainingWeight: 1850 });
  await batch(page, tracked, downtown);
  const gone = await batch(page, tracked, downtown, 700);
  await put(page, `/api/bean-batches/${gone}/locations/${downtown.id}`, { atLocation: false });
  await put(page, `/api/bean-batches/${await batch(page, tracked, riverside, 500)}/archived`, { archived: true });
  // At a Location, and none with a weight.
  const untracked = await bean(page, "House Espresso");
  await batch(page, untracked, downtown);
  // Its only batch finished everywhere, and one with no batch at all.
  const finished = await bean(page, "Kenya Nyeri AA");
  await put(page, `/api/bean-batches/${await batch(page, finished, downtown, 900)}/locations/${downtown.id}`, { atLocation: false });
  const none = await bean(page, "Sumatra Lintong");
  // Archived, with a batch whose own state still says it is at a Location.
  const retired = await bean(page, "Old Decaf");
  await batch(page, retired, downtown, 400);
  await put(page, `/api/beans/${retired}/archived`, { archived: true });
  return (seeded = { tracked, untracked, finished, none, retired });
}

const beansTable = (page: Page) => page.getByRole("table", { name: "Beans", exact: true });
/** A Bean's cells in the list, by its name. */
const cells = (page: Page, name: string) => rows(beansTable(page)).filter({ has: page.getByRole("link", { name, exact: true }) }).getByRole("cell");

test("the Beans list has a Batches and a Remaining in all column, right-aligned, which say what the line on each Bean's page does, and its Archived view has neither", async ({ page }) => {
  const beans = await seed(page);
  await page.goto("/library/beans");
  const headers = beansTable(page).getByRole("columnheader");
  await expect(headers).toHaveText(["Name", "Roaster", "Offered at", "Created at", "Attention", "Batches", "Remaining in all"]);
  for (const name of ["Batches", "Remaining in all"]) await expect(beansTable(page).getByRole("columnheader", { name, exact: true })).toHaveCSS("text-align", "right");
  // Still by name, then roaster, with none of the Archived.
  await expect(rows(beansTable(page))).toHaveText([/^Ethiopia Guji Natural/, /^House Espresso/, /^Kenya Nyeri AA/, /^Sumatra Lintong/]);

  // A weight in grams; "Not tracked" for batches at a Location with no weight; a dash in both for no batch at a Location.
  const expected = [
    { id: beans.tracked, name: "Ethiopia Guji Natural", batches: "2", remaining: "5090 g", line: "2 at a Location, 5090 g in all" },
    { id: beans.untracked, name: "House Espresso", batches: "1", remaining: "Not tracked", line: "1 at a Location, none with a weight" },
    { id: beans.finished, name: "Kenya Nyeri AA", batches: "-", remaining: "-", line: "None at a Location" },
    { id: beans.none, name: "Sumatra Lintong", batches: "-", remaining: "-", line: undefined },
  ];
  for (const { name, batches, remaining } of expected) {
    await expect(cells(page, name).nth(5), name).toHaveText(batches);
    await expect(cells(page, name).nth(6), name).toHaveText(remaining);
    await expect(cells(page, name).nth(5)).toHaveCSS("text-align", "right");
    await expect(cells(page, name).nth(6)).toHaveCSS("text-align", "right");
  }

  // Each agrees with the line beside the title of the Batches card on the Bean's page.
  for (const { id, name, line } of expected) {
    await page.goto(`/library/beans/${id}`);
    await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
    const card = page.getByRole("region", { name: "Batches", exact: true });
    // A Bean with no batch at all has no line, which a dash in both cells says too.
    if (line === undefined) await expect(card.getByText(/at a Location/)).toHaveCount(0);
    else await expect(card.getByText(line, { exact: true })).toBeVisible();
  }

  // The Archived view keeps its own columns.
  await page.goto("/library/beans?view=archived");
  const archived = page.getByRole("table", { name: "Archived Beans" });
  await expect(rows(archived)).toHaveText([/^Old Decaf/]);
  await expect(archived.getByRole("columnheader", { name: "Batches" })).toHaveCount(0);
  await expect(archived.getByRole("columnheader", { name: "Remaining in all" })).toHaveCount(0);
});

test("the list reads the previous release's server, as during a deploy: with neither value sent, both cells show a dash", async ({ page }) => {
  await seed(page);
  await page.route("**/api/beans", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const answer = await route.fetch();
    const older = ({ batchesAtLocation: _count, totalRemainingWeight: _total, ...found }: Record_) => found;
    await route.fulfill({ response: answer, json: { beans: ((await answer.json()) as { beans: Record_[] }).beans.map(older) } });
  });
  await page.goto("/library/beans");
  await expect(rows(beansTable(page))).toHaveText([/^Ethiopia Guji Natural/, /^House Espresso/, /^Kenya Nyeri AA/, /^Sumatra Lintong/]);
  for (const name of ["Ethiopia Guji Natural", "House Espresso", "Sumatra Lintong"]) {
    await expect(cells(page, name).nth(5), name).toHaveText("-");
    await expect(cells(page, name).nth(6), name).toHaveText("-");
  }
});
