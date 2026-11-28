import { expect, type Locator, type Page, test } from "@playwright/test";
import { NO_DYE2_LISTS, derivedProfile } from "../server/test/support/simulated-tablet.js";
import { useFreshServer } from "./support/fresh-server.js";
import { batchLocations } from "./support/locators.js";
import { tabletAt } from "./support/tablets.js";
import { signInAsAdmin } from "./support/seed.js";
import { expectTip } from "./support/tooltips.js";
import { roastDay, roastDayWithYear } from "./support/days.js";

// The Library's Beans, Bean Batches, Grinders and Profiles in the
// management interface. Simulated tablets running the built plugin, at two
// Locations, add beans, batches, grinders and profiles in Decaid as baristas
// do; each joins the Library at its tablet's Location, or, a Bean, becomes
// the Bean with the same roaster and name, and is offered there, or, a
// Profile, is the Profile with the same steps, and is shown there. A Grinder
// belongs to the Location where it was created.
const server = useFreshServer({ env: { SYNC_HEARTBEAT_SECONDS: "1" } });

/**
 * What each Machine's tablet holds over derivedDe1Pro()'s: no beans or batches, and DYE2's lists empty. The test
 * tablet's recipe and basket, shared too, would add writes to every join here.
 */
const tabletApi = { "/beans": [], "/bean-batches": [], ...NO_DYE2_LISTS };

test.beforeEach(({ page }) => signInAsAdmin(page));

