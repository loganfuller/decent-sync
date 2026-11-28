import fs from "node:fs";
import { shotGrind, simulationShotOf } from "@decent-sync/protocol";
import { expect, type Page, test } from "@playwright/test";
import { NO_DYE2_LISTS, type SimulatedTablet } from "../server/test/support/simulated-tablet.js";
import { useFreshServer } from "./support/fresh-server.js";
import { graphClashes } from "./support/graph-text.js";
import { boxes } from "./support/layout.js";
import { rows } from "./support/locators.js";
import { createLocation, signInAsAdmin } from "./support/seed.js";
import { tabletAt } from "./support/tablets.js";
import { expectTip } from "./support/tooltips.js";

// Seam 3 for #578: the Profile page rebuilt on its graph. A simulated tablet
// at the Lab saves a Profile with an exit, a limit and a step of no length,
// then two Profiles saved from it, a fork, as a barista saves a changed
// Profile in a Skin; a Recipe names the newest, loaded on the Lab's Machine.
// Another tablet holds Decaid's bundled Classic Italian espresso and a Shot
// Decaid v0.9.2's simulated machine recorded on it
// (server/test/fixtures/decaid/simulated-shots-v0.9.2/), which, laid over
// the graph, sets the simulation to match it (#622). Serials are made up,
// from 57801.
const server = useFreshServer({ env: { SYNC_HEARTBEAT_SECONDS: "1" } });

type Fields = Record<string, unknown>;

const tabletApi = { "/beans": [], "/bean-batches": [], "/grinders": [], ...NO_DYE2_LISTS };

/** Classic Italian espresso, which Decaid bundles, by the id Decaid gives it. */
const CLASSIC = "profile:39e939592679fb194706";
const SHOT = "simulated-classic-578";
/** The same Shot as recorded with no pressure, so its puck can't be worked out. */
const FLAT = "flat-classic-578";

/** A soak Profile: a fast fill that moves on over 4 bar, a step of no length, then 6 bar with the flow held back, with `changes` to its third step. */
function soak(title: string, percolation: Fields = {}): Fields {
  const step = (fields: Fields) => ({ transition: "fast", exit: null, volume: 0, weight: null, temperature: 90, sensor: "coffee", limiter: null, ...fields });
  return {
    title,
    author: "Decent Sync fixtures",
    notes: "",
    beverage_type: "espresso",
    version: "2",
    steps: [
      step({ name: "Fill", pump: "flow", flow: 8, seconds: 15, exit: { type: "pressure", condition: "over", value: 4 } }),
      step({ name: "Settle", pump: "flow", flow: 0, seconds: 0, exit: { type: "pressure", condition: "under", value: 1 } }),
      step({ name: "Percolation", pump: "pressure", pressure: 6, seconds: 60, temperature: 88, limiter: { value: 1.5, range: 2.5 }, ...percolation }),
    ],
    target_volume: null,
    target_weight: 40,
    target_volume_count_start: 2,
    tank_temperature: 0,
  };
}

async function waitForProfile(page: Page, id: string) {
  await expect.poll(async () => (await page.request.get(`/api/profiles/${encodeURIComponent(id)}`)).status()).toBe(200);
}

const profilePage = (id: string) => `/library/profiles/${encodeURIComponent(id)}`;

/**
 * Saves a Profile over another on the tablet, as Streamline's Save does: the
 * old one is hidden. Hidden first here, and seen hidden by the server, so the
 * new one is its Profile's next version whichever of the plugin's reports
 * carries it (ADR-0038).
 */
async function saveOver(page: Page, tablet: SimulatedTablet, over: unknown, profile: Fields): Promise<Fields> {
  await tablet.setProfileVisibility(over, "hidden");
  await expect
    .poll(async () => ((await (await page.request.get(`/api/profiles/${encodeURIComponent(String(over))}`)).json()) as { profile: { shownAt: unknown[] } }).profile.shownAt)
    .toEqual([]);
  const saved = await tablet.addProfile(profile, { parentId: over });
  await waitForProfile(page, String(saved.id));
  return saved;
}

