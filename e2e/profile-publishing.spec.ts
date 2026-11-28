import fs from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { NO_DYE2_LISTS } from "../server/test/support/simulated-tablet.js";
import { useFreshServer } from "./support/fresh-server.js";
import { createLocation, signInAsAdmin } from "./support/seed.js";
import { tabletAt } from "./support/tablets.js";

// Seam 3 for #580 and #736: the publish dialog, and the Profile's page
// after it. A simulated tablet at the Lab saves a soak Profile, which two
// Recipes there name and the roastery shows too. Edit on its page starts a
// Draft, changed and published as the Profile's next version after one
// confirmation, which asks for nothing and lists what changed from the
// current version, the Locations showing the Profile and the Recipes that
// follow, with where each is loaded. The Profile's page, at the address it
// had, then says what publishing did and lists it in its history, and the
// version before is returned to through the same dialog. A Draft that fell
// behind is told so, and publishes on top. A Profile is attached to another
// from its page. A Duplicate, published as a separate Profile, says what it
// changes from the one it started from and chooses its Locations. A Draft
// that changes only the soak's notes is an edit of the soak instead (#667):
// the Draft page says so, and the dialog says which fields change, but for
// one made a separate Profile meanwhile, or one whose Profile gained a
// version meanwhile, which returns to the version it has the steps of. The
// page's Version history starts closed. Serials are made up, from 58051.
const server = useFreshServer({ env: { SYNC_HEARTBEAT_SECONDS: "1" } });

type Fields = Record<string, unknown>;

const CLASSIC = "profile:39e939592679fb194706";
const classicRecord = (JSON.parse(fs.readFileSync(new URL("../server/test/fixtures/decaid/profile-ids-v0.9.2/profile-ids.json", import.meta.url), "utf8")) as { bundled: Fields[] }).bundled.find(
  (record) => record.id === CLASSIC,
)!;

/** A soak Profile: a fast fill that moves on over 4 bar, then 6 bar with the flow held back. */
function soak(title: string): Fields {
  const step = (fields: Fields) => ({ transition: "fast", exit: null, volume: 0, weight: null, temperature: 90, sensor: "coffee", limiter: null, ...fields });
  return {
    title,
    author: "Decent Sync fixtures",
    notes: "",
    beverage_type: "espresso",
    version: "2",
    steps: [
      step({ name: "Fill", pump: "flow", flow: 8, seconds: 15, exit: { type: "pressure", condition: "over", value: 4 } }),
      step({ name: "Percolation", pump: "pressure", pressure: 6, seconds: 60, temperature: 88, limiter: { value: 1.5, range: 2.5 } }),
    ],
    target_volume: null,
    target_weight: 40,
    target_volume_count_start: 1,
    tank_temperature: 0,
  };
}

const inspector = (page: Page) => page.getByRole("region", { name: "Inspector" });

test.beforeEach(({ page }) => signInAsAdmin(page));

const PROFILE_PAGE = /\/library\/profiles\/[0-9a-f]{8}-[0-9a-f-]{27}$/;

/** The Profile page's Version history, opened, as it starts closed: its entries, the newest first. */
async function versionHistory(page: Page) {
  const region = page.getByRole("region", { name: "Version history" });
  await region.getByRole("button", { name: /^Version history \(\d+\)$/ }).click();
  return region.getByRole("listitem");
}

/** Publishes a new version of the Profile through the REST API, as someone else does meanwhile, stopping at `weight`. */
async function publishVersion(page: Page, profileId: string, weight: number): Promise<void> {
  const started = await page.request.post("/api/drafts", { data: { profileId, as: "version" } });
  expect(started.status(), await started.text()).toBe(201);
  const { draft } = (await started.json()) as { draft: { id: string; saves: number; profile: Fields } };
  const saved = await page.request.put(`/api/drafts/${draft.id}`, { data: { profile: { ...draft.profile, target_weight: weight }, saves: draft.saves } });
  expect(saved.status(), await saved.text()).toBe(200);
  const published = await page.request.post(`/api/drafts/${draft.id}/publish`, { data: { saves: draft.saves + 1 } });
  expect(published.status(), await published.text()).toBe(200);
}

