import { expect, type Locator, type Page, test } from "@playwright/test";
import { useFreshServer } from "./support/fresh-server.js";
import { createLocation, signInAsAdmin } from "./support/seed.js";
import { rows } from "./support/locators.js";

// Where an Archived item is still named, and where it stops being counted
// (ticket #739): the confirmation before Archive lists the Recipes that
// still name the item, in both of its forms, the button on a page and the
// choice in a More menu, and never stops the Archive; and a Bean whose
// duplicate is Archived shows no Likely duplicate badge and no card. The
// Shot filters' Archived group is with the Shots they come from
// (shot-links.spec.ts, shot-recipe-links.spec.ts), and a Profile's
// confirmation with its tablet (profile-management.spec.ts). What the server
// answers is archived-still-named.test.ts's.
const server = useFreshServer();

type Record_ = Record<string, unknown>;

const AS_TODAY = "It is offered nowhere from now on, and archived on every tablet that holds it, but kept, so past Shots still name it. It can be restored.";

test.beforeEach(({ page }) => signInAsAdmin(page));

/** Creates an item through the REST API, and resolves with its id. */
async function create(page: Page, path: string, data: Record_): Promise<string> {
  const response = await page.request.post(`/api${path}`, { data });
  expect(response.status(), `${path}: ${await response.text()}`).toBe(201);
  return (Object.values((await response.json()) as Record<string, { id: string }>)[0]!).id;
}

/** What a confirmation lists of the Recipes that still name the item. */
const stillNamed = (dialog: Locator) => dialog.getByRole("group", { name: /^\d+ Recipes? still names? it$/ });

