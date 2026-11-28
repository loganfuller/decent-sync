import { expect, type Page, test } from "@playwright/test";
import { GLOBAL_ID_KEY, RECIPE_SLOT_FIELD } from "@decent-sync/protocol";
import { DYE2_NAMESPACE, dye2List } from "../server/test/support/simulated-dye2.js";
import { NO_DYE2_LISTS, SimulatedTablet, derivedProfile } from "../server/test/support/simulated-tablet.js";
import { useFreshServer } from "./support/fresh-server.js";
import { tabletAt } from "./support/tablets.js";
import { createLocation, signInAsAdmin } from "./support/seed.js";
import { expectSlot, field, openCard, recipeAction, recipeActions, rows } from "./support/locators.js";
import { expectTip } from "./support/tooltips.js";
import { roastDay } from "./support/days.js";

// Recipes in the management interface (ticket #143): each Location's Recipe
// Slots and its Recipes in no slot, a Recipe created and edited with the
// Recipe form, offering slots 1 to 9, moved between slots, taken out of its
// slot, Archived and restored; what the form offers at the Location, and
// when every slot holds a Recipe; a Recipe whose batch is finished there
// flagged; its Lost Edits; and what Staff may change; and a
// Recipe copied to another Location (ticket #144); its steam, hot water and
// flush settings, each held or the Machine's own (ticket #173). Simulated tablets running
// the built plugin save Profiles, which have no REST create, and make
// Lost Edits; what each Location's tablets are written is
// server/test/library-recipe-management.test.ts's and
// library-recipe-copies.test.ts's. Serials are made up, from 45501.
const server = useFreshServer({ env: { SYNC_HEARTBEAT_SECONDS: "1" } });

/** What each Machine's tablet holds over derivedDe1Pro()'s: no library, and DYE2's lists empty. */
const tabletApi = { "/beans": [], "/bean-batches": [], "/grinders": [], "/profiles": [], ...NO_DYE2_LISTS };

type Record_ = Record<string, unknown>;

test.beforeEach(({ page }) => signInAsAdmin(page));