test("the Beans list shows each Bean and the Locations offering it, and a Bean's page shows what it is", async ({ page }) => {
  const lab = await createLocation(page, "Roastery lab");
  const uptown = await createLocation(page, "Uptown");
  const labTablet = await tabletAt(page, server, "Lab group", lab, "15001", tabletApi);
  const uptownTablet = await tabletAt(page, server, "Uptown group", uptown, "15002", tabletApi);

  await labTablet.addBean({ roaster: "Roux Bakehouse", name: "Guji Hambela", country: "Ethiopia", region: "Guji", variety: ["74110", "74112"], processing: "washed" });
  await uptownTablet.addBean({ roaster: "Sandbox Coffee Roasters", name: "Washed Heirloom", decaf: true, decafProcess: "Swiss Water" });
  await expect.poll(async () => offeredAt(page, "Guji Hambela")).toEqual(["Roastery lab"]);
  // Uptown then enters the lab's coffee too: the same Bean, now offered at both.
  await uptownTablet.addBean({ roaster: " roux bakehouse", name: "GUJI HAMBELA " });
  await expect.poll(async () => offeredAt(page, "Guji Hambela")).toEqual(["Roastery lab", "Uptown"]);
  await expect.poll(async () => offeredAt(page, "Washed Heirloom")).toEqual(["Uptown"]);

  await page.goto("/");
  // The Library opens on its Recipes (#547), the first of its lists.
  await page.getByRole("link", { name: "Library", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Recipes", level: 1 })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Library" }).getByRole("link")).toHaveText(["Recipes", "Beans", "Bean Batches", "Grinders", "Profiles", "Baskets", "Tools"]);
  await page.getByRole("navigation", { name: "Library" }).getByRole("link", { name: "Beans", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Beans", level: 1 })).toBeVisible();
  // What explains a page or a card is in a tooltip beside its title.
  await expectTip(page.getByRole("main"), "Beans", /^The coffees in the Library\. A Bean entered on a tablet joins the Library/);
  await expect(rows(page.getByRole("table", { name: "Beans" }))).toHaveText([
    ["Guji Hambela", "Roux Bakehouse", "Roastery lab, Uptown", "Roastery lab", "", "-", "-"].join(""),
    ["Washed Heirloom", "Sandbox Coffee Roasters", "Uptown", "Uptown", "", "-", "-"].join(""),
  ]);

  await page.getByRole("link", { name: "Guji Hambela" }).click();
  await expect(page.getByRole("heading", { name: "Guji Hambela", level: 1 })).toBeVisible();
  await expectTip(page.getByRole("main"), "In the Library", /^Offered where one of its batches is/);
  await expectTip(page.getByRole("main"), "Coffee", "As it was created, with the edits made since, on tablets or here.");
  const library = page.getByLabel("In the Library", { exact: true });
  await expect(field(library, "Offered at")).toHaveText("Roastery lab, Uptown");
  await expect(field(library, "Created at")).toHaveText("Roastery lab");
  const coffee = page.getByLabel("Coffee", { exact: true });
  await expect(field(coffee, "Roaster")).toHaveText("Roux Bakehouse");
  await expect(field(coffee, "Country")).toHaveText("Ethiopia");
  await expect(field(coffee, "Variety")).toHaveText("74110, 74112");
  await expect(field(coffee, "Decaf")).toHaveText("No");
  await expect(field(coffee, "Altitude")).toHaveText("-");

  await page.getByRole("link", { name: "← Beans" }).click();
  await page.getByRole("link", { name: "Washed Heirloom" }).click();
  await expect(field(page.getByLabel("Coffee", { exact: true }), "Decaf")).toHaveText("Yes, Swiss Water");
});

test("the Bean Batches list shows each batch's Locations and its remaining weight at each, and a batch's page shows them with its roast", async ({ page }) => {
  const lab = await createLocation(page, "Batch lab");
  const cafe = await createLocation(page, "Batch cafe");
  const labTablet = await tabletAt(page, server, "Batch lab group", lab, "15011", tabletApi);
  const travellerTablet = await tabletAt(page, server, "Batch lab group 2", lab, "15012", tabletApi);
  const cafeTablet = await tabletAt(page, server, "Batch cafe group", cafe, "15013", tabletApi);

  const guji = await labTablet.addBean({ roaster: "Roux Bakehouse", name: "Batch Guji", country: "Ethiopia" });
  const labBatch = await labTablet.addBatch(guji.id, { roastDate: "2026-10-01", roastLevel: "light", weight: 250, price: 18.5, currency: "USD", notes: "Lab roast" });
  const heirloom = await cafeTablet.addBean({ roaster: "Sandbox Coffee Roasters", name: "Batch Heirloom" });
  await cafeTablet.addBatch(heirloom.id, {});
  await expect.poll(async () => batchAt(page, "Batch Guji")).toEqual([["Batch lab", 250]]);
  await labTablet.editBatch(labBatch.id, { weightRemaining: 180.5 });
  await expect.poll(async () => batchAt(page, "Batch Guji")).toEqual([["Batch lab", 180.5]]);

  // The lab's second group moves to the cafe, its tablet still holding the lab's batch, archived there, which a
  // barista un-archives: the batch is at the cafe too, where no weight was entered yet. It moves once its tablet
  // holds the batch, which the server writes there after the Library takes it in: moved before, it never would.
  const lightBatch = () => travellerTablet.batches().find((record) => record.roastLevel === "light");
  await expect.poll(lightBatch).toMatchObject({ archived: false });
  const traveller = await machineNamed(page, "Batch lab group 2");
  expect((await page.request.post(`/api/machines/${traveller.id}/location-history`, { data: { locationId: cafe.id } })).status()).toBe(201);
  await expect.poll(() => lightBatch()?.archived).toBe(true);
  await travellerTablet.editBatch(lightBatch()!.id, { archived: false });
  await expect.poll(async () => batchAt(page, "Batch Guji")).toEqual([["Batch cafe", null], ["Batch lab", 180.5]]);
  await expect.poll(async () => batchAt(page, "Batch Heirloom")).toEqual([["Batch cafe", null]]);

  await page.goto("/");
  await page.getByRole("link", { name: "Library", exact: true }).click();
  await page.getByRole("navigation", { name: "Library" }).getByRole("link", { name: "Bean Batches" }).click();
  await expect(page.getByRole("heading", { name: "Bean Batches", level: 1 })).toBeVisible();
  await expectTip(page.getByRole("main"), "Bean Batches", /^The Bean Batches in the Library\./);
  await expect(rows(page.getByRole("table", { name: "Bean Batches" }))).toHaveText([
    // A line for each Location: "not tracked" beside one with no weight where another has one, and the name alone where none has (#726).
    [`Batch GujiRoasted ${roastDay("2026-10-01")}`, "-", "Roux Bakehouse", "Batch cafe not trackedBatch lab 180.5 g", "180.5 g", ""].join(""),
    ["Batch HeirloomNo roast date", "-", "Sandbox Coffee Roasters", "Batch cafe", "Not tracked", ""].join(""),
  ]);

  await page.getByRole("table", { name: "Bean Batches" }).getByRole("link", { name: `Batch Guji, roasted ${roastDay("2026-10-01")}`, exact: true }).click();
  await expect(page.getByRole("heading", { name: `Batch Guji, roasted ${roastDay("2026-10-01")}`, level: 1 })).toBeVisible();
  // The page explains neither weights nor Batch Codes in a paragraph (#706): the Library's guide page does.
  await expectTip(page.getByRole("main"), "Roast", "As it was created, with the edits made since, on tablets or here.");
  const whereItIs = page.getByRole("region", { name: "Where it is" });
  await expect(whereItIs.getByRole("paragraph").filter({ hasText: /Batch Code|added there until/ })).toHaveCount(0);
  await expect(field(whereItIs, "Remaining in all")).toHaveText("180.5 g");
  await expect(whereItIs).toContainText("At 2 Locations, 1 with a weight, of 250 g roasted.");
  // Each Location's weight, its buttons, and one line: the weight entered, when and on which Machine, and the Shots since.
  await expect(batchLocations(page).getByRole("listitem")).toHaveText([
    "Batch cafeNot trackedMove to…Enter weightFinish here",
    /^Batch lab180\.5 gMove to…Enter weightFinish here180\.5 g entered .+ on Batch lab group\. No Shots since\.$/,
  ]);
  // The Roast card has its Batch Code and roast date always, and each other field only where it has a value (#726).
  const roast = page.getByLabel("Roast", { exact: true });
  await expect(roast.getByRole("term")).toHaveText(["Batch Code", "Roast date", "Roast level", "Price", "Roasted weight", "Notes"]);
  await expect(field(roast, "Batch Code")).toHaveText("-");
  // A day with its year, as the date is itself the value shown (#732).
  await expect(field(roast, "Roast date")).toHaveText(roastDayWithYear("2026-10-01"));
  await expect(field(roast, "Roast level")).toHaveText("light");
  await expect(field(roast, "Roasted weight")).toHaveText("250 g");
  await expect(field(roast, "Price")).toHaveText("18.5 USD");
  await expect(field(roast, "Notes")).toHaveText("Lab roast");
  await expect(field(page.getByLabel("In the Library", { exact: true }), "Created at")).toHaveText("Batch lab");

  // Its Bean's page lists its batches, each by the day it was roasted, the Bean being said by the page (#732; e2e/batch-names.spec.ts).
  await page.getByRole("link", { name: "Batch Guji", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Batch Guji", level: 1 })).toBeVisible();
  await expectTip(page.getByRole("main"), "Batches", /^Its roasts at a Location now, the latest first, each with its Batch Code, the Locations it is at and its remaining weight at each\./);
  await expect(field(page.getByLabel("In the Library", { exact: true }), "Offered at")).toHaveText("Batch cafe, Batch lab");
  await expect(rows(page.getByRole("table", { name: "Batches" }))).toHaveText([[roastDay("2026-10-01"), "-", "Batch cafe not trackedBatch lab 180.5 g", "180.5 g"].join("")]);
});

test("the Profiles list shows each Profile and the Locations showing it, and a Profile's page shows what it is", async ({ page }) => {
  const lab = await createLocation(page, "Profile lab");
  const cafe = await createLocation(page, "Profile cafe");
  const labTablet = await tabletAt(page, server, "Profile lab group", lab, "15021", tabletApi);
  const cafeTablet = await tabletAt(page, server, "Profile cafe group", cafe, "15022", tabletApi);

  // A lab Profile, saved again from it with new steps, which Streamline hides; and one created at both Locations.
  const bloom = await labTablet.addProfile(derivedProfile("Lab Bloom", 8.5));
  await expect.poll(async () => shownAt(page, String(bloom.id))).toEqual(["Profile lab"]);
  // Both of the Save's calls in one report, so the new one is the Profile's next version (ADR-0038).
  labTablet.loseNetwork();
  const turbo = await labTablet.addProfile(derivedProfile("Lab Bloom Turbo", 9.5), { parentId: bloom.id });
  labTablet.restoreNetwork();
  await expect.poll(async () => shownAt(page, String(turbo.id))).toEqual(["Profile lab"]);
  const house = await labTablet.addProfile(derivedProfile("House Espresso", 7.5));
  await expect.poll(async () => shownAt(page, String(house.id))).toEqual(["Profile lab"]);
  await cafeTablet.addProfile(derivedProfile("Cafe House Espresso", 7.5));
  await expect.poll(async () => shownAt(page, String(house.id))).toEqual(["Profile cafe", "Profile lab"]);
  // The cafe hides one of Decaid's bundled Profiles, which the lab still shows.
  await cafeTablet.setProfileVisibility("profile:729d284747718d27c93a", "hidden");
  await expect.poll(async () => (await shownAt(page, "profile:729d284747718d27c93a"))?.filter((name) => name.startsWith("Profile "))).toEqual(["Profile lab"]);

  await page.goto("/library/beans");
  await page.getByRole("navigation", { name: "Library" }).getByRole("link", { name: "Profiles" }).click();
  await expect(page.getByRole("heading", { name: "Profiles", level: 1 })).toBeVisible();
  await expectTip(page.getByRole("main"), "Profiles", /^The programs the machines follow, each shown or hidden at each Location\./);
  const table = page.getByRole("table", { name: "Profiles" });
  const row = (title: string) => rows(table).filter({ has: page.getByRole("link", { name: title, exact: true }) });
  // One row for each Profile: the Bloom's is its current version, the Turbo, and its first version has no row of its own.
  await expect(row("Lab Bloom")).toHaveCount(0);
  await expect(row("Lab Bloom Turbo")).toHaveText(["Lab Bloom Turbo", "Decent Sync fixtures", "Profile lab", "Profile lab", "", "2"].join(""));
  await expect(row("House Espresso")).toHaveText(["House Espresso", "Decent Sync fixtures", "Profile cafe, Profile lab", "Profile lab", "", "1"].join(""));
  await expect(row("Londonium").getByRole("cell").nth(2)).toContainText("Profile lab");
  await expect(row("Londonium").getByRole("cell").nth(2)).not.toContainText("Profile cafe");
  await expect(row("Londonium").getByRole("cell").nth(4)).toHaveText("Bundled with Decaid");

  await row("Lab Bloom Turbo").getByRole("link").click();
  await expect(page.getByRole("heading", { name: /^Lab Bloom Turbo/, level: 1 })).toBeVisible();
  await expectTip(page.getByRole("main"), "Steps", /^What the Machine follows, which decides the Profile's id: new steps make a new Profile\./);
  await expectTip(page.getByRole("main"), "Locations", /^Where it is shown\. Showing it at a Location writes it to that Location's tablets/);
  await expect(page.getByText(String(turbo.id), { exact: true })).toBeVisible();
  await expect(page.getByRole("switch", { name: "Shown at Profile lab" })).toBeChecked();
  await expect(page.getByRole("switch", { name: "Shown at Profile cafe" })).not.toBeChecked();
  await expect(page.getByRole("switch", { name: "Shown at Profile cafe" })).not.toBeChecked();
  const library = page.getByLabel("In the Library", { exact: true });
  await expect(field(library, "Created at")).toHaveText("Profile lab");
  await expect(field(library, "Target volume")).toHaveText("-");
  await expect(field(page.getByLabel("Title, author and notes", { exact: true }), "Author")).toHaveText("Decent Sync fixtures");
  // The Profile it was saved from is its first version, this one its second (#578).
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Version 2");
  await expect(page.getByLabel("The Profile")).toContainText("Stops at36 g, unless a Recipe sets a yield");
  await expect(rows(page.getByRole("table", { name: "Steps" }))).toHaveText([
    /^1BloomPumps 4 ml\/s at onceOver 3 bar, 100 ml pumped, or after 10 s/,
    /^2PourRamps to 9\.5 bar over the step, flow limited to 3\.5 ml\/s100 ml pumped, or after 30 s/,
  ]);

  // The version it was saved over, opened from its versions, is shown nowhere: where the Profile is shown is on its current version's page.
  await page.getByRole("region", { name: "Versions" }).getByRole("link", { name: "Version 1", exact: true }).click();
  await expect(page.getByRole("heading", { name: /^Lab Bloom/, level: 1 })).toContainText("Version 1");
  await expect(page.getByRole("region", { name: "An earlier version", exact: true })).toBeVisible();
  await expect(page.getByRole("switch", { name: "Shown at Profile lab" })).toHaveCount(0);
});

test("the Grinders list shows each Grinder's Location, and a Grinder's page shows what it is", async ({ page }) => {
  const lab = await createLocation(page, "Grinder lab");
  const cafe = await createLocation(page, "Grinder cafe");
  const labTablet = await tabletAt(page, server, "Grinder lab group", lab, "15031", tabletApi);
  const cafeTablet = await tabletAt(page, server, "Grinder cafe group", cafe, "15032", tabletApi);

  // One model at both Locations is two Grinders; one archived on the lab's tablet is Archived.
  // The lab's with the feed rate note DYE2 v0.1.34's grinders page keeps in its extras, and the range and default of its setting v0.1.37's does.
  const ek43 = await labTablet.addGrinder({
    model: "E2E EK43",
    burrs: "98mm Turkish",
    burrSize: 98,
    burrType: "flat",
    notes: "Filter station",
    extras: { feedRate: "manual FF/MF/SF", settingMin: 0, settingMax: 16, settingDefault: 9 },
  });
  await cafeTablet.addGrinder({ model: "E2E EK43", burrs: "98mm Turkish" });
  const preset = await labTablet.addGrinder({ model: "E2E Encore", burrType: "conical", settingType: "preset", settingValues: ["1", "5", "10"], settingSmallStep: 1 });
  await expect.poll(async () => grindersAt(page, "E2E EK43")).toEqual([["Grinder cafe", false], ["Grinder lab", false]]);
  await expect.poll(async () => grindersAt(page, "E2E Encore")).toEqual([["Grinder lab", false]]);
  await labTablet.editGrinder(preset.id, { archived: true });
  await expect.poll(async () => grindersAt(page, "E2E Encore")).toEqual([["Grinder lab", true]]);

  await page.goto("/library/beans");
  await page.getByRole("navigation", { name: "Library" }).getByRole("link", { name: "Grinders" }).click();
  await expect(page.getByRole("heading", { name: "Grinders", level: 1 })).toBeVisible();
  await expectTip(page.getByRole("main"), "Grinders", /^The grinders at each Location\./);
  const table = page.getByRole("table", { name: "Grinders" });
  const row = (model: string) => rows(table).filter({ has: page.getByRole("link", { name: model, exact: true }) });
  await expect(row("E2E EK43")).toHaveText([
    ["E2E EK43", "98mm Turkish", "Grinder cafe"].join(""),
    ["E2E EK43", "98mm Turkish", "Grinder lab"].join(""),
  ]);
  // The Archived one is in the Archived view alone (#738), by its Location, with Restore.
  await expect(table.getByRole("columnheader")).toHaveText(["Model", "Burrs", "Location"]);
  await expect(row("E2E Encore")).toHaveCount(0);
  await page.getByRole("radiogroup", { name: "Which Grinders" }).getByRole("radio", { name: /^Archived/ }).click();
  await expect(rows(page.getByRole("table", { name: "Archived Grinders" }))).toHaveText([/^E2E EncoreGrinder lab\w{3} \d+ on Grinder lab group's tabletRestore$/]);
  await page.goBack();

  await row("E2E EK43").nth(1).getByRole("link").click();
  await expect(page.getByRole("heading", { name: "E2E EK43", level: 1 })).toBeVisible();
  await expectTip(page.getByRole("main"), "In the Library", "A Grinder belongs to the Location where it was created, and only that Location's tablets hold it.");
  await expectTip(page.getByRole("main"), "Grinder", /^As it was created, with the edits made since, on its Location's tablets or here\.A tablet's steppers stop at the lowest and highest setting and RPM\./);
  const library = page.getByLabel("In the Library", { exact: true });
  await expect(field(library, "Location")).toHaveText("Grinder lab");
  await expect(field(library, "Offered")).toHaveText("Yes");
  const grinder = page.getByLabel("Grinder", { exact: true });
  await expect(field(grinder, "Burr size")).toHaveText("98 mm");
  await expect(field(grinder, "Burr type")).toHaveText("flat");
  await expect(field(grinder, "Notes")).toHaveText("Filter station");
  await expect(field(grinder, "Setting")).toHaveText("Numbered dial");
  await expect(field(grinder, "Feed rate")).toHaveText("manual FF/MF/SF");
  // Its range and default, a lowest setting of 0 shown as 0, and none for its RPM.
  await expect(field(grinder, "Lowest setting")).toHaveText("0");
  await expect(field(grinder, "Highest setting")).toHaveText("16");
  await expect(field(grinder, "Default setting")).toHaveText("9");
  await expect(field(grinder, "Lowest RPM")).toHaveText("-");

  // Edited here: a lowest above a highest is refused, and the form stays open as typed.
  await page.getByRole("button", { name: "Edit the Grinder" }).click();
  const form = page.getByRole("form", { name: "Edit the Grinder" });
  await expect(form.getByLabel("Lowest setting")).toHaveValue("0");
  await form.getByLabel("Lowest RPM").fill("1400");
  await form.getByLabel("Highest RPM").fill("300");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form.getByRole("alert")).toHaveText("The lowest RPM cannot be above the highest");
  await form.getByLabel("Lowest RPM").fill("300");
  await form.getByLabel("Highest RPM").fill("1400");
  await form.getByLabel("Default RPM").fill("900");
  await form.getByLabel("Highest setting").fill("");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(field(grinder, "Lowest RPM")).toHaveText("300");
  await expect(field(grinder, "Highest RPM")).toHaveText("1400");
  await expect(field(grinder, "Default RPM")).toHaveText("900");
  await expect(field(grinder, "Lowest setting")).toHaveText("0");
  await expect(field(grinder, "Highest setting")).toHaveText("-");
  // The lab's tablet holds them in its record's extras.
  await expect
    .poll(() => labTablet.grinders().find((record) => record.id === ek43.id)?.extras)
    .toMatchObject({ feedRate: "manual FF/MF/SF", settingMin: 0, settingMax: null, settingDefault: 9, rpmMin: 300, rpmMax: 1400, rpmDefault: 900 });
  // Given named positions, it holds no range or default for its setting.
  await page.getByRole("button", { name: "Edit the Grinder" }).click();
  await form.getByLabel("Setting type").click();
  await page.getByRole("option", { name: "Preset values" }).click();
  await form.getByLabel("Preset values (comma separated)").fill("Fine, Coarse");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(field(grinder, "Setting")).toHaveText("Named positions: Fine, Coarse");
  await expect(field(grinder, "Lowest setting")).toHaveText("-");
  await expect(field(grinder, "Default setting")).toHaveText("-");
  await expect(field(grinder, "Default RPM")).toHaveText("900");

  // The Archived one is opened from the Archived view.
  await page.getByRole("link", { name: "← Grinders" }).click();
  await page.getByRole("radiogroup", { name: "Which Grinders" }).getByRole("radio", { name: /^Archived/ }).click();
  await page.getByRole("table", { name: "Archived Grinders" }).getByRole("link", { name: "E2E Encore", exact: true }).click();
  await expect(page.getByRole("heading", { name: "E2E Encore", level: 1 })).toBeVisible();
  // Archived on the lab's tablet, which its banner names by its Machine (#740).
  await expect(page.getByRole("region", { name: "Archived", exact: true })).toContainText(/^Archived on \w{3} \d+ on Grinder lab group's tablet/);
  await expect(field(page.getByLabel("In the Library", { exact: true }), "Offered")).toHaveText("Nowhere");
  await expect(field(page.getByLabel("Grinder", { exact: true }), "Setting")).toHaveText("Named positions: 1, 5, 10");
  await expect(field(page.getByLabel("Grinder", { exact: true }), "Small step")).toHaveText("1");
});

async function createLocation(page: Page, name: string): Promise<{ id: string; name: string }> {
  const response = await page.request.post("/api/locations", { data: { name, timeZone: "America/Chicago" } });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { location: { id: string; name: string } }).location;
}


/** A Machine of that name, through the REST API. */
async function machineNamed(page: Page, name: string): Promise<{ id: string }> {
  const { machines } = (await (await page.request.get("/api/machines")).json()) as { machines: { id: string; name: string }[] };
  return machines.find((machine) => machine.name === name)!;
}

/** Where the Library's batch of the Bean of that name is, by Location name, with its remaining weight there, through the REST API. */
async function batchAt(page: Page, bean: string): Promise<[string, number | null][] | undefined> {
  const { batches } = (await (await page.request.get("/api/bean-batches")).json()) as {
    batches: { bean: { name: string }; locations: { location: { name: string }; remainingWeight: number | null }[] }[];
  };
  return batches.find((batch) => batch.bean.name === bean)?.locations.map((here) => [here.location.name, here.remainingWeight]);
}

/** The Locations of the Library's Grinders of that model, by name, with whether each is Archived, through the REST API. */
async function grindersAt(page: Page, model: string): Promise<[string | undefined, boolean][]> {
  const { grinders } = (await (await page.request.get("/api/grinders")).json()) as { grinders: { model: string; archived: boolean; location: { name: string } | null }[] };
  return grinders.filter((grinder) => grinder.model === model).map((grinder) => [grinder.location?.name, grinder.archived]);
}

/** The Locations showing the Library's Profile with that id, through the REST API. */
async function shownAt(page: Page, id: string): Promise<string[] | undefined> {
  // Read by its own id: the list holds one row for each Profile, its current version (ADR-0038), and this may be an earlier one.
  const read = await page.request.get(`/api/profiles/${encodeURIComponent(id)}`);
  if (read.status() !== 200) return undefined;
  return ((await read.json()) as { profile: { shownAt: { location: { name: string } }[] } }).profile.shownAt.map((here) => here.location.name);
}

/** The Locations offering the Library's Bean of that name, through the REST API. */
async function offeredAt(page: Page, name: string): Promise<string[] | undefined> {
  const { beans } = (await (await page.request.get("/api/beans")).json()) as { beans: { name: string; offeredAt: { name: string }[] }[] };
  return beans.find((bean) => bean.name === name)?.offeredAt.map((location) => location.name);
}

/** A table's rows below its header. */
function rows(table: Locator) {
  return table.getByRole("row").filter({ hasNot: table.page().getByRole("columnheader") });
}

function field(within: Locator, term: string) {
  return within.locator("dt", { hasText: new RegExp(`^${term}$`) }).locator("xpath=following-sibling::dd[1]");
}