/** Opens the confirmation before Archive from the button on an item's page. */
async function archiveFromButton(page: Page, path: string): Promise<Locator> {
  await page.goto(path);
  await page.getByRole("main").getByRole("button", { name: "Archive", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("It is offered nowhere from now on");
  return dialog;
}

/** Opens the confirmation before Archive from the More menu beside an item's name. */
async function archiveFromMenu(page: Page, path: string): Promise<Locator> {
  await page.goto(path);
  await page.getByRole("main").getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText(AS_TODAY);
  return dialog;
}

/**
 * A cafe and a lab, by name in that order, with a Bean of two batches, a
 * Grinder, a Basket and a Tool: a Recipe at the cafe in slot 2 naming the
 * first batch and each of the rest, one at the lab in no slot naming the
 * other batch and the Tool, and an Archived one naming them all.
 */
async function library(page: Page, name: string) {
  const cafe = await createLocation(page, `${name} cafe`);
  const lab = await createLocation(page, `${name} lab`);
  const bean = await create(page, "/beans", { content: { roaster: "Roux", name: `${name} Huila` } });
  const batch = await create(page, "/bean-batches", { beanId: bean, content: { roastDate: "2026-11-01" }, locations: [{ locationId: cafe.id }] });
  const otherBatch = await create(page, "/bean-batches", { beanId: bean, content: { roastDate: "2026-11-08" }, locations: [{ locationId: lab.id }] });
  const spareBatch = await create(page, "/bean-batches", { beanId: bean, content: { roastDate: "2026-11-15" }, locations: [{ locationId: lab.id }] });
  const grinder = await create(page, "/grinders", { locationId: cafe.id, content: { model: `${name} EK43` } });
  const spareGrinder = await create(page, "/grinders", { locationId: cafe.id, content: { model: `${name} spare` } });
  const basket = await create(page, "/baskets", { locationId: cafe.id, content: { name: `${name} 18g` } });
  const tool = await create(page, "/tools", { locationId: cafe.id, content: { name: `${name} WDT` } });
  const all = { beanBatchId: batch, grinderId: grinder, basketId: basket, toolIds: [tool] };
  const espresso = await create(page, "/recipes", { locationId: cafe.id, slot: 2, content: { name: "Huila espresso", dose: 18, ...all } });
  const filter = await create(page, "/recipes", { locationId: lab.id, slot: null, content: { name: "Huila filter", dose: 15, beanBatchId: otherBatch, toolIds: [tool] } });
  const retired = await create(page, "/recipes", { locationId: cafe.id, slot: null, content: { name: "Huila retired", dose: 18, ...all } });
  expect((await page.request.put(`/api/recipes/${retired}/archived`, { data: { archived: true } })).status()).toBe(200);
  return { cafe, lab, bean, batch, otherBatch, spareBatch, grinder, spareGrinder, basket, tool, espresso, filter };
}

test("the confirmation before Archive, from the button on a page, lists the Recipes that still name a Bean, a Grinder, a Basket and a Tool, each linked with its Location and Recipe Slot, and Archives all the same", async ({
  page,
}) => {
  const made = await library(page, "Named");
  const atCafe = "Huila espresso Named cafe, slot 2";
  const atLab = "Huila filter Named lab, no slot";

  // A Bean's are those naming any of its batches, at any Location: the Archived Recipe is not among them.
  let dialog = await archiveFromButton(page, `/library/beans/${made.bean}`);
  await expect(dialog).toContainText(AS_TODAY);
  await expect(stillNamed(dialog).getByText("2 Recipes still name it", { exact: true })).toBeVisible();
  await expect(stillNamed(dialog).getByRole("listitem")).toHaveText([atCafe, atLab]);
  // A screen reader hears how many, and Chromium the list as well, with the rest as the dialog opens.
  await expect(dialog).toHaveAccessibleDescription(/^It is offered nowhere from now on.* 2 Recipes still name it/);
  await expect(stillNamed(dialog)).toContainText("They keep naming it until someone picks another Bean for them.");
  await expect(stillNamed(dialog).getByRole("link", { name: "Huila espresso" })).toHaveAttribute("href", `/library/recipes/${made.espresso}`);
  await expect(stillNamed(dialog).getByRole("link", { name: "Huila filter" })).toHaveAttribute("href", `/library/recipes/${made.filter}`);
  // Cancelled, nothing changes.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("region", { name: "Archived", exact: true })).toHaveCount(0);

  // One Recipe reads as one.
  dialog = await archiveFromButton(page, `/library/grinders/${made.grinder}`);
  await expect(stillNamed(dialog).getByText("1 Recipe still names it", { exact: true })).toBeVisible();
  await expect(stillNamed(dialog).getByRole("listitem")).toHaveText([atCafe]);
  await expect(stillNamed(dialog)).toContainText("It keeps naming it until someone picks another Grinder for it.");
  await dialog.getByRole("button", { name: "Cancel" }).click();

  dialog = await archiveFromButton(page, `/library/baskets/${made.basket}`);
  await expect(dialog).toContainText("removed from every tablet's DYE2 list");
  await expect(stillNamed(dialog).getByRole("listitem")).toHaveText([atCafe]);
  await expect(stillNamed(dialog)).toContainText("It keeps naming it until someone picks another Basket for it.");
  await dialog.getByRole("button", { name: "Cancel" }).click();

  // A Recipe names any number of Tools, so it is taken out of them. Archive goes ahead whatever names it.
  dialog = await archiveFromButton(page, `/library/tools/${made.tool}`);
  await expect(stillNamed(dialog).getByRole("listitem")).toHaveText([atCafe, atLab]);
  await expect(stillNamed(dialog)).toContainText("They keep naming it until someone takes it out of them.");
  await dialog.getByRole("button", { name: "Archive" }).click();
  await expect(page.getByRole("region", { name: "Archived", exact: true })).toBeVisible();
  // The Recipes keep naming it.
  expect(((await (await page.request.get(`/api/recipes/${made.espresso}`)).json()) as { recipe: { content: { toolIds: string[] } } }).recipe.content.toolIds).toEqual([made.tool]);

  // A link in the confirmation opens the Recipe.
  dialog = await archiveFromButton(page, `/library/beans/${made.bean}`);
  await stillNamed(dialog).getByRole("link", { name: "Huila filter" }).click();
  await expect(page).toHaveURL(new RegExp(`/library/recipes/${made.filter}$`));
  await expect(page.getByRole("heading", { name: "Huila filter", level: 1 })).toBeVisible();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
});

test("the confirmation before Archive, from a batch's More menu, lists the Recipes that still name the batch, and Archives all the same", async ({ page }) => {
  const made = await library(page, "Menu");
  // Those naming this batch, not its Bean's other batch.
  const dialog = await archiveFromMenu(page, `/library/bean-batches/${made.batch}`);
  await expect(stillNamed(dialog).getByText("1 Recipe still names it", { exact: true })).toBeVisible();
  await expect(stillNamed(dialog).getByRole("listitem")).toHaveText(["Huila espresso Menu cafe, slot 2"]);
  await expect(dialog).toHaveAccessibleDescription(/^It is offered nowhere from now on.* 1 Recipe still names it/);
  await expect(stillNamed(dialog)).toContainText("It keeps naming it until someone picks another Bean Batch for it.");
  await expect(stillNamed(dialog).getByRole("link", { name: "Huila espresso" })).toHaveAttribute("href", `/library/recipes/${made.espresso}`);
  await dialog.getByRole("button", { name: "Archive" }).click();
  await expect(page.getByRole("region", { name: "Archived", exact: true })).toBeVisible();
});

test("the confirmation before Archive is as before where no Recipe names the item, in both of its forms, and against the previous release's server", async ({ page }) => {
  const made = await library(page, "Bare");
  // The button on a page.
  let dialog = await archiveFromButton(page, `/library/grinders/${made.spareGrinder}`);
  await expect(dialog).toContainText(AS_TODAY);
  await expect(stillNamed(dialog)).toHaveCount(0);
  await expect(dialog).toHaveAccessibleDescription(AS_TODAY);
  await expect(dialog).not.toContainText(/Recipes? still/);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  // The choice in a More menu.
  dialog = await archiveFromMenu(page, `/library/bean-batches/${made.spareBatch}`);
  await expect(stillNamed(dialog)).toHaveCount(0);
  await expect(dialog).not.toContainText(/Recipes? still/);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  // A confirmation given no detail, such as Delete beside it, keeps its description.
  await page.getByRole("main").getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toHaveAccessibleDescription(/^It is deleted from every tablet that holds it/);
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();

  // The previous release's server sends no Recipes with a Bean, Grinder, Basket or Tool (ADR-0025): each confirmation is as before, and Archives.
  const older = (key: string) => async (route: import("@playwright/test").Route) => {
    if (route.request().method() !== "GET") return route.continue();
    const answer = await route.fetch();
    const read = (await answer.json()) as Record<string, Record_>;
    const { recipes: _recipes, ...item } = read[key]!;
    await route.fulfill({ response: answer, json: { ...read, [key]: item } });
  };
  await page.route(`**/api/beans/${made.bean}`, older("bean"));
  await page.route(`**/api/grinders/${made.grinder}`, older("grinder"));
  await page.route(`**/api/baskets/${made.basket}`, older("basket"));
  await page.route(`**/api/tools/${made.tool}`, older("tool"));
  for (const path of [`/library/beans/${made.bean}`, `/library/baskets/${made.basket}`, `/library/tools/${made.tool}`, `/library/grinders/${made.grinder}`]) {
    dialog = await archiveFromButton(page, path);
    await expect(stillNamed(dialog)).toHaveCount(0);
    await expect(dialog).not.toContainText(/Recipes? still/);
    if (!path.includes("grinders")) await dialog.getByRole("button", { name: "Cancel" }).click();
  }
  await dialog.getByRole("button", { name: "Archive" }).click();
  await expect(page.getByRole("region", { name: "Archived", exact: true })).toBeVisible();
});

test("a Bean whose only duplicate is Archived shows no Likely duplicate badge and no card, and an Archived Bean shows neither", async ({ page }) => {
  const kept = await create(page, "/beans", { content: { roaster: "Roux", name: "Twice Guji" } });
  await create(page, "/beans", { content: { roaster: "Roux", name: "Once Sidra" } });
  // A second Bean of the same roaster and name, as two tablets' records never merged: the REST API refuses to create one.
  const database = await server.connectDatabase();
  let other: string;
  try {
    other = (await database.query<{ id: string }>("INSERT INTO beans (id, content, match_key) SELECT gen_random_uuid(), content, match_key FROM beans WHERE id = $1 RETURNING id::text AS id", [kept]))
      .rows[0]!.id;
  } finally {
    await database.end();
  }
  const beans = page.getByRole("table", { name: "Beans" });
  const named = (name: string) => rows(beans).filter({ has: page.getByRole("link", { name, exact: true }) });
  const card = page.getByRole("list", { name: "Likely duplicates" });

  // Two of them: each is the other's likely duplicate, in the list and on its page.
  await page.goto("/library/beans");
  await expect(named("Twice Guji")).toHaveCount(2);
  await expect(named("Twice Guji").getByText("Likely duplicate", { exact: true })).toHaveCount(2);
  await expect(named("Once Sidra").getByText("Likely duplicate", { exact: true })).toHaveCount(0);
  await page.goto(`/library/beans/${kept}`);
  await expect(card.getByRole("link")).toHaveAttribute("href", `/library/beans/${other}`);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Likely duplicate");

  // Archiving one of the two settles it: the Bean kept has no badge and no card.
  await archiveFromButton(page, `/library/beans/${other}`).then((dialog) => dialog.getByRole("button", { name: "Archive" }).click());
  await expect(page.getByRole("region", { name: "Archived", exact: true })).toBeVisible();
  // The Archived one shows neither.
  await expect(page.getByRole("heading", { level: 1 })).not.toContainText("Likely duplicate");
  await expect(card).toHaveCount(0);
  await page.goto(`/library/beans/${kept}`);
  await expect(page.getByRole("heading", { name: /Twice Guji/, level: 1 })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).not.toContainText("Likely duplicate");
  await expect(card).toHaveCount(0);
  await page.goto("/library/beans");
  await expect(named("Twice Guji")).toHaveCount(1);
  await expect(beans.getByText("Likely duplicate", { exact: true })).toHaveCount(0);
  // Among the Archived, it has no badge either.
  await page.goto("/library/beans?view=archived");
  await expect(named("Twice Guji")).toHaveCount(1);
  await expect(beans.getByText("Likely duplicate", { exact: true })).toHaveCount(0);
});