test("publishes a Draft as the Profile's next version everywhere after one confirmation that lists what changes, shows it in the history, then returns to the version before", async ({ page }) => {
  const lab = await createLocation(page, "Publish lab");
  const roastery = await createLocation(page, "Publish roastery");
  const tablet = await tabletAt(page, server, "Publish lab group", lab, "58051", { "/beans": [], "/bean-batches": [], "/grinders": [], "/profiles": [classicRecord], ...NO_DYE2_LISTS });
  const soakId = String((await tablet.addProfile(soak("Lab Soak"))).id);
  await expect.poll(async () => (await page.request.get(`/api/profiles/${encodeURIComponent(soakId)}`)).status()).toBe(200);
  for (const [name, slot] of [["Lab Espresso", 1], ["Lab Ristretto", 2]] as const) {
    const made = await page.request.post("/api/recipes", { data: { locationId: lab.id, slot, content: { name, profileId: soakId } } });
    expect(made.status(), await made.text()).toBe(201);
  }
  const shown = await page.request.put(`/api/profiles/${encodeURIComponent(soakId)}/locations/${roastery.id}`, { data: { shown: true } });
  expect(shown.status(), await shown.text()).toBe(200);

  await page.goto(`/library/profiles/${encodeURIComponent(soakId)}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page).toHaveURL(/\/library\/drafts\//);
  // Unchanged, its steps are the soak's, which stops it publishing.
  await expect(page.getByRole("button", { name: "Publish", exact: true })).toBeDisabled();
  await inspector(page).getByRole("tab", { name: "Whole Profile" }).click();
  await inspector(page).getByLabel("Stop at weight", { exact: true }).fill("38");
  await expect(page.getByText("saving…")).toHaveCount(0);

  // What the dialog sends: no Locations or Recipes for a new version, and a return through the Profile's current version (#748).
  const sent: { path: string; body: unknown }[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && /^\/api\/(drafts\/[^/]+\/publish|profiles\/[^/]+\/(current|return))$/.test(path)) sent.push({ path, body: request.postDataJSON() });
  });

  // One confirmation, which asks for no Locations or Recipes and lists what is about to change.
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Publish the Draft" });
  const changed = dialog.getByRole("region", { name: "What changed" });
  await expect(changed).toContainText("38 g, unless a Recipe sets a yield");
  await expect(changed.getByRole("columnheader", { name: "The current version", exact: true })).toBeVisible();
  await expect(dialog.getByRole("list", { name: "Locations showing it" }).getByRole("listitem")).toHaveText(["Publish lab", "Publish roastery"]);
  const following = dialog.getByRole("list", { name: "Recipes that follow" }).getByRole("listitem");
  await expect(following).toHaveCount(2);
  await expect(following.first()).toContainText("Lab EspressoPublish lab, slot 1");
  // Loaded on no Machine, so it says nothing of one.
  await expect(following.first()).not.toContainText("Loaded");
  await expect(following.last()).toContainText("Lab RistrettoPublish lab, slot 2");
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await expect(dialog.getByRole("status")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Publish", exact: true }).click();

  // The Profile's page, at its own address, saying what publishing did.
  await expect(page).toHaveURL(PROFILE_PAGE);
  const profilePage = page.url();
  const notice = page.getByRole("status").filter({ hasText: "Version 2 is now the Profile's current version." });
  await expect(notice).toContainText("Shown at Publish lab, Publish roastery.");
  // That the version before is hidden there goes without saying.
  await expect(notice).not.toContainText("hidden");
  await expect(notice).toContainText("Following it: Lab Espresso at Publish lab, Lab Ristretto at Publish lab.");
  await expect(page.getByRole("region", { name: "Recipes on this version" })).toContainText("Lab Espresso");
  // One Profile, of two versions, the one published current, and its history.
  const versions = page.getByRole("region", { name: "Versions" });
  await expect(versions.getByRole("listitem").filter({ hasText: "Version 2" }).first()).toContainText("current");
  await expect(versions.getByRole("listitem").filter({ has: page.getByRole("link", { name: "Version 1", exact: true }) })).toContainText("Shown nowhere");
  const history = await versionHistory(page);
  await expect(history).toHaveCount(1);
  await expect(history.first()).toContainText("Version 2 became current");
  await expect(history.first()).toContainText("You, here");
  const published = () => tablet.profiles().find((record) => record.parentId === soakId);
  await expect.poll(() => published()?.visibility, { timeout: 15_000 }).toBe("visible");
  await expect.poll(() => tablet.profiles().find((record) => record.id === soakId)?.visibility, { timeout: 15_000 }).toBe("hidden");
  expect(sent).toEqual([{ path: expect.stringMatching(/^\/api\/drafts\/[^/]+\/publish$/), body: { saves: expect.any(Number) } }]);

  // Back to the soak, from the Versions card, through the same dialog, which lists the same.
  await versions.getByRole("button", { name: "Return to Version 1" }).click();
  const back = page.getByRole("dialog", { name: "Return to Version 1" });
  const changes = back.getByRole("region", { name: "What changes" });
  await expect(changes).toContainText("40 g, unless a Recipe sets a yield");
  await expect(changes.getByRole("columnheader")).toHaveText(["", "Now", "After (Version 1)"]);
  await expect(back.getByRole("list", { name: "Locations showing it" }).getByRole("listitem")).toHaveText(["Publish lab", "Publish roastery"]);
  await expect(back.getByRole("list", { name: "Recipes that follow" }).getByRole("listitem")).toHaveCount(2);
  await expect(back.getByRole("checkbox")).toHaveCount(0);
  await back.getByRole("button", { name: "Return to this version" }).click();
  // The same page, whose history, still open, gained an entry and no version.
  await expect(page).toHaveURL(profilePage);
  await expect(page.getByRole("status").filter({ hasText: "The Profile returned to Version 1, which is its current version again." })).toContainText("Shown at Publish lab, Publish roastery.");
  await expect(history).toHaveCount(2);
  await expect(history.first()).toContainText("Returned to Version 1");
  await expect(versions.getByRole("listitem").filter({ hasText: /^Version 1/ })).toContainText("current");
  await expect(versions.getByRole("list", { name: "Versions" }).getByRole("listitem")).toHaveCount(2);
  await expect.poll(() => published()?.visibility, { timeout: 15_000 }).toBe("hidden");
  await expect.poll(() => tablet.profiles().find((record) => record.id === soakId)?.visibility, { timeout: 15_000 }).toBe("visible");
  expect(sent.slice(1)).toEqual([{ path: expect.stringMatching(/^\/api\/profiles\/[^/]+\/current$/), body: { version: soakId } }]);
});

test("warns that a Draft fell behind, with how it differs from the current version, and publishes it on top", async ({ page }) => {
  const lab = await createLocation(page, "Behind lab");
  const tablet = await tabletAt(page, server, "Behind lab group", lab, "58055", { "/beans": [], "/bean-batches": [], "/grinders": [], "/profiles": [classicRecord], ...NO_DYE2_LISTS });
  const soakId = String((await tablet.addProfile({ ...soak("Behind Soak"), target_weight: 41 })).id);
  await expect.poll(async () => ((await (await page.request.get(`/api/profiles/${encodeURIComponent(soakId)}`)).json()) as { profile?: { profileId: string | null } }).profile?.profileId ?? null).not.toBeNull();

  await page.goto(`/library/profiles/${encodeURIComponent(soakId)}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page).toHaveURL(/\/library\/drafts\//);
  // Someone else publishes a newer version while the Draft is open.
  await publishVersion(page, soakId, 39);
  await inspector(page).getByRole("tab", { name: "Whole Profile" }).click();
  await inspector(page).getByLabel("Stop at weight", { exact: true }).fill("37");
  await expect(page.getByText("saving…")).toHaveCount(0);

  await page.getByRole("button", { name: "Publish", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Publish the Draft" });
  const warning = dialog.getByRole("status");
  await expect(warning).toContainText("This Draft was started from Version 1, and the Profile is now at Version 2.");
  await expect(warning).toContainText("Publishing makes this Draft the next version on top of it all the same");
  // What changed is from the current version, not from the one it was started from.
  const row = dialog.getByRole("region", { name: "What changed" }).getByRole("row").filter({ hasText: "37 g" });
  await expect(row).toContainText("39 g, unless a Recipe sets a yield");
  await dialog.getByRole("button", { name: "Publish", exact: true }).click();

  await expect(page).toHaveURL(PROFILE_PAGE);
  await expect(page.getByRole("status").filter({ hasText: "Version 3 is now the Profile's current version." })).toBeVisible();
  await expect(await versionHistory(page)).toHaveText([/^Version 3 became current, made from Version 1/, /^Version 2 became current/]);
});

test("starts a Draft from an earlier version, with its steps", async ({ page }) => {
  const lab = await createLocation(page, "Earlier lab");
  const tablet = await tabletAt(page, server, "Earlier lab group", lab, "58056", { "/beans": [], "/bean-batches": [], "/grinders": [], "/profiles": [classicRecord], ...NO_DYE2_LISTS });
  const soakId = String((await tablet.addProfile({ ...soak("Earlier Soak"), target_weight: 47 })).id);
  await expect.poll(async () => ((await (await page.request.get(`/api/profiles/${encodeURIComponent(soakId)}`)).json()) as { profile?: { profileId: string | null } }).profile?.profileId ?? null).not.toBeNull();
  await publishVersion(page, soakId, 48);

  await page.goto(`/library/profiles/${encodeURIComponent(soakId)}`);
  await expect(page.getByRole("region", { name: "An earlier version" })).toBeVisible();
  await page.getByRole("button", { name: "Edit from this version" }).click();
  await expect(page).toHaveURL(/\/library\/drafts\//);
  await inspector(page).getByRole("tab", { name: "Whole Profile" }).click();
  await expect(inspector(page).getByLabel("Stop at weight", { exact: true })).toHaveValue("47");
});

test("returns to an earlier version from a page opened before the Profile gained another, comparing with the current version and listing where it is shown now", async ({ page }) => {
  const lab = await createLocation(page, "Stale lab");
  const tablet = await tabletAt(page, server, "Stale lab group", lab, "58059", { "/beans": [], "/bean-batches": [], "/grinders": [], "/profiles": [classicRecord], ...NO_DYE2_LISTS });
  const soakId = String((await tablet.addProfile({ ...soak("Stale Soak"), target_weight: 52 })).id);
  await expect.poll(async () => ((await (await page.request.get(`/api/profiles/${encodeURIComponent(soakId)}`)).json()) as { profile?: { profileId: string | null } }).profile?.profileId ?? null).not.toBeNull();
  await publishVersion(page, soakId, 53);
  const profileId = ((await (await page.request.get(`/api/profiles/${encodeURIComponent(soakId)}`)).json()) as { profile: { profileId: string } }).profile.profileId;

  // The Profile's own page, at Version 2.
  await page.goto(`/library/profiles/${profileId}`);
  await expect(page.getByRole("region", { name: "Versions" }).getByRole("listitem").filter({ hasText: "Version 2" }).first()).toContainText("current");
  // Someone else publishes Version 3 while the page shows Version 2 as current.
  await publishVersion(page, soakId, 54);
  await page.getByRole("region", { name: "Versions" }).getByRole("button", { name: "Return to Version 1" }).click();
  const back = page.getByRole("dialog", { name: "Return to Version 1" });
  const changes = back.getByRole("region", { name: "What changes" });
  await expect(changes.getByRole("row").filter({ hasText: "52 g" })).toContainText("54 g, unless a Recipe sets a yield");
  await expect(back.getByRole("list", { name: "Locations showing it" }).getByRole("listitem")).toHaveText(["Stale lab"]);
  await back.getByRole("button", { name: "Return to this version" }).click();
  await expect(page.getByRole("status").filter({ hasText: "The Profile returned to Version 1, which is its current version again." })).toContainText("Shown at Stale lab.");
});

test("attaches a Profile to another from its page, after one confirmation that lists the Locations and the Recipes of both", async ({ page }) => {
  const lab = await createLocation(page, "Attach lab");
  const tablet = await tabletAt(page, server, "Attach lab group", lab, "58057", { "/beans": [], "/bean-batches": [], "/grinders": [], "/profiles": [classicRecord], ...NO_DYE2_LISTS });
  const ids: Record<string, string> = {};
  for (const [title, weight, recipe] of [["House Soak", 43, "House Espresso"], ["Stray Soak", 45, "Stray Espresso"]] as const) {
    ids[title] = String((await tablet.addProfile({ ...soak(title), target_weight: weight })).id);
    await expect.poll(async () => ((await (await page.request.get(`/api/profiles/${encodeURIComponent(ids[title]!)}`)).json()) as { profile?: { profileId: string | null } }).profile?.profileId ?? null).not.toBeNull();
    const made = await page.request.post("/api/recipes", { data: { locationId: lab.id, content: { name: recipe, profileId: ids[title] } } });
    expect(made.status(), await made.text()).toBe(201);
  }
  const house = ((await (await page.request.get(`/api/profiles/${encodeURIComponent(ids["House Soak"]!)}`)).json()) as { profile: { profileId: string } }).profile.profileId;

  await page.goto(`/library/profiles/${encodeURIComponent(ids["Stray Soak"]!)}`);
  // The stray gains a version while its page is open, which the dialog reads as it opens.
  await publishVersion(page, ids["Stray Soak"]!, 51);
  // It is in the page's menu of more actions.
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Attach to another Profile" }).click();
  const dialog = page.getByRole("dialog", { name: "Attach Stray Soak to another Profile" });
  await expect(dialog.getByRole("button", { name: "Attach", exact: true })).toBeDisabled();
  await dialog.getByLabel("Attach it to").click();
  await page.getByRole("option", { name: "House Soak" }).click();
  await expect(dialog.getByText("Stray Soak's steps become the current version of House Soak, under House Soak's title, author and notes.")).toBeVisible();
  await expect(dialog.getByRole("region", { name: "What changed" })).toContainText("51 g, unless a Recipe sets a yield");
  await expect(dialog.getByRole("region", { name: "What changed" })).not.toContainText("45 g");
  await expect(dialog.getByRole("list", { name: "Locations showing it" }).getByRole("listitem")).toHaveText(["Attach lab"]);
  await expect(dialog.getByRole("list", { name: "Recipes that follow" }).getByRole("listitem")).toHaveText([/^House EspressoAttach lab/, /^Stray EspressoAttach lab/]);
  await dialog.getByRole("button", { name: "Attach", exact: true }).click();

  // The Profile it was attached to, at its own address, under its own title, with the stray's steps current.
  await expect(page).toHaveURL(new RegExp(`/library/profiles/${house}$`));
  await expect(page.getByRole("heading", { level: 1 })).toContainText("House Soak");
  // The stray's two versions joined as Versions 2 and 3, with the history they had.
  await expect(page.getByRole("status").filter({ hasText: "Version 3, attached from another Profile, is now this Profile's current version." })).toBeVisible();
  await expect(await versionHistory(page)).toHaveText([/^Version 3 became current, attached from "Stray Soak"/, /^Version 3 became current/]);
  const recipes = page.getByRole("region", { name: "Recipes on this version" });
  await expect(recipes).toContainText("House Espresso");
  await expect(recipes).toContainText("Stray Espresso");
  // Its own row is gone from the Profiles list.
  await page.goto("/library/profiles");
  await expect(page.getByRole("link", { name: "House Soak" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Stray Soak" })).toHaveCount(0);
});

test("says what a separate Profile changes from the one it started from, and chooses the Locations it is shown at", async ({ page }) => {
  const lab = await createLocation(page, "Separate lab");
  const tablet = await tabletAt(page, server, "Separate lab group", lab, "58052", { "/beans": [], "/bean-batches": [], "/grinders": [], "/profiles": [classicRecord], ...NO_DYE2_LISTS });
  // Its own steps, as a Profile's id is its steps' hash, not its title's.
  const soakId = String((await tablet.addProfile({ ...soak("Separate Soak"), target_weight: 42 })).id);
  await expect.poll(async () => (await page.request.get(`/api/profiles/${encodeURIComponent(soakId)}`)).status()).toBe(200);
  const made = await page.request.post("/api/recipes", { data: { locationId: lab.id, slot: 1, content: { name: "Separate Espresso", profileId: soakId } } });
  expect(made.status(), await made.text()).toBe(201);

  await page.goto(`/library/profiles/${encodeURIComponent(soakId)}`);
  await page.getByRole("button", { name: "Duplicate", exact: true }).click();
  await expect(page).toHaveURL(/\/library\/drafts\//);
  await inspector(page).getByRole("tab", { name: "Whole Profile" }).click();
  await inspector(page).getByLabel("Stop at weight", { exact: true }).fill("36");
  await expect(page.getByText("saving…")).toHaveCount(0);

  await page.getByRole("button", { name: "Publish", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Publish the Draft" });
  await expect(dialog.getByRole("region", { name: "What changed" })).toContainText("36 g, unless a Recipe sets a yield");
  // Compared with the soak, named over its column.
  await expect(dialog.getByRole("region", { name: "What changed" }).getByRole("columnheader", { name: "Separate Soak", exact: true })).toBeVisible();
  await dialog.getByRole("checkbox", { name: "Separate lab" }).click();
  await expect(dialog.getByRole("list", { name: "Recipes that follow" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Shown at Separate lab" })).toBeVisible();
});

test("publishes a Draft that changes only the notes as an edit of the Profile it started from, asking for no Locations or Recipes", async ({ page }) => {
  const lab = await createLocation(page, "Text lab");
  const tablet = await tabletAt(page, server, "Text lab group", lab, "58053", { "/beans": [], "/bean-batches": [], "/grinders": [], "/profiles": [classicRecord], ...NO_DYE2_LISTS });
  const soakId = String((await tablet.addProfile({ ...soak("Text Soak"), target_weight: 44, notes: "First notes" })).id);
  await expect.poll(async () => (await page.request.get(`/api/profiles/${encodeURIComponent(soakId)}`)).status()).toBe(200);
  const made = await page.request.post("/api/recipes", { data: { locationId: lab.id, slot: 1, content: { name: "Text Espresso", profileId: soakId } } });
  expect(made.status(), await made.text()).toBe(201);

  await page.goto(`/library/profiles/${encodeURIComponent(soakId)}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page).toHaveURL(/\/library\/drafts\//);
  // Unchanged, there is nothing to publish, which no check calls a fault.
  await expect(page.getByText("No changes from Text Soak yet")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Checks: Nothing stops publishing/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Publish", exact: true })).toBeDisabled();

  // Its notes reworded: its steps are still the soak's, so it publishes as an edit of the soak's notes.
  await inspector(page).getByRole("tab", { name: "Whole Profile" }).click();
  await inspector(page).getByLabel("Notes", { exact: true }).fill("Reworded in a Draft");
  await expect(page.getByText("saving…")).toHaveCount(0);
  await expect(page.getByText("Will publish as an edit of Text Soak's notes")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Checks: Nothing stops publishing/ })).toBeVisible();

  await page.getByRole("button", { name: "Publish", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Publish the Draft" });
  await expect(dialog.getByText(/^Edits Text Soak's notes, as its page does/)).toBeVisible();
  const changed = dialog.getByRole("region", { name: "What changed" });
  await expect(changed.getByRole("row", { name: /Notes/ })).toContainText("First notes");
  await expect(changed.getByRole("row", { name: /Notes/ })).toContainText("Reworded in a Draft");
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Publish", exact: true }).click();

  // The soak's own page, at the Profile's address, saying what changed; still shown at the Lab, with its Recipe.
  await expect(page).toHaveURL(PROFILE_PAGE);
  await expect(page.getByRole("status").filter({ hasText: "Its notes changed." })).toBeVisible();
  await expect(page.getByRole("region", { name: "Recipes on this version" })).toContainText("Text Espresso");
  await expect.poll(() => (tablet.profiles().find((record) => record.id === soakId)?.profile as Fields | undefined)?.notes, { timeout: 15_000 }).toBe("Reworded in a Draft");
});

test("publishes a Draft that changes only the notes, whose Profile gained a version while its page is open, as a return to the version it has the steps of", async ({ page }) => {
  const lab = await createLocation(page, "Returning lab");
  const tablet = await tabletAt(page, server, "Returning lab group", lab, "58058", { "/beans": [], "/bean-batches": [], "/grinders": [], "/profiles": [classicRecord], ...NO_DYE2_LISTS });
  const soakId = String((await tablet.addProfile({ ...soak("Returning Soak"), target_weight: 49, notes: "First notes" })).id);
  await expect.poll(async () => ((await (await page.request.get(`/api/profiles/${encodeURIComponent(soakId)}`)).json()) as { profile?: { profileId: string | null } }).profile?.profileId ?? null).not.toBeNull();
  const made = await page.request.post("/api/recipes", { data: { locationId: lab.id, slot: 1, content: { name: "Returning Espresso", profileId: soakId } } });
  expect(made.status(), await made.text()).toBe(201);

  await page.goto(`/library/profiles/${encodeURIComponent(soakId)}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page).toHaveURL(/\/library\/drafts\//);
  await inspector(page).getByRole("tab", { name: "Whole Profile" }).click();
  await inspector(page).getByLabel("Notes", { exact: true }).fill("Reworded in a Draft");
  await expect(page.getByText("saving…")).toHaveCount(0);
  await expect(page.getByText("Will publish as an edit of Returning Soak's notes")).toBeVisible();
  // Someone else publishes a newer version meanwhile, so the Draft's steps are no longer the current version's.
  await publishVersion(page, soakId, 50);

  // The dialog reads the Draft again as it opens: publishing it returns to Version 1, everywhere, rather than editing the notes.
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Publish the Draft" });
  await expect(dialog).toHaveAccessibleDescription(/so publishing returns the Profile to Version 1\./);
  await expect(dialog).not.toHaveAccessibleDescription(/^Edits/);
  await expect(dialog.getByRole("list", { name: "Locations showing it" }).getByRole("listitem")).toHaveText(["Returning lab"]);
  await expect(dialog.getByRole("list", { name: "Recipes that follow" }).getByRole("listitem")).toHaveText([/^Returning EspressoReturning lab, slot 1/]);
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Publish", exact: true }).click();

  await expect(page).toHaveURL(PROFILE_PAGE);
  await expect(page.getByRole("status").filter({ hasText: "The Profile returned to Version 1, which is its current version again." })).toContainText("Shown at Returning lab.");
  const history = await versionHistory(page);
  await expect(history).toHaveCount(2);
  await expect(history.first()).toContainText("Returned to Version 1");
  await expect(page.getByRole("region", { name: "Versions" }).getByRole("listitem").filter({ hasText: /^Version 1/ })).toContainText("current");
});

test("checks a Draft made a separate Profile while its page is open as one, not as an edit of the Profile it started from", async ({ page }) => {
  const lab = await createLocation(page, "Switch lab");
  const tablet = await tabletAt(page, server, "Switch lab group", lab, "58054", { "/beans": [], "/bean-batches": [], "/grinders": [], "/profiles": [classicRecord], ...NO_DYE2_LISTS });
  const soakId = String((await tablet.addProfile({ ...soak("Switch Soak"), target_weight: 46, notes: "First notes" })).id);
  await expect.poll(async () => (await page.request.get(`/api/profiles/${encodeURIComponent(soakId)}`)).status()).toBe(200);

  await page.goto(`/library/profiles/${encodeURIComponent(soakId)}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page).toHaveURL(/\/library\/drafts\//);
  const draftPath = `/api/drafts/${page.url().split("/").pop()}`;
  await inspector(page).getByRole("tab", { name: "Whole Profile" }).click();
  await inspector(page).getByLabel("Notes", { exact: true }).fill("Reworded in a Draft");
  await expect(page.getByText("saving…")).toHaveCount(0);
  await expect(page.getByText("Will publish as an edit of Switch Soak's notes")).toBeVisible();

  // Made a separate Profile elsewhere, as by an assistant; the page learns of it from its next save's answer.
  const { draft } = (await (await page.request.get(draftPath)).json()) as { draft: { saves: number } };
  const switched = await page.request.put(draftPath, { data: { publishesAs: "separate", saves: draft.saves } });
  expect(switched.status(), await switched.text()).toBe(200);
  await inspector(page).getByLabel("Notes", { exact: true }).fill("Reworded again");
  await expect(page.getByText("saving…")).toHaveCount(0);
  await expect(page.getByText("Will publish as a new Profile, a copy of Switch Soak")).toBeVisible();
  // A separate Profile needs steps of its own.
  await expect(page.getByRole("button", { name: /^Checks: 1 thing stops publishing/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Publish", exact: true })).toBeDisabled();
});