test("Staff create a Recipe in slot 3 of the nine at their Location with a batch from elsewhere and a hidden Profile, edit it, and can't change another Location's", async ({
  page,
  browser,
}) => {
  const lab = await createLocation(page, "Roastery lab");
  const cafe = await createLocation(page, "Uptown");
  const cafeTablet = await tabletAt(page, server, "Uptown 1", cafe, "45503", tabletApi);
  // A batch at the cafe only, and a Profile saved on the cafe's tablet, shown there only.
  await createBatch(page, "Guji", cafe);
  const profile = await cafeTablet.addProfile(derivedProfile("Uptown Bloom", 7.25));
  const profileId = String(profile.id);
  await expect.poll(async () => (await page.request.get(`/api/profiles/${encodeURIComponent(profileId)}`)).status()).toBe(200);
  const elsewhere = await createRecipe(page, cafe, 1, { name: "Uptown Espresso" });

  const sam = await staffAt(page, browser, "sam@example.com", lab);
  try {
    const samsPage = await sam.newPage();
    await samsPage.goto(`/locations/${lab.id}`);
    const recipes = samsPage.getByRole("region", { name: "Recipes" });
    await expect(recipes).toContainText("No Recipe is in a slot here yet.");
    await expectTip(
      recipes,
      "Recipes",
      /^Its Recipe Slots, 1 to 9, shared by every Machine here.+ Every Recipe here not Archived is on each tablet here\.\s*Streamline's DYE strip shows slots 1 to 5 only\. A Recipe in 6 to 9 is a button on a Skin that shows nine, and is listed by DYE2\.\s*A Recipe in 1 to 5 is on the strip exactly while it is in its slot: taking it off any Machine's strip takes it out of its slot here\.$/,
    );
    await recipes.getByRole("button", { name: "New Recipe" }).click();
    const form = samsPage.getByRole("form", { name: "New Recipe" });
    await form.getByLabel("Name", { exact: true }).fill("Lab Guji");
    await form.getByLabel("Beverage").fill("Espresso");
    await form.getByLabel("Bean Batch").click();
    // Under "Elsewhere: saving adds it at Roastery lab", with where it is.
    await samsPage.getByRole("group", { name: "Elsewhere: saving adds it at Roastery lab" }).getByRole("option", { name: `Guji, roasted ${roastDay("2026-10-01")}, at Uptown` }).click();
    await form.getByLabel("Profile").click();
    await samsPage.getByRole("option", { name: "Uptown Bloom (shows it here)" }).click();
    await form.getByLabel("Dose (g)").fill("18");
    await form.getByLabel("Yield (g)").fill("40");
    // A grind setting is kept as typed, as a three-dial grinder's, as DYE2 keeps one.
    await form.getByLabel("Grind setting").fill("1.1.0");
    // A feed rate beside the RPM, as text, as DYE2 v0.1.34 keeps one.
    await form.getByLabel("Feed rate").fill("MF");
    // On the strip exactly while in a slot: no switch of its own.
    await expect(form.getByText("Shown on the dashboard")).toHaveCount(0);
    await form.getByLabel("Recipe Slot").click();
    await samsPage.getByRole("option", { name: "A slot of my choosing" }).click();
    // The slots offered are the Location's nine.
    await form.getByLabel("Slot", { exact: true }).click();
    await expect(samsPage.getByRole("option")).toHaveText(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
    await samsPage.getByRole("option", { name: "3", exact: true }).click();
    // The form says what saving offers at the lab.
    const also = form.getByRole("status", { name: "Saving also" });
    await expect(also).toContainText(`adds the Bean Batch Guji, roasted ${roastDay("2026-10-01")} at Roastery lab`);
    await expect(also).toContainText("shows the Profile Uptown Bloom at Roastery lab");
    await form.getByRole("button", { name: "Create" }).click();

    await expect(samsPage.getByRole("heading", { name: "Lab Guji", level: 1 })).toBeVisible();
    await expectSlot(samsPage, 3, "Roastery lab");
    const main = samsPage.getByRole("main");
    await expectTip(
      main,
      "Recipe",
      "Its dial as saved on tablets or here, with the edits made since, which reach every tablet at its Location. It is the whole Shot: a Machine that loads it is left with none of what it holds none of here, such as a Grinder or Basket.Only the fields it has set are shown, until the rest are asked for. A Machine loading it takes each steam, hot water and flush setting it holds, and keeps its own of each it does not. A steam temperature turns the Machine's steam on as it loads, and one of Off turns it off, there and on every Machine that has the Recipe loaded.",
    );
    const details = samsPage.getByRole("region", { name: "Recipe", exact: true });
    await expect(field(details, "Profile")).toHaveText("Uptown Bloom");
    await expect(field(details, "Bean Batch")).toHaveText(`Guji, roasted ${roastDay("2026-10-01")}`);
    await expect(field(details, "Grind setting")).toHaveText("1.1.0");
    await expect(field(details, "Feed rate")).toHaveText("MF");
    await expect(details.locator("dt", { hasText: "Shown on the dashboard" })).toHaveCount(0);
    // A new Recipe holds no steam, hot water or flush setting: none is shown until the fields not set are asked for.
    await expect(details.getByRole("term").filter({ hasText: /^Flush time$/ })).toHaveCount(0);
    await details.getByRole("button", { name: /^Show the \d+ fields not set$/ }).click();
    await expect(field(details, "Flush time")).toHaveText("Machine's own");
    await expect(field(details, "RPM")).toHaveText("-");
    await details.getByRole("button", { name: "Hide the fields not set" }).click();
    await expect(details.getByRole("term").filter({ hasText: /^Flush time$/ })).toHaveCount(0);

    await samsPage.getByRole("button", { name: "Edit the Recipe" }).click();
    const edit = samsPage.getByRole("form", { name: "Edit Lab Guji" });
    await expect(edit.getByLabel("Grind setting")).toHaveValue("1.1.0");
    await edit.getByLabel("Dose (g)").fill("18.5");
    await edit.getByLabel("Grind setting").fill("2.50");
    await expect(edit.getByLabel("Feed rate")).toHaveValue("MF");
    // A feeder's RPM typed as a number is kept as typed.
    await edit.getByLabel("Feed rate").fill("1200");
    // An RPM of 0 is none, as a dose of 0 is: the form says so, and an empty field says none.
    await edit.getByLabel("RPM").fill("0");
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(edit.getByRole("alert")).toHaveText("RPM must be above 0: leave it empty for none");
    await edit.getByLabel("RPM").fill("");
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(field(details, "Dose")).toHaveText("18.5 g");
    await expect(field(details, "Feed rate")).toHaveText("1200");
    // One that reads as a number is kept as one.
    await expect(field(details, "Grind setting")).toHaveText("2.5");

    // The lab's page lists it in slot 3.
    await samsPage.getByRole("link", { name: "← Roastery lab" }).click();
    const slot3 = rows(samsPage.getByRole("table", { name: "Recipe Slots" })).filter({ hasText: "Lab Guji" });
    await expect(slot3.getByRole("cell").first()).toHaveText("3");
    await expect(slot3).toContainText("18.5 g → 40 g");

    // At the cafe, where Sam does not work, nothing can be changed.
    await samsPage.goto(`/library/recipes/${elsewhere.id}`);
    await expect(samsPage.getByRole("heading", { name: "Uptown Espresso", level: 1 })).toBeVisible();
    await expect(samsPage.getByText("Only Admins, and Staff working at Uptown, change its Recipes.")).toBeVisible();
    await expect(samsPage.getByRole("button", { name: "Edit the Recipe" })).toHaveCount(0);
    // Its menu holds only the copy Sam may make of it, to the lab.
    expect(await recipeActions(samsPage)).toEqual(["Copy to a Location"]);
    await samsPage.goto(`/locations/${cafe.id}`);
    await expect(samsPage.getByRole("table", { name: "Recipe Slots" })).toContainText("Uptown Espresso");
    await expect(samsPage.getByRole("button", { name: "New Recipe" })).toHaveCount(0);
  } finally {
    await sam.close();
  }
});

test("moving a Recipe from slot 2 to slot 4 swaps the two, keeping its history, and one taken out of its slot is kept, Archived and restored", async ({ page }) => {
  const lab = await createLocation(page, "Slots lab");
  const two = await createRecipe(page, lab, 2, { name: "Slots Brazil", dose: 18 });
  await createRecipe(page, lab, 4, { name: "Slots Ethiopia", dose: 17 });

  await page.goto(`/library/recipes/${two.id}`);
  await expectSlot(page, 2, "Slots lab");
  await page.getByRole("button", { name: "Move to a slot" }).click();
  const move = page.getByRole("form", { name: "Move the Recipe" });
  await move.getByLabel("Slot", { exact: true }).click();
  await page.getByRole("option", { name: "4", exact: true }).click();
  await expect(move.getByRole("list", { name: "About this slot" })).toContainText("Slot 4 holds Slots Ethiopia, which moves to slot 2.");
  await move.getByRole("button", { name: "Move" }).click();
  await expectSlot(page, 4, "Slots lab");
  // The moved Recipe keeps its history: the move above its creation.
  const history = rows((await openCard(page, "History")).getByRole("table", { name: "History" }));
  await expect(history.nth(0)).toContainText("Slot at Slots lab4");
  await expect(history.last()).toContainText("NameSlots Brazil");

  // A dialog an action opens gives the keyboard's focus back as it closes: to the button that opened it, or to More
  // for one opened from the menu.
  await page.getByRole("button", { name: "Move to a slot" }).click();
  await expect(move).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(move).toBeHidden();
  await expect(page.getByRole("button", { name: "Move to a slot" })).toBeFocused();
  await recipeAction(page, "Take out of its slot");
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("button", { name: "More", exact: true })).toBeFocused();
  await recipeAction(page, "Copy to a Location");
  await expect(page.getByRole("form", { name: "Copy the Recipe" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("main").getByRole("button", { name: "More", exact: true })).toBeFocused();

  // Taken out of its slot, it is listed in no slot at the lab, and Slots Ethiopia stays in slot 2.
  await recipeAction(page, "Take out of its slot");
  await page.getByRole("alertdialog").getByRole("button", { name: "Take it out" }).click();
  await expect(page.getByText("In no slot at Slots lab")).toBeVisible();
  await page.getByRole("link", { name: "← Slots lab" }).click();
  await expect(rows(page.getByRole("table", { name: "Recipes in no slot" }))).toHaveText([/Slots Brazil/]);
  // Where a tablet finds one in no slot stays on the page.
  await expect(page.getByRole("region", { name: "Recipes" })).toContainText("Found on each tablet here in DYE2's Select Recipe page.");
  await expect(rows(page.getByRole("table", { name: "Recipe Slots" }))).toHaveText([/^2Slots Ethiopia/]);

  // Archived and restored, it stays in no slot.
  await page.getByRole("link", { name: "Slots Brazil" }).click();
  await recipeAction(page, "Archive");
  await page.getByRole("alertdialog").getByRole("button", { name: "Archive" }).click();
  await expect(page.getByText("Kept at Slots lab in no slot")).toBeVisible();
  await expect(page.getByRole("button", { name: /^(Move to|Put in) a slot$/ })).toHaveCount(0);
  // Restored from the banner its page leads with (#740).
  await page.getByRole("region", { name: "Archived", exact: true }).getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText("In no slot at Slots lab")).toBeVisible();
  await page.getByRole("button", { name: "Put in a slot" }).click();
  await move.getByLabel("Move it to").click();
  await page.getByRole("option", { name: "The next free slot (1)" }).click();
  await move.getByRole("button", { name: "Move" }).click();
  await expectSlot(page, 1, "Slots lab");
});

test("with every slot holding a Recipe, a new Recipe's next free slot says so and is none, and a move offers only a slot chosen", async ({ page }) => {
  const lab = await createLocation(page, "Full lab");
  for (const slot of [1, 2, 3, 4, 5, 6, 7, 8, 9]) await createRecipe(page, lab, slot, { name: `Full ${slot}` });
  const kept = await createRecipe(page, lab, null, { name: "Full kept" });

  await page.goto(`/locations/${lab.id}`);
  await page.getByRole("region", { name: "Recipes" }).getByRole("button", { name: "New Recipe" }).click();
  const form = page.getByRole("form", { name: "New Recipe" });
  await form.getByLabel("Recipe Slot").click();
  await page.getByRole("option", { name: "The next free slot (none: every slot holds a Recipe)" }).click();
  await expect(form.getByRole("list", { name: "About this slot" })).toHaveText("Every slot here holds a Recipe, so it is kept here in no slot.");

  await page.goto(`/library/recipes/${kept.id}`);
  await page.getByRole("button", { name: "Put in a slot" }).click();
  await page.getByRole("form", { name: "Move the Recipe" }).getByLabel("Move it to").click();
  await expect(page.getByRole("option")).toHaveText(["A slot of my choosing"]);
});

test("New Recipe on the Library's Recipes tab creates one at the Location chosen, in its next free slot, or Staff's only Location without asking", async ({ page, browser }) => {
  const north = await createLocation(page, "Tab north");
  const south = await createLocation(page, "Tab south");
  await createRecipe(page, south, 1, { name: "South 1" });

  // An Admin chooses the Location first; the form then offers that Location's next free slot.
  await page.goto("/library/recipes");
  await page.getByRole("button", { name: "New Recipe" }).click();
  const dialog = page.getByRole("dialog", { name: "New Recipe" });
  await expect(dialog.getByRole("form", { name: "New Recipe" })).toHaveCount(0);
  await dialog.getByLabel("Location", { exact: true }).click();
  await page.getByRole("option", { name: "Tab south" }).click();
  const form = dialog.getByRole("form", { name: "New Recipe" });
  await expect(form.getByLabel("Recipe Slot")).toHaveText("The next free slot (2)");
  await form.getByLabel("Name", { exact: true }).fill("South 2");
  await form.getByRole("button", { name: "Create" }).click();
  await expectSlot(page, 2, "Tab south");

  // Staff working at one Location have it chosen for them.
  const sam = await staffAt(page, browser, "tab-sam@example.com", north);
  try {
    const samsPage = await sam.newPage();
    await samsPage.goto("/library/recipes");
    await samsPage.getByRole("button", { name: "New Recipe" }).click();
    const samsDialog = samsPage.getByRole("dialog", { name: "New Recipe" });
    await expect(samsDialog.getByLabel("Location", { exact: true })).toHaveText("Tab north");
    const samsForm = samsDialog.getByRole("form", { name: "New Recipe" });
    await samsForm.getByLabel("Name", { exact: true }).fill("North 1");
    await samsForm.getByRole("button", { name: "Create" }).click();
    await expectSlot(samsPage, 1, "Tab north");
  } finally {
    await sam.close();
  }
});

test("a Recipe is put in slot 7 from its page, swapping with the one there, a new one's next free slot is 6 where 1 to 5 hold a Recipe, and each tablet holds them there", async ({ page }) => {
  const lab = await createLocation(page, "Seven lab");
  const tablet = await tabletAt(page, server, "Seven lab 1", lab, "45591", tabletApi);
  for (const slot of [1, 2, 3, 4, 5]) await createRecipe(page, lab, slot, { name: `Seven ${slot}` });
  const kenya = await createRecipe(page, lab, null, { name: "Seven Kenya" });
  await expect.poll(() => slotOn(tablet, 5)?.name).toBe("Seven 5");

  // Its move offers the Location's nine slots, and the next free one, 6, by name.
  await page.goto(`/library/recipes/${kenya.id}`);
  await expect(page.getByText("In no slot at Seven lab")).toBeVisible();
  await page.getByRole("button", { name: "Put in a slot" }).click();
  const move = page.getByRole("form", { name: "Move the Recipe" });
  await move.getByLabel("Move it to").click();
  await expect(page.getByRole("option")).toHaveText(["A slot of my choosing", "The next free slot (6)"]);
  await page.keyboard.press("Escape");
  await move.getByLabel("Slot", { exact: true }).click();
  await expect(page.getByRole("option")).toHaveText(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
  await page.getByRole("option", { name: "7", exact: true }).click();
  await move.getByRole("button", { name: "Move" }).click();
  await expectSlot(page, 7, "Seven lab");
  // The tablet's record of it holds stripSlot 7.
  await expect.poll(() => slotOn(tablet, 7)?.[GLOBAL_ID_KEY]).toBe(kenya.id);

  // A new Recipe's next free slot is 6, named in the form, and it is created there.
  await page.getByRole("link", { name: "← Seven lab" }).click();
  await page.getByRole("region", { name: "Recipes" }).getByRole("button", { name: "New Recipe" }).click();
  const form = page.getByRole("form", { name: "New Recipe" });
  await form.getByLabel("Name", { exact: true }).fill("Seven Brazil");
  await expect(form.getByLabel("Recipe Slot")).toHaveText("The next free slot (6)");
  await form.getByRole("button", { name: "Create" }).click();
  await expectSlot(page, 6, "Seven lab");
  await expect.poll(() => slotOn(tablet, 6)?.name).toBe("Seven Brazil");

  // Moved to slot 7, it swaps with the Recipe there, as the form says, which takes slot 6.
  await page.getByRole("button", { name: "Move to a slot" }).click();
  await move.getByLabel("Slot", { exact: true }).click();
  await page.getByRole("option", { name: "7", exact: true }).click();
  await expect(move.getByRole("list", { name: "About this slot" })).toContainText("Slot 7 holds Seven Kenya, which moves to slot 6.");
  await move.getByRole("button", { name: "Move" }).click();
  await expectSlot(page, 7, "Seven lab");
  await expect.poll(() => [slotOn(tablet, 6)?.name, slotOn(tablet, 7)?.name]).toEqual(["Seven Kenya", "Seven Brazil"]);

  // The Recipes card lists each in its slot.
  await page.getByRole("link", { name: "← Seven lab" }).click();
  await expect(rows(page.getByRole("table", { name: "Recipe Slots" }))).toHaveText([/^1Seven 1/, /^2Seven 2/, /^3Seven 3/, /^4Seven 4/, /^5Seven 5/, /^6Seven Kenya/, /^7Seven Brazil/]);
});

test("a Recipe a tablet put in slot 8 is shown in its slot, and is taken out of its slot", async ({ page }) => {
  const lab = await createLocation(page, "Eight lab");
  const tablet = await tabletAt(page, server, "Eight lab 1", lab, "45592", tabletApi);
  await createRecipe(page, lab, 1, { name: "Eight Kenya" });
  const recipe = await createRecipe(page, lab, 2, { name: "Eight Brazil" });
  await expect.poll(() => slotOn(tablet, 2)?.[GLOBAL_ID_KEY]).toBe(recipe.id);
  // Once the tablet is due nothing, so the post races none of the plugin's writes.
  await expect.poll(async () => ((await (await page.request.get(`/api/machines/${await machineId(page, "Eight lab 1")}/sharing-status`)).json()) as { status: { waiting: number } }).status.waiting).toBe(0);
  // Another app on the tablet puts its record in slot 8, which DYE2 and Streamline place none in (#506).
  const list = (dye2List(tablet, "recipes") as Record_[]).map((record) => (record[RECIPE_SLOT_FIELD] === 2 ? { ...record, [RECIPE_SLOT_FIELD]: 8 } : record));
  expect((await tablet.callApi("POST", `/store/${DYE2_NAMESPACE}/recipes`, list)).status).toBe(200);
  await expect.poll(async () => ((await (await page.request.get(`/api/recipes/${recipe.id}`)).json()) as { recipe: { slot: number | null } }).recipe.slot).toBe(8);

  // The Recipes card lists it in slot 8, after the one in slot 1, and its page gives its slot.
  await page.goto(`/locations/${lab.id}`);
  await expect(rows(page.getByRole("table", { name: "Recipe Slots" }))).toHaveText([/^1Eight Kenya/, /^8Eight Brazil/]);
  await page.getByRole("link", { name: "Eight Brazil" }).click();
  await expectSlot(page, 8, "Eight lab");

  // Taken out of its slot, it is kept in none, and the tablet's record leaves slot 8.
  await recipeAction(page, "Take out of its slot");
  await expect(page.getByRole("alertdialog")).toContainText("Take Eight Brazil out of slot 8?");
  await page.getByRole("alertdialog").getByRole("button", { name: "Take it out" }).click();
  await expect(page.getByText("In no slot at Eight lab")).toBeVisible();
  await expect.poll(() => slotOn(tablet, 8)).toBeUndefined();
});

test("a Recipe whose Bean Batch is finished at its Location is flagged", async ({ page }) => {
  const lab = await createLocation(page, "Finished lab");
  const batch = await createBatch(page, "Finished Kenya", lab);
  const recipe = await createRecipe(page, lab, 1, { name: "Finished Kenya Espresso", beanBatchId: batch.id });
  expect((await page.request.put(`/api/bean-batches/${batch.id}/locations/${lab.id}`, { data: { atLocation: false } })).status()).toBe(200);

  await page.goto(`/locations/${lab.id}`);
  await expect(rows(page.getByRole("table", { name: "Recipe Slots" })).filter({ hasText: "Finished Kenya Espresso" })).toContainText("Batch finished here");
  await page.getByRole("link", { name: "Finished Kenya Espresso" }).click();
  await expect(page.getByRole("heading", { name: "Finished Kenya Espresso", level: 1 })).toContainText("Batch finished here");
  // The strip under its title says so, in the place of the alert it replaces (#733), and names the batch.
  const strip = page.getByRole("region", { name: "Bean Batch", exact: true });
  await expect(strip).toContainText("Its Bean Batch is finished at Finished lab");
  await expect(strip.getByRole("link", { name: `Finished Kenya, roasted ${roastDay("2026-10-01")}`, exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  void recipe;
});

test("a Recipe's name that lost, saved on two tablets offline, is shown in its History with the name it lost to", async ({ page }) => {
  const lab = await createLocation(page, "Lost lab");
  const one = await tabletAt(page, server, "Lost lab 1", lab, "45521", tabletApi);
  const two = await tabletAt(page, server, "Lost lab 2", lab, "45522", tabletApi);
  const recipe = await createRecipe(page, lab, 1, { name: "House Espresso" });
  for (const tablet of [one, two]) await expect.poll(() => slotOn(tablet, 1)?.name).toBe("House Espresso");

  // Offline, each tablet's DYE2 editor saves a name of its own: the later wins on reconnecting, the earlier is kept as a Lost Edit.
  // A save is timed when its tablet's plugin first reads it (ADR-0005), which may be before the plugin hears that its
  // connection is lost, so the later is saved once the earlier has reached the Library: it is then timed no earlier,
  // whenever it is read.
  one.loseNetwork();
  two.loseNetwork();
  await saveName(one, 1, "House Espresso (Brazil)");
  one.restoreNetwork();
  await expect.poll(async () => (await view(page, recipe.id)).name).toBe("House Espresso (Brazil)");
  await saveName(two, 1, "House Espresso (Kenya)");
  two.restoreNetwork();
  for (const tablet of [one, two]) await expect.poll(() => slotOn(tablet, 1)?.name).toBe("House Espresso (Kenya)");
  await expect.poll(async () => ((await (await page.request.get(`/api/recipes/${recipe.id}/history`)).json()) as { lostEdits: unknown[] }).lostEdits.length).toBe(1);

  await page.goto(`/library/recipes/${recipe.id}`);
  await expect(page.getByRole("heading", { name: "House Espresso (Kenya)", level: 1 })).toBeVisible();
  // A Recipe's History is closed until opened (#547).
  const lost = rows((await openCard(page, "History")).getByRole("table", { name: "History" })).filter({ hasText: "Lost Edit" });
  await expect(lost).toHaveCount(1);
  await expect(lost.getByRole("cell").nth(1)).toHaveText("Lost lab 1");
  await expect(lost.getByRole("cell").nth(2)).toContainText("NameHouse Espresso (Brazil)");
  await expect(lost.getByRole("cell").nth(2)).toContainText("Lost to House Espresso (Kenya), by Lost lab 2,");
});

test("a Recipe whose RPM a tablet's DYE2 saved as 0 shows no RPM, as a dose or RPM of 0 is none, keeps a yield of 0, and takes a grind setting of 0", async ({ page }) => {
  const lab = await createLocation(page, "Zero lab");
  const tablet = await tabletAt(page, server, "Zero lab 1", lab, "45551", tabletApi);
  const recipe = await createRecipe(page, lab, 1, { name: "Zero Espresso", dose: 18, yield: 36, grindSetting: 2.5, rpm: 900 });
  await expect.poll(() => slotOn(tablet, 1)?.name).toBe("Zero Espresso");

  // DYE2's editor saves an RPM left blank as 0, and here a yield of 0 too: stop-at-weight off.
  const list = (dye2List(tablet, "recipes") as Record_[]).map((record) =>
    record[RECIPE_SLOT_FIELD] === 1 ? { ...record, dashboardVariables: { ...(record.dashboardVariables as Record_), rpm: 0, drink: 0 } } : record,
  );
  expect((await tablet.callApi("POST", `/store/${DYE2_NAMESPACE}/recipes`, list)).status).toBe(200);
  const content = async () => ((await (await page.request.get(`/api/recipes/${recipe.id}`)).json()) as { recipe: { content: Record_ } }).recipe.content;
  await expect.poll(async () => (await content()).yield).toBe(0);
  expect(await content()).not.toHaveProperty("rpm");

  await page.goto(`/library/recipes/${recipe.id}`);
  const details = page.getByRole("region", { name: "Recipe", exact: true });
  await expect(field(details, "Dose")).toHaveText("18 g");
  // It holds no RPM, so none is shown.
  await expect(details.getByRole("term").filter({ hasText: /^RPM$/ })).toHaveCount(0);
  await expect(field(details, "Yield")).toHaveText("0 g");
  // Its form shows the RPM empty, and refuses a dose of 0.
  await page.getByRole("button", { name: "Edit the Recipe" }).click();
  const edit = page.getByRole("form", { name: "Edit Zero Espresso" });
  await expect(edit.getByLabel("RPM")).toHaveValue("");
  await edit.getByLabel("Dose (g)").fill("0");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(edit.getByRole("alert")).toHaveText("Dose (g) must be above 0: leave it empty for none");
  // The tablet's record keeps its 0: it reads as none.
  expect((slotOn(tablet, 1)!.dashboardVariables as Record_).rpm).toBe(0);

  // A grind setting of 0 is a dial position, as DYE2 v0.1.42 applies one (#617): saved, shown, and written to the tablet.
  await edit.getByLabel("Dose (g)").fill("18");
  await edit.getByLabel("Grind setting").fill("0");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(field(details, "Grind setting")).toHaveText("0");
  expect((await content()).grindSetting).toBe(0);
  await expect.poll(() => (slotOn(tablet, 1)!.dashboardVariables as Record_).grind).toBe(0);
  expect(((slotOn(tablet, 1)!.workflow as Record_).context as Record_).grinderSetting).toBe("0");
});

test("the form keeps a Tool Archived since as one to uncheck, beside a new one, and offers no batch of an Archived Bean", async ({ page }) => {
  const lab = await createLocation(page, "Form lab");
  const tool = async (name: string) => {
    const response = await page.request.post("/api/tools", { data: { locationId: lab.id, content: { name } } });
    expect(response.status()).toBe(201);
    return ((await response.json()) as { tool: { id: string } }).tool;
  };
  const old = await tool("Form Old WDT");
  await tool("Form New WDT");
  const recipe = await createRecipe(page, lab, 1, { name: "Form Espresso", toolIds: [old.id] });
  expect((await page.request.put(`/api/tools/${old.id}/archived`, { data: { archived: true } })).status()).toBe(200);
  const archivedBatch = await createBatch(page, "Form Retired", lab);
  const { batch: retired } = (await (await page.request.get(`/api/bean-batches/${archivedBatch.id}`)).json()) as { batch: { bean: { id: string } } };
  expect((await page.request.put(`/api/beans/${retired.bean.id}/archived`, { data: { archived: true } })).status()).toBe(200);

  await page.goto(`/library/recipes/${recipe.id}`);
  await page.getByRole("button", { name: "Edit the Recipe" }).click();
  const form = page.getByRole("form", { name: "Edit Form Espresso" });
  await form.getByLabel("Bean Batch").click();
  await expect(page.getByRole("option", { name: /Form Retired/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  // A new Tool joins the Archived one, which is kept; saved, the Recipe uses both.
  await form.getByLabel("Form New WDT").check();
  await form.getByRole("button", { name: "Save" }).click();
  const details = page.getByRole("region", { name: "Recipe", exact: true });
  await expect(field(details, "Tools")).toContainText("Form New WDT");
  await expect(field(details, "Tools")).toContainText("Form Old WDT");
  // Unchecked, the Archived Tool is dropped, and cannot be checked again.
  await page.getByRole("button", { name: "Edit the Recipe" }).click();
  const kept = form.getByRole("checkbox", { name: /Form Old WDT/ });
  await kept.uncheck();
  await expect(kept).toBeDisabled();
  await form.getByRole("button", { name: "Save" }).click();
  await expect(field(details, "Tools")).not.toContainText("Form Old WDT");
  await expect(field(details, "Tools")).toContainText("Form New WDT");
});

test("the form clears a Recipe's Bean saved on a tablet with no batch of it at its Location", async ({ page }) => {
  const lab = await createLocation(page, "Bean-only lab");
  const tablet = await tabletAt(page, server, "Bean-only lab 1", lab, "45531", tabletApi);
  const recipe = await createRecipe(page, lab, 1, { name: "Bean-only Espresso" });
  await expect.poll(() => slotOn(tablet, 1)?.[GLOBAL_ID_KEY]).toBe(recipe.id);
  // A Bean added on the tablet, with no batch anywhere, picked in DYE2's editor for the recipe in slot 1.
  const bean = await tablet.addBean({ roaster: "Roux", name: "Bean-only Sidamo" });
  // Picked once the Bean has joined the Library, as a recipe naming a bean the server has not taken in yet names none.
  await expect
    .poll(async () => ((await (await page.request.get("/api/beans")).json()) as { beans: { name: string | null }[] }).beans.some((listed) => listed.name === "Bean-only Sidamo"))
    .toBe(true);
  const list = (dye2List(tablet, "recipes") as Record_[]).map((record) => (record[RECIPE_SLOT_FIELD] === 1 ? { ...record, beanId: bean.id } : record));
  expect((await tablet.callApi("POST", `/store/${DYE2_NAMESPACE}/recipes`, list)).status).toBe(200);
  await expect.poll(async () => ((await (await page.request.get(`/api/recipes/${recipe.id}`)).json()) as { recipe: { uses: { bean: { name: string } | null } } }).recipe.uses.bean?.name).toBe(
    "Bean-only Sidamo",
  );

  await page.goto(`/library/recipes/${recipe.id}`);
  const details = page.getByRole("region", { name: "Recipe", exact: true });
  await expect(field(details, "Bean Batch")).toHaveText("Bean-only Sidamo, no batch");
  await page.getByRole("button", { name: "Edit the Recipe" }).click();
  const form = page.getByRole("form", { name: "Edit Bean-only Espresso" });
  await expect(form.getByLabel("Bean Batch")).toHaveValue("Bean-only Sidamo, no batch");
  await form.getByLabel("Bean Batch").click();
  await page.getByRole("option", { name: "No batch", exact: true }).click();
  await form.getByRole("button", { name: "Save" }).click();
  await expect(details.getByRole("term").filter({ hasText: /^Bean Batch$/ })).toHaveCount(0);
  await expect.poll(() => slotOn(tablet, 1)?.beanId ?? null).toBeNull();
});

test("a Recipe's page shows the steam, hot water and flush settings it holds, and on asking each it holds none of as the Machine's own, and the form sets and clears them", async ({ page }) => {
  const lab = await createLocation(page, "Settings lab");
  const recipe = await createRecipe(page, lab, 1, { name: "Settings Cappuccino", steamTemperature: 150, steamStopTemperature: 0, hotWaterVolume: 200 });

  await page.goto(`/library/recipes/${recipe.id}`);
  const details = page.getByRole("region", { name: "Recipe", exact: true });
  const shown = async (expected: Record<string, string>) => {
    for (const [term, text] of Object.entries(expected)) await expect(field(details, term), term).toHaveText(text);
  };
  // Only those it holds: nothing reads "Machine's own" until asked.
  await expect(details.getByRole("term")).toHaveText(["Steam temperature", "Milk stop", "Hot water volume", "Joined"]);
  await shown({ "Steam temperature": "150 °C", "Milk stop": "Off", "Hot water volume": "200 ml" });
  await expect(details.getByText("Machine's own")).toHaveCount(0);
  // The 20 it has not set, on asking: each setting as the Machine's own, in its place among the rest.
  await details.getByRole("button", { name: "Show the 20 fields not set" }).click();
  await expect(details.getByRole("term")).toHaveCount(24);
  await shown({ "Steam temperature": "150 °C", "Steam time": "Machine's own", "Steam flow": "Machine's own", "Milk stop": "Off" });
  await shown({ "Hot water temperature": "Machine's own", "Hot water time": "Machine's own", "Hot water volume": "200 ml", "Hot water flow": "Machine's own" });
  await shown({ "Flush temperature": "Machine's own", "Flush time": "Machine's own", "Flush flow": "Machine's own", Dose: "-" });
  // DYE2's hot water mode is only what its stepper shows: not shown or edited here.
  await expect(page.getByRole("region", { name: "Recipe", exact: true }).locator("dt", { hasText: /^Hot water by$/ })).toHaveCount(0);

  await page.getByRole("button", { name: "Edit the Recipe" }).click();
  const form = page.getByRole("form", { name: "Edit Settings Cappuccino" });
  await expect(form.getByLabel("Hot water by")).toHaveCount(0);
  await expect(form.getByLabel("Steam temperature (°C)")).toHaveValue("150");
  await expect(form.getByLabel("Flush time (s)")).toHaveAttribute("placeholder", "Machine's own");
  // A steam temperature of 0 is "Off", which the Recipe holds (#616); one outside DYE2's range is refused by the server, saying
  // why, and nothing is saved.
  await form.getByLabel("Steam temperature (°C)").fill("0");
  // A steam time of 0 is the other half of steam off, which the steam temperature holds, so no Recipe's (#394).
  await form.getByLabel("Steam time (s)").fill("0");
  await form.getByLabel("Hot water time (s)").fill("30");
  await form.getByLabel("Flush time (s)").fill("10");
  await form.getByLabel("Flush flow (ml/s)").fill("4.5");
  await form.getByRole("button", { name: "Save" }).click();
  // Shown above the form, scrolled into view.
  await expect(form.getByText("steamDuration must be a whole number from 1 to 255")).toBeInViewport();
  await form.getByLabel("Steam time (s)").fill("45");
  await form.getByLabel("Hot water time (s)").fill("3");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form.getByText("hotWaterDuration must be a whole number from 5 to 120")).toBeInViewport();
  await form.getByLabel("Hot water time (s)").fill("30");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form).toBeHidden();

  // Still showing those not set, as before the edit, its steam temperature "Off".
  await shown({ "Steam temperature": "Off", "Steam time": "45 s", "Milk stop": "Off" });
  await shown({ "Hot water time": "30 s", "Hot water volume": "200 ml" });
  await shown({ "Flush temperature": "Machine's own", "Flush time": "10 s", "Flush flow": "4.5 ml/s" });
  const held = async () => ((await (await page.request.get(`/api/recipes/${recipe.id}`)).json()) as { recipe: { content: Record_ } }).recipe.content;
  expect(await held()).toMatchObject({ steamTemperature: 0, steamDuration: 45, steamStopTemperature: 0, hotWaterDuration: 30, flushDuration: 10, flushFlow: 4.5, hotWaterMode: "vol" });

  // The form opens on "Off" as 0, and an empty input clears it, each Machine keeping its own steam again.
  await page.getByRole("button", { name: "Edit the Recipe" }).click();
  await expect(form.getByLabel("Steam temperature (°C)")).toHaveValue("0");
  await form.getByLabel("Steam temperature (°C)").fill("");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form).toBeHidden();
  await shown({ "Steam temperature": "Machine's own", "Steam time": "45 s" });
  await details.getByRole("button", { name: "Hide the fields not set" }).click();
  await expect(details.getByRole("term")).toHaveText(["Steam time", "Milk stop", "Hot water time", "Hot water volume", "Flush time", "Flush flow", "Joined"]);
  expect(await held()).not.toHaveProperty("steamTemperature");
});

test("an Admin copies a lab Recipe to Uptown's slot 1 with an Uptown Grinder: the Recipe there leaves its slot, and the copy's history names the original", async ({
  page,
}) => {
  const lab = await createLocation(page, "Copy lab");
  const uptown = await createLocation(page, "Copy Uptown");
  const labTablet = await tabletAt(page, server, "Copy lab 1", lab, "45541", tabletApi);
  // The lab's batch, Grinder, Profile and Basket; Uptown has two Grinders, one of the lab's model.
  const batch = await createBatch(page, "Copy Guji", lab);
  const labGrinder = await createGrinder(page, lab, "Copy EK43");
  await createGrinder(page, uptown, "Copy EK43");
  await createGrinder(page, uptown, "Copy Mazzer");
  const profile = await labTablet.addProfile(derivedProfile("Copy Bloom", 7.75));
  const profileId = String(profile.id);
  await expect.poll(async () => (await page.request.get(`/api/profiles/${encodeURIComponent(profileId)}`)).status()).toBe(200);
  const basketResponse = await page.request.post("/api/baskets", { data: { locationId: lab.id, content: { name: "Copy 20g" } } });
  expect(basketResponse.status()).toBe(201);
  const basket = ((await basketResponse.json()) as { basket: { id: string } }).basket;
  const original = await createRecipe(page, lab, 1, {
    name: "Copy Lab Guji",
    beanBatchId: batch.id,
    profileId,
    dose: 18,
    yield: 40,
    grinderId: labGrinder.id,
    grindSetting: 2.5,
    basketId: basket.id,
    hotWaterTemperature: 85,
  });
  await createRecipe(page, uptown, 1, { name: "Copy Uptown House" });
  const originalBefore = await (await page.request.get(`/api/recipes/${original.id}`)).json();

  await page.goto(`/library/recipes/${original.id}`);
  await recipeAction(page, "Copy to a Location");
  const form = page.getByRole("form", { name: "Copy the Recipe" });
  await form.getByLabel("Copy to").click();
  await page.getByRole("option", { name: "Copy Uptown" }).click();
  // The Grinder of the Recipe's model at Uptown is offered first; the Mazzer is chosen instead.
  await expect(form.getByLabel("Grinder")).toHaveText("Copy EK43");
  await expect(form).toContainText("Its grind setting, 2.5, is kept as a starting point.");
  await form.getByLabel("Grinder").click();
  await page.getByRole("option", { name: "Copy Mazzer" }).click();
  await form.getByLabel("Recipe Slot").click();
  await page.getByRole("option", { name: "A slot of my choosing" }).click();
  await form.getByLabel("Slot", { exact: true }).click();
  await page.getByRole("option", { name: "1", exact: true }).click();
  await expect(form.getByRole("list", { name: "About this slot" })).toContainText("Slot 1 holds Copy Uptown House, which is taken out of its slot and kept at Copy Uptown.");
  await expect(form.getByLabel("Bean Batch")).toHaveValue(`Copy Guji, roasted ${roastDay("2026-10-01")} (this Recipe's)`);
  // The form says what copying adds and shows at Uptown before saving.
  const also = form.getByRole("status", { name: "Copying also" });
  await expect(also).toContainText(`adds the Bean Batch Copy Guji, roasted ${roastDay("2026-10-01")} at Copy Uptown`);
  await expect(also).toContainText("shows the Profile Copy Bloom at Copy Uptown");
  await expect(also).toContainText("shows the Basket Copy 20g at Copy Uptown");
  await form.getByRole("button", { name: "Copy" }).click();

  // The copy's page: in slot 1 at Uptown, with the Mazzer, its history naming the original.
  await expectSlot(page, 1, "Copy Uptown");
  const copyId = page.url().split("/").pop()!;
  expect(copyId).not.toBe(original.id);
  const details = page.getByRole("region", { name: "Recipe", exact: true });
  await expect(field(details, "Grinder")).toHaveText("Copy Mazzer");
  await expect(field(details, "Grind setting")).toHaveText("2.5");
  await expect(field(details, "Bean Batch")).toHaveText(`Copy Guji, roasted ${roastDay("2026-10-01")}`);
  const history = rows((await openCard(page, "History")).getByRole("table", { name: "History" }));
  await expect(history.last()).toContainText("Copied from Copy Lab Guji at Copy lab");
  await expect(history.last().getByRole("link", { name: "Copy Lab Guji" })).toHaveAttribute("href", `/library/recipes/${original.id}`);

  // The Recipe that was in slot 1 is kept at Uptown in no slot; the original is unchanged, still in the lab's slot 1.
  await page.getByRole("link", { name: "← Copy Uptown" }).click();
  await expect(rows(page.getByRole("table", { name: "Recipes in no slot" }))).toHaveText([/Copy Uptown House/]);
  await expect(rows(page.getByRole("table", { name: "Recipe Slots" }))).toHaveText([/^1Copy Lab Guji/]);
  expect(await (await page.request.get(`/api/recipes/${original.id}`)).json()).toEqual(originalBefore);
});

test("Staff copy a Recipe only to the Locations they work at", async ({ page, browser }) => {
  const home = await createLocation(page, "Copy Staff home");
  const elsewhere = await createLocation(page, "Copy Staff elsewhere");
  const recipe = await createRecipe(page, elsewhere, 1, { name: "Copy Elsewhere Espresso" });
  const sam = await staffAt(page, browser, "sam.copies@example.com", home);
  try {
    const samsPage = await sam.newPage();
    await samsPage.goto(`/library/recipes/${recipe.id}`);
    await expect(samsPage.getByText("Only Admins, and Staff working at Copy Staff elsewhere, change its Recipes.")).toBeVisible();
    // Sam may copy it, but only to the Location Sam works at.
    await recipeAction(samsPage, "Copy to a Location");
    const form = samsPage.getByRole("form", { name: "Copy the Recipe" });
    await form.getByLabel("Copy to").click();
    await expect(samsPage.getByRole("option")).toHaveText(["Copy Staff home"]);
  } finally {
    await sam.close();
  }
});

/** A batch, roasted on 2026-10-01, of a Bean of that name, at the Location. */
async function createBatch(page: Page, name: string, at: { id: string }): Promise<{ id: string }> {
  const bean = await page.request.post("/api/beans", { data: { content: { roaster: "Roux", name } } });
  expect(bean.status()).toBe(201);
  const { id: beanId } = ((await bean.json()) as { bean: { id: string } }).bean;
  const batch = await page.request.post("/api/bean-batches", { data: { beanId, content: { roastDate: "2026-10-01" }, locations: [{ locationId: at.id }] } });
  expect(batch.status()).toBe(201);
  return ((await batch.json()) as { batch: { id: string } }).batch;
}

async function createGrinder(page: Page, at: { id: string }, model: string): Promise<{ id: string }> {
  const response = await page.request.post("/api/grinders", { data: { locationId: at.id, content: { model } } });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { grinder: { id: string } }).grinder;
}

async function createRecipe(page: Page, at: { id: string }, slot: number | null, content: Record_): Promise<{ id: string }> {
  const response = await page.request.post("/api/recipes", { data: { locationId: at.id, slot, content } });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { recipe: { id: string } }).recipe;
}


/** A browser signed in as Staff at the Location, invited by the Admin. */
async function staffAt(page: Page, browser: import("@playwright/test").Browser, email: string, location: { id: string }) {
  const response = await page.request.post("/api/invites", { data: { email, role: "staff", locationIds: [location.id] } });
  expect(response.status()).toBe(201);
  const { link } = (await response.json()) as { link: string };
  const context = await browser.newContext({ baseURL: server.url() });
  const accepted = await context.request.post(`/api/invite-links/${new URL(link).pathname.split("/").at(-1)}/accept`, {
    data: { name: "Sam Staff", email, password: "staff password 1" },
  });
  expect(accepted.status()).toBe(201);
  return context;
}

/** The id of the Machine with that name. */
async function machineId(page: Page, name: string): Promise<string> {
  const { machines } = (await (await page.request.get("/api/machines")).json()) as { machines: { id: string; name: string }[] };
  return machines.find((machine) => machine.name === name)!.id;
}

/** The tablet's recipe in a slot, by its `stripSlot`, if it holds one there. */
function slotOn(tablet: SimulatedTablet, slot: number): Record_ | undefined {
  const list = dye2List(tablet, "recipes");
  return Array.isArray(list) ? (list as Record_[]).find((record) => record[RECIPE_SLOT_FIELD] === slot) : undefined;
}

/** Saves the recipe's name in a slot on the tablet as DYE2's editor does: reads the list, changes the record, posts the list back. */
async function saveName(tablet: SimulatedTablet, slot: number, name: string): Promise<void> {
  const list = (dye2List(tablet, "recipes") as Record_[]).map((record) => (record[RECIPE_SLOT_FIELD] === slot ? { ...record, name } : record));
  expect((await tablet.callApi("POST", `/store/${DYE2_NAMESPACE}/recipes`, list)).status).toBe(200);
}

async function view(page: Page, id: string): Promise<{ name: string | null }> {
  return ((await (await page.request.get(`/api/recipes/${id}`)).json()) as { recipe: { name: string | null } }).recipe;
}