/** The Profile's own id, of the Profile a version's Decaid id is in. */
async function profileIdOf(page: Page, id: unknown): Promise<string> {
  return ((await (await page.request.get(`/api/profiles/${encodeURIComponent(String(id))}`)).json()) as { profile: { profileId: string } }).profile.profileId;
}

test.beforeEach(({ page }) => signInAsAdmin(page));

test("a Profile's page draws how it runs, lists its steps in words, its versions and the Recipes on it", async ({ page }) => {
  const lab = await createLocation(page, "Soak lab");
  const tablet = await tabletAt(page, server, "Soak lab group", lab, "57801", { ...tabletApi, "/profiles": [] });
  const first = await tablet.addProfile(soak("Lab Soak"));
  await waitForProfile(page, String(first.id));
  const second = await saveOver(page, tablet, first.id, soak("Lab Soak", { pressure: 6.5 }));
  // Saved as new from the second, which stays visible: a Profile of its own, among no other's versions.
  const copy = (await tablet.callApi("POST", "/profiles", { profile: soak("Lab Soak, held", { limiter: { value: 2, range: 1 } }), parentId: second.id })).body as Fields;
  await waitForProfile(page, String(copy.id));
  const recipe = (await (await page.request.post("/api/recipes", { data: { locationId: lab.id, slot: 3, content: { name: "Soak Espresso", profileId: second.id, dose: 20, yield: 44 } } })).json()) as {
    recipe: { id: string };
  };
  const machineId = ((await (await page.request.get("/api/machines")).json()) as { machines: { id: string; name: string }[] }).machines.find((each) => each.name === "Soak lab group")!.id;
  const database = await server.connectDatabase();
  try {
    await database.query("INSERT INTO loaded_recipes (machine_id, recipe_id, loaded_at) VALUES ($1, $2, now())", [machineId, recipe.recipe.id]);
  } finally {
    await database.end();
  }

  await page.goto(profilePage(String(second.id)));
  await expect(page.getByRole("heading", { name: /^Lab Soak/, level: 1 })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Version 2");
  await expect(page.getByRole("main").getByText(/Espresso · by Decent Sync fixtures$/)).toBeVisible();

  const graph = page.getByRole("region", { name: "How it runs" });
  await expectTip(page.getByRole("main"), "How it runs, simulated", /^A simulation of what a Machine does with this Profile, not a measurement/);
  // Simulated on the standard puck as a DE1, 18 g in, stopping at its 40 g.
  await expect(graph.getByRole("radio", { name: "DE1" })).toBeChecked();
  await expect(graph.getByText("18 g in, stopping at 40 g, on a DE1")).toBeVisible();
  const svg = graph.getByRole("figure", { name: /^Simulated run of Lab Soak on a standard puck\./ });
  await expect(svg).toHaveAccessibleName(/Fill: \d+\.\d s, pressure passed 4 bar\. Settle: Passed through at once\. Percolation: \d+\.\d s, the Shot stopped at 40 g\./);
  // Two bands, the step of no length none; the Fill's exit a threshold in the pressure lane; the Percolation's flow limit a band.
  await expect(svg.locator("[data-step-band]")).toHaveCount(2);
  await expect(svg.locator("[data-exit='0']")).toContainText("Moves on over 4 bar");
  await expect(svg.locator("[data-limit='2']")).toContainText("Flow limited to 1.5 ml/s, easing over 2.5");
  await expect(svg.locator("[data-stop]")).toContainText(/^Stops at \d+\.\d s/);
  await expect(svg.locator("[data-cup-mark]")).toHaveText(["First drip", "10 g", "20 g", "30 g"]);
  await expect(svg.locator("[data-preinfusion]")).toContainText("Preinfusion");
  // None of what it writes is over another piece of it (#621).
  expect(await graphClashes(graph)).toEqual([]);
  const figures = graph.getByRole("definition");
  const time = async () => Number((await graph.getByLabel("Simulated figures").getByRole("definition").first().textContent())!.replace(" s", ""));
  await expect(figures.first()).toHaveText(/^\d+\.\d s$/);
  // Pointing at a moment reads the values there.
  await svg.hover({ position: { x: 300, y: 120 } });
  await expect(svg.locator("[data-readout]")).toContainText("Pressure");
  await expect(svg.locator("[data-readout]")).toContainText("In the cup");
  // A click gives the graph's time slider the keys.
  await svg.click({ position: { x: 300, y: 120 } });
  await expect(svg.getByRole("slider", { name: "A moment on the graph" })).toBeFocused();
  // A finer puck runs longer.
  // Three large steps finer, about three times the medium's resistance: short of the finest end, which chokes before the Recipe's yield.
  const medium = await time();
  await graph.getByRole("slider", { name: "Puck, finer to coarser" }).focus();
  for (let n = 0; n < 3; n++) await page.keyboard.press("PageDown");
  await expect.poll(time).toBeGreaterThan(medium);
  // The Recipe's dose and yield.
  await graph.getByRole("button", { name: "Use a Recipe's" }).click();
  await page.getByRole("menuitem", { name: "Soak Espresso, Soak lab" }).click();
  await expect(graph.getByText(/^20 g in, stopping at 44 g, on a DE1/)).toBeVisible();
  await graph.getByRole("radio", { name: "Bengle" }).click();
  await expect(graph.getByText(/^20 g in, stopping at 44 g, on a Bengle/)).toBeVisible();

  // The steps say what the simulation drawn did: now the Recipe's 20 g in, stopping at 44 g, on a Bengle.
  const steps = page.getByRole("region", { name: "Steps" });
  await expect(rows(steps.getByRole("table", { name: "Steps" }))).toHaveText([
    /^1FillPumps 8 ml\/s at onceOver 4 bar, or after 15 s\d+\.\d s, pressure passed 4 bar$/,
    /^2SettleStops the pumpAt oncePassed through at once$/,
    /^3PercolationHolds 6\.5 bar at once, flow limited to 1\.5 ml\/s, 2 °C coolerAfter 60 s\d+\.\d s, the Shot stopped at 44 g$/,
  ]);
  const facts = steps.getByLabel("The Profile");
  await expect(facts).toContainText("Brew temperature90 °C, unless a Recipe sets its own");
  await expect(facts).toContainText("Stops at40 g, unless a Recipe sets a yield");
  await expect(facts).toContainText("PreinfusionEnds after Settle");
  await expect(facts).toContainText("Water tankNot preheated");

  // Its versions, the latest first, each saved by the lab's Machine, with which is current; the Duplicate is not among them.
  const versions = page.getByRole("region", { name: "Versions" }).getByRole("list", { name: "Versions" }).getByRole("listitem");
  await expect(versions).toHaveCount(2);
  await expect(versions.nth(0)).toContainText("Version 2 · current");
  await expect(versions.nth(0)).toContainText("Soak lab group");
  await expect(versions.nth(0)).toContainText("saved from Version 1");
  await expect(versions.nth(1)).toContainText("Version 1");
  await expect(versions.nth(1)).toContainText("Shown nowhere · no Shots");

  const recipes = page.getByRole("region", { name: "Recipes on this version" });
  await expect(recipes.getByRole("listitem")).toHaveText(["Soak EspressoSoak lab, slot 3 · loaded on Soak lab group"]);
  await expect(page.getByRole("region", { name: "Shots" })).toContainText("No Shots yet");

  // Export gives its profile as Decaid's JSON.
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("Lab-Soak.json");
  const exported = JSON.parse(fs.readFileSync((await file.path())!, "utf8")) as Fields;
  expect(exported).toMatchObject({ title: "Lab Soak", target_weight: 40, steps: [{ name: "Fill" }, { name: "Settle" }, { name: "Percolation", pressure: 6.5 }] });

  // Comparing two versions: what differs in their steps, and each simulated on the same puck.
  await page.getByRole("link", { name: "Compare with Version 1" }).click();
  await expect(page).toHaveURL(new RegExp(`/compare/${encodeURIComponent(String(first.id))}$`));
  const differs = page.getByRole("table", { name: "What differs between the versions" });
  await expect(rows(differs).first()).toHaveText("Percolation doesHolds 6.5 bar at once, flow limited to 1.5 ml/s, 2 °C coolerHolds 6 bar at once, flow limited to 1.5 ml/s, 2 °C cooler");
  await expect(differs).toContainText("Simulated on a standard puck, 18 g in, stopping at 40 g, on a DE1");
  const both = page.getByRole("region", { name: "How each runs" }).getByRole("figure");
  await expect(both).toHaveAccessibleName(/^Simulated run of Version 2/);
  await expect(both.locator("[data-compared] path").first()).toHaveAttribute("d", /^M/);
  await expect(both.locator("[data-compared-stop]")).toContainText("Version 1 stops");
  expect(await graphClashes(page.getByRole("region", { name: "How each runs" }))).toEqual([]);
});

test("a Profile has one row and one address whatever versions it has, an old version's address opens it at that version, and its page names its Shots by version and the Machines on an earlier one", async ({ page }) => {
  const lab = await createLocation(page, "Lasting lab");
  const tablet = await tabletAt(page, server, "Lasting lab group", lab, "57861", { ...tabletApi, "/profiles": [] });
  // Steps of their own: Decaid's id is of the steps, and the Library has the Lab Soak's from the test before.
  const first = await tablet.addProfile(soak("Lasting Soak", { pressure: 5.2 }));
  await waitForProfile(page, String(first.id));
  const second = await saveOver(page, tablet, first.id, soak("Lasting Soak", { pressure: 5.3 }));
  const copy = (await tablet.callApi("POST", "/profiles", { profile: soak("Lasting Soak, held", { pressure: 5.3, limiter: { value: 2, range: 1 } }), parentId: second.id })).body as Fields;
  await waitForProfile(page, String(copy.id));
  const profileId = await profileIdOf(page, second.id);
  // A Shot pulled on the first version, and the Machine's Workflow left holding its steps, with no Recipe loaded.
  const recorded = JSON.parse(fs.readFileSync(new URL("../server/test/fixtures/decaid/simulated-shots-v0.9.2/classic-italian.json", import.meta.url), "utf8")) as Fields;
  const workflow = { ...(recorded.workflow as Fields), profile: first.profile, machine: { ...((recorded.workflow as Fields).machine as Fields), serialNumber: "57861" } };
  tablet.pullShot({ ...recorded, id: "lasting-first-shot", workflow });
  await expect.poll(async () => (await page.request.get("/api/shots/lasting-first-shot")).status()).toBe(200);
  tablet.setWorkflow(workflow);

  // One row for the Profile, at its own id, and one for the Duplicate, which says what it was started from.
  await page.goto("/library/profiles");
  const table = page.getByRole("table", { name: "Profiles" });
  await expect(table.getByRole("link", { name: "Lasting Soak", exact: true })).toHaveCount(2);
  const row = table.getByRole("row").filter({ hasNotText: "held" }).filter({ has: page.getByRole("link", { name: "Lasting Soak", exact: true }) });
  await expect(row).toHaveCount(1);
  await expect(row.getByRole("cell").last()).toHaveText("2");
  await expect(table.getByRole("row").filter({ hasText: "Lasting Soak, held" })).toContainText("Started from Lasting Soak");
  await row.getByRole("link", { name: "Lasting Soak", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/library/profiles/${profileId}$`));
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Version 2");
  await expect(page.getByRole("region", { name: "An earlier version", exact: true })).toHaveCount(0);
  await expect(page.getByRole("switch", { name: "Shown at Lasting lab" })).toBeChecked();

  // The Machine whose Workflow still holds the first version.
  const onEarlier = page.getByRole("region", { name: "Machines on an earlier version" });
  await expect(onEarlier.getByRole("listitem")).toHaveText(["Lasting lab group, on Version 1"]);

  // Its Shots are those of all its versions, each with its version in the Shots list.
  const shots = page.getByRole("region", { name: "Shots" });
  await expect(shots).toContainText("1 Shot: 1 on Version 1");
  await shots.getByRole("link", { name: "Open in the Shots list" }).click();
  await expect(page).toHaveURL(new RegExp(`profileId=${profileId}`));
  await expect(page.getByRole("table", { name: "Shots" }).getByRole("row").filter({ hasText: "Version 1" })).toHaveCount(1);

  // An address by an earlier version's Decaid id opens the Profile at that version, with the way to its current one.
  await page.goto(profilePage(String(first.id)));
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Version 1");
  const earlier = page.getByRole("region", { name: "An earlier version", exact: true });
  await expect(earlier).toContainText("This is Version 1 of the Profile, which is not its current one.");
  await expect(page.getByRole("switch", { name: "Shown at Lasting lab" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Duplicate", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Versions" }).getByRole("list", { name: "Versions" }).getByRole("listitem")).toHaveCount(2);
  await earlier.getByRole("link", { name: /the Profile's page, at Version 2/ }).click();
  await expect(page).toHaveURL(new RegExp(`/library/profiles/${profileId}$`));

  // The Duplicate's page says the Profile it was started from, and has one version.
  await page.goto(profilePage(String(copy.id)));
  await expect(page.getByRole("main").getByText(/started from/)).toContainText("Lasting Soak");
  await expect(page.getByRole("region", { name: "Versions" })).toContainText("Its only version");
});

test("a Profile saved over on a tablet names the Machine in its Version history, and a save that crossed a newer version is marked never current", async ({ page }) => {
  const lab = await createLocation(page, "Crossed lab");
  const cafe = await createLocation(page, "Crossed cafe");
  const labTablet = await tabletAt(page, server, "Crossed lab group", lab, "57871", { ...tabletApi, "/profiles": [] });
  const cafeTablet = await tabletAt(page, server, "Crossed cafe group", cafe, "57872", { ...tabletApi, "/profiles": [] });
  const first = await labTablet.addProfile(soak("Crossed Soak", { pressure: 4.1 }));
  await waitForProfile(page, String(first.id));
  expect((await page.request.put(`/api/profiles/${encodeURIComponent(String(first.id))}/locations/${cafe.id}`, { data: { shown: true } })).status()).toBe(200);
  await expect.poll(() => cafeTablet.profiles().find((record) => record.id === first.id)?.visibility).toBe("visible");
  const profileId = await profileIdOf(page, first.id);
  const read = async () =>
    (await (await page.request.get(`/api/profiles/${profileId}/versions`)).json()) as { profile: { currentVersionId: string }; versions: { id: string }[] };

  // Streamline's Save on each tablet, with no network: the lab's first, then the cafe's, which is reported first.
  labTablet.loseNetwork();
  await labTablet.addProfile(soak("Crossed Soak", { pressure: 4.2 }), { parentId: first.id });
  await page.waitForTimeout(50);
  cafeTablet.loseNetwork();
  const current = await cafeTablet.addProfile(soak("Crossed Soak", { pressure: 4.3 }), { parentId: first.id });
  cafeTablet.restoreNetwork();
  await expect.poll(async () => (await read()).profile.currentVersionId, { timeout: 20_000 }).toBe(String(current.id));
  labTablet.restoreNetwork();
  await expect.poll(async () => (await read()).versions.length, { timeout: 20_000 }).toBe(3);

  await page.goto(profilePage(profileId));
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Version 2");
  const versions = page.getByRole("region", { name: "Versions" });
  const listed = versions.getByRole("list", { name: "Versions" }).getByRole("listitem");
  // The lab's save joined the history, and was never current; each says the Machine it was saved on.
  await expect(listed).toHaveCount(3);
  await expect(listed.nth(0)).toContainText("Version 3 · never current");
  await expect(listed.nth(0)).toContainText("Crossed lab group");
  await expect(listed.nth(0)).toContainText("Shown nowhere");
  await expect(listed.nth(1)).toContainText("Version 2 · current");
  await expect(listed.nth(1)).toContainText("Shown at Crossed cafe, Crossed lab");
  await expect(listed.nth(2)).not.toContainText("never current");
  // It can be returned to, as any earlier version can.
  await expect(listed.nth(0).getByRole("button", { name: "Return to Version 3" })).toBeVisible();
  // The history holds the one change of the current version, made on the cafe's Machine.
  await versions.getByRole("button", { name: "Version history (1)" }).click();
  const history = page.getByRole("region", { name: "Version history" }).getByRole("listitem");
  await expect(history).toHaveCount(1);
  await expect(history.first()).toContainText("Version 2 became current");
  await expect(history.first()).toContainText("Crossed cafe group");
});

test("a Shot laid over a Profile's run sets the simulation's dose, stop-at weight, Machine and puck to match it, each changeable after", async ({ page }) => {
  const lab = await createLocation(page, "Puck lab");
  const bundled = (JSON.parse(fs.readFileSync(new URL("../server/test/fixtures/decaid/profile-ids-v0.9.2/profile-ids.json", import.meta.url), "utf8")) as { bundled: Fields[] }).bundled;
  const classic = bundled.find((record) => record.id === CLASSIC)!;
  const tablet = await tabletAt(page, server, "Puck lab group", lab, "57811", { ...tabletApi, "/profiles": [classic] });
  await waitForProfile(page, CLASSIC);
  const recorded = JSON.parse(fs.readFileSync(new URL("../server/test/fixtures/decaid/simulated-shots-v0.9.2/classic-italian.json", import.meta.url), "utf8")) as Fields;
  const workflow = recorded.workflow as Fields;
  tablet.pullShot({ ...recorded, id: SHOT, workflow: { ...workflow, machine: { ...(workflow.machine as Fields), serialNumber: "57811" } } });
  await expect.poll(async () => (await page.request.get(`/api/shots/${SHOT}`)).status()).toBe(200);
  // What the Shot gives: 18 g weighed, stopped at 33.4 g on a DE1Pro, and the grind of the standard puck that best imitates it.
  const imitating = shotGrind(simulationShotOf(recorded, recorded.measurements))!;
  expect(Math.abs(imitating)).toBeLessThan(0.5);

  await page.goto(profilePage(CLASSIC));
  const graph = page.getByRole("region", { name: "How it runs" });
  await expect(page.getByRole("region", { name: "Shots" })).toHaveText("Shots1 ShotOpen in the Shots list");
  // One simulation: no choice of a Shot's puck.
  await expect(graph.getByRole("radiogroup", { name: "Simulated on" })).toHaveCount(0);
  await expect(graph.getByRole("radio")).toHaveText(["DE1", "Bengle"]);

  // Away from all the Shot gives: another dose and stop, a Bengle, a finer puck.
  const puck = graph.getByRole("slider", { name: "Puck, finer to coarser" });
  await graph.getByLabel("Dose").fill("20");
  await graph.getByLabel("Stop at").fill("44");
  await graph.getByRole("radio", { name: "Bengle" }).click();
  await puck.focus();
  for (let n = 0; n < 6; n++) await page.keyboard.press("PageDown");
  await expect(graph.getByText(/^20 g in, stopping at 44 g, on a Bengle$/)).toBeVisible();
  const finer = Number(await puck.getAttribute("aria-valuenow"));
  expect(finer).toBeLessThan(-0.5);

  // Laid over the graph, the Shot is drawn in orange, from those on this Profile, and the simulation takes its dose, stop, Machine and puck.
  await graph.getByRole("button", { name: "Lay a Shot over it" }).click();
  const picker = page.getByRole("dialog", { name: "Lay a Shot over the graph" });
  await picker.getByRole("region", { name: "On this Profile" }).getByRole("button", { name: /^Choose the Shot of / }).click();
  await expect(graph.getByRole("figure").locator("[data-compared] path").first()).toHaveAttribute("d", /^M/);
  await expect(graph.getByText(/^18 g in, stopping at 33\.4 g, on a DE1, with the Shot of .* on Puck lab group over it$/)).toBeVisible();
  await expect(graph.getByRole("radio", { name: "DE1" })).toBeChecked();
  await expect.poll(async () => Number(await puck.getAttribute("aria-valuenow"))).toBeCloseTo(imitating, 6);
  await expect(graph.getByRole("figure", { name: /^Simulated run of Classic Italian espresso on a standard puck\./ })).toBeVisible();
  // Where the Shot stopped is named beside its line, clear of where the run stops and the rest of what the graph writes (#621).
  await expect(graph.locator("[data-compared-stop]")).toContainText("The Shot stopped");
  await expect.poll(() => graphClashes(graph)).toEqual([]);
  // Its figures are the run's alone, with no table of how close it comes.
  await expect(graph.getByLabel("Simulated figures")).not.toContainText("than the Shot");
  await expect(graph.getByRole("table")).toHaveCount(0);
  await expect(graph.getByRole("complementary")).toHaveCount(0);

  // Each can be changed after, the Shot staying over the run.
  await graph.getByLabel("Dose").fill("19");
  await graph.getByLabel("Stop at").fill("35");
  await puck.focus();
  await page.keyboard.press("PageDown");
  await expect(graph.getByText(/^19 g in, stopping at 35 g, on a DE1, with the Shot of /)).toBeVisible();
  await expect.poll(async () => Number(await puck.getAttribute("aria-valuenow"))).toBeLessThan(imitating);

  // A Shot whose puck can't be worked out sets what it can give, and leaves the puck where it was.
  const flat = await tabletAt(page, server, "Flat lab group", lab, "57812", { ...tabletApi, "/profiles": [classic] });
  const unpressed = (recorded.measurements as Fields[]).map((measurement) => ({ ...measurement, machine: { ...(measurement.machine as Fields), pressure: 0 } }));
  flat.pullShot({ ...recorded, id: FLAT, measurements: unpressed, workflow: { ...workflow, machine: { ...(workflow.machine as Fields), serialNumber: "57812" } } });
  await expect.poll(async () => (await page.request.get(`/api/shots/${FLAT}`)).status()).toBe(200);
  await graph.getByRole("radio", { name: "Bengle" }).click();
  const before = await puck.getAttribute("aria-valuenow");
  await graph.getByRole("button", { name: "Lay another Shot over it" }).click();
  await picker.getByRole("region", { name: "On this Profile" }).getByRole("button", { name: /^Choose the Shot of .* on Flat lab group$/ }).click();
  await expect(graph.getByText(/^18 g in, stopping at 33\.4 g, on a DE1, with the Shot of .* on Flat lab group over it$/)).toBeVisible();
  await expect(puck).toHaveAttribute("aria-valuenow", before!);

  // Laid over again, the first Shot sets its puck once more.
  await graph.getByRole("button", { name: "Lay another Shot over it" }).click();
  await picker.getByRole("region", { name: "On this Profile" }).getByRole("button", { name: /^Choose the Shot of .* on Puck lab group$/ }).click();
  await expect(graph.getByText(/, with the Shot of .* on Puck lab group over it$/)).toBeVisible();
  await expect.poll(async () => Number(await puck.getAttribute("aria-valuenow"))).toBeCloseTo(imitating, 6);

  // At the end of whichever ran longer, the other reads as stopped, not as its last values.
  // The graph's time slider takes the arrow keys, and says what the readout shows.
  const overlaid = graph.getByRole("figure", { name: /^Simulated run of Classic Italian espresso on a standard puck\./ });
  const moment = overlaid.getByRole("slider", { name: "A moment on the graph" });
  await moment.focus();
  await page.keyboard.press("End");
  await expect(overlaid.locator("[data-readout]")).toContainText("Stopped");
  await expect(moment).toHaveAttribute("aria-valuetext", /Stopped/);
  await page.keyboard.press("Home");
  await expect(moment).toHaveAttribute("aria-valuetext", /^0\.0 s.*: Pressure /);

  // A Shot still loading when the Shot is removed is dropped: it neither returns nor sets the controls.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/shots/${FLAT}/measurements`, async (route) => {
    await held;
    await route.continue();
  });
  await graph.getByRole("radio", { name: "Bengle" }).click();
  await graph.getByRole("button", { name: "Lay another Shot over it" }).click();
  await picker.getByRole("region", { name: "On this Profile" }).getByRole("button", { name: /^Choose the Shot of .* on Flat lab group$/ }).click();
  await graph.getByRole("button", { name: "Remove the Shot" }).click();
  await graph.getByLabel("Dose").fill("21");
  await expect(graph.getByText(/^21 g in, stopping at 33\.4 g, on a Bengle$/)).toBeVisible();
  const answered = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/shots/${FLAT}/measurements`);
  release();
  await answered;
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(graph.getByText(/^21 g in, stopping at 33\.4 g, on a Bengle$/)).toBeVisible();
  await expect(graph.getByRole("button", { name: "Remove the Shot" })).toHaveCount(0);
});

test("a Profile asking for an outlandish pressure still draws", async ({ page }) => {
  const lab = await createLocation(page, "Outlandish lab");
  const tablet = await tabletAt(page, server, "Outlandish lab group", lab, "57831", { ...tabletApi, "/profiles": [] });
  const saved = await tablet.addProfile(soak("Outlandish Soak", { pressure: 1e20, temperature: 1e20 }));
  await waitForProfile(page, String(saved.id));
  await page.goto(profilePage(String(saved.id)));
  const svg = page.getByRole("region", { name: "How it runs" }).getByRole("figure", { name: /^Simulated run of Outlandish Soak/ });
  await expect(svg).toBeVisible();
  await expect(svg.locator("[data-lane='pressure'] > g")).toHaveCount(6);
});

test("a Profile's page read from a server of the release before draws its graph once, without its versions or Recipes", async ({ page }) => {
  const lab = await createLocation(page, "Before lab");
  const tablet = await tabletAt(page, server, "Before lab group", lab, "57841", { ...tabletApi, "/profiles": [] });
  const saved = await tablet.addProfile(soak("Before Soak", { pressure: 5.5 }));
  const id = String(saved.id);
  await waitForProfile(page, id);
  // As v1.11.1 answers: a Profile without its read profile or model, and no versions or Recipes routes.
  const base = `**/api/profiles/${encodeURIComponent(id)}`;
  await page.route(base, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { profile: Fields };
    delete body.profile.profile;
    delete body.profile.machineModel;
    await route.fulfill({ response, json: body });
  });
  await page.route(`${base}/versions`, (route) => route.fulfill({ status: 404, json: { message: "Cannot GET" } }));
  await page.route(`${base}/recipes`, (route) => route.fulfill({ status: 404, json: { message: "Cannot GET" } }));

  await page.goto(profilePage(id));
  const graph = page.getByRole("region", { name: "How it runs" });
  await expect(graph.getByRole("figure", { name: /^Simulated run of Before Soak/ })).toBeVisible();
  await expect(graph.getByText("18 g in, stopping at 40 g, on a DE1")).toBeVisible();
  await expect(page.getByRole("region", { name: "Shots" })).toContainText("No Shots yet");
  await expect(page.getByRole("region", { name: "Versions" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Recipes on this version" })).toHaveCount(0);
  // Once drawn, it stays drawn, rather than simulating again on each render: the page's scripts all but idle.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const scripting = async () => (await cdp.send("Performance.getMetrics")).metrics.find((metric) => metric.name === "ScriptDuration")!.value;
  const before = await scripting();
  await page.waitForTimeout(1500);
  expect(await scripting() - before).toBeLessThan(0.3);
});

test("a Profile's page fits a phone", async ({ page }) => {
  const lab = await createLocation(page, "Phone lab");
  const tablet = await tabletAt(page, server, "Phone lab group", lab, "57821", { ...tabletApi, "/profiles": [] });
  const saved = await tablet.addProfile(soak("Phone Soak", { pressure: 7 }));
  await waitForProfile(page, String(saved.id));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(profilePage(String(saved.id)));
  const svg = page.getByRole("region", { name: "How it runs" }).getByRole("figure", { name: /^Simulated run of Phone Soak/ });
  await expect(svg).toBeVisible();
  // Pointing at its middle, where the readout fits neither side of the line, keeps the readout inside the graph.
  const graphBox = (await svg.boundingBox())!;
  await svg.hover({ position: { x: graphBox.width / 2, y: 120 } });
  const readout = svg.locator("[data-readout]");
  await expect(readout).toBeVisible();
  const [graphNow, readoutBox] = await boxes(svg, readout);
  expect(readoutBox!.x).toBeGreaterThanOrEqual(graphNow!.x);
  expect(readoutBox!.x + readoutBox!.width).toBeLessThanOrEqual(graphNow!.x + graphNow!.width);
  await expect(page.getByRole("table", { name: "Steps" })).toBeVisible();
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
  expect({ scrollWidth, clientWidth }).toEqual({ scrollWidth: 390, clientWidth: 390 });
});
