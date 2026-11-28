// Records what Streamline's profile editor and profile list do to Decaid's
// profiles, as README.md describes: drives Streamline's own pages in headless
// Chromium, tapping what a barista taps, and keeps Decaid's whole profile
// list, hidden and deleted records included, before and after each step,
// with every request the page sent to Decaid's profiles routes and what
// Decaid answered. Run it once, from the repository root, against a Decaid
// whose data is new, at localhost:8080 (Streamline names no other port),
// with Streamline's files at the tag served at SKIN:
//
//   node server/test/fixtures/decaid/streamline-profiles-v0.2.31/record.mjs <output file>
//
// It reads SKIN from the environment for another address. Its pages reach no
// address but Decaid's and SKIN's.
import fs from "node:fs";
import { chromium } from "@playwright/test";

const DECAID = "http://localhost:8080";
const SKIN = process.env.SKIN ?? "http://localhost:13999";
/** The bundled Profile the run saves over, by its title. */
const BUNDLED = "80's Espresso";
/** Time for Streamline to finish what a tap began, and a margin. */
const SETTLE_MS = 2500;
const LOCAL = /^(https?|wss?):\/\/(localhost|127\.0\.0\.1)(:\d+)?\//;
const log = (message) => console.log(new Date().toISOString(), message);

const out = process.argv[2];
if (!out) throw new Error("Usage: record.mjs <output file>");

async function api(method, route, body) {
  const response = await fetch(`${DECAID}/api/v1${route}`, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: response.status, body: parsed };
}

/** Decaid's whole profile list, as the plugin reads it. */
const profiles = async () => (await api("GET", "/profiles?includeHidden=true")).body;

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
await context.addInitScript(() => localStorage.setItem("streamlineHelpHidden", "1"));
const page = await context.newPage();
page.on("dialog", (dialog) => dialog.accept());
page.on("pageerror", (error) => log(`page error: ${error.message}`));

/** The exchanges of the step under way, each with when it was sent and answered, in ms from the step's start. */
let exchanges = [];
let began = Date.now();
await context.route((url) => !LOCAL.test(url.href), (route) => route.abort());
await context.route(/\/api\/v1\/profiles/, async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const path = url.pathname.replace(/^\/api\/v1/, "") + url.search;
  // Of the reads, only a profile's lineage, which Reset's picker lists, is kept.
  if (request.method() === "GET" && !/\/lineage$/.test(url.pathname)) return route.continue();
  const sentAt = Date.now() - began;
  const response = await route.fetch();
  const text = await response.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {}
  const sent = request.postData();
  exchanges.push({
    sentAt,
    answeredAt: Date.now() - began,
    request: { method: request.method(), path, ...(sent === null ? {} : { body: JSON.parse(sent) }) },
    response: { status: response.status(), body },
  });
  await route.fulfill({ response, body: text });
});

/** One step: the list before, what `act` made the page send, and the list once it settled. */
async function step(steps, name, act) {
  log(name);
  const before = await profiles();
  exchanges = [];
  began = Date.now();
  await act();
  await page.waitForTimeout(SETTLE_MS);
  steps[name] = { before, exchanges, after: await profiles() };
  return steps[name];
}

async function openSelector() {
  await page.evaluate(async () => (await import("/src/modules/router.js")).loadPage("src/profiles/profile_selector.html"));
  await page.locator("#profile-list [data-profile-key]").first().waitFor({ timeout: 20_000 });
  await page.waitForTimeout(1500);
}

const row = (id) => page.locator(`#profile-list [data-profile-key="${id}"]`);

/** Opens the profile in Streamline's editor, from its list's EDIT button. */
async function openEditor(id) {
  await openSelector();
  await row(id).click();
  await page.waitForTimeout(400);
  await page.locator("#edit_profile").click();
  await page.locator("#editor-save-btn").waitFor({ timeout: 20_000 });
  await page.waitForTimeout(1500);
}

/** Taps the first step card's + in the editor, which inserts a step after it: a change of what the machine executes. */
async function insertStep() {
  await page.locator('button[aria-label="Insert step after"]').first().click();
  await page.waitForTimeout(800);
}

/** Types a title into the editor's title. */
async function retitle(title) {
  await page.locator("#editor-title-display").click();
  await page.locator("#editor-title-input").fill(title);
  await page.locator("#editor-title-input").press("Enter");
  await page.waitForTimeout(300);
}

/** Picks an entry of the row's menu, which a long press opens on a tablet and a right click here. */
async function menu(id, label) {
  await openSelector();
  await row(id).click({ button: "right" });
  await page.locator(".context-menu__item", { hasText: new RegExp(`^${label}$`) }).click();
}

/** The one record the list gained between two reads of it. */
function gained(before, after) {
  const had = new Set(before.map((record) => record.id));
  const added = after.filter((record) => !had.has(record.id));
  if (added.length !== 1) throw new Error(`Expected one new record, found ${added.length}`);
  return added[0];
}

await api("PUT", "/machine/state/idle");
const info = (await api("GET", "/info")).body;
const version = await (await fetch(`${SKIN}/src/version.js`)).text();
await page.goto(`${SKIN}/`);
await page.locator("#profile-select-btn").waitFor({ timeout: 30_000 });
await page.waitForTimeout(6000);

const bundled = (await profiles()).find((record) => record.isDefault && record.profile.title === BUNDLED);
const steps = {};

// A save over one of Decaid's bundled Profiles: SAVE, with a step inserted.
let taken = await step(steps, "saveOverBundled", async () => {
  await openEditor(bundled.id);
  await insertStep();
  await page.locator("#editor-save-btn").click();
});
const first = gained(taken.before, taken.after);

// Save over a user's Profile, twice: SAVE, with a step inserted.
taken = await step(steps, "save", async () => {
  await openEditor(first.id);
  await insertStep();
  await page.locator("#editor-save-btn").click();
});
const second = gained(taken.before, taken.after);
taken = await step(steps, "saveAgain", async () => {
  await openEditor(second.id);
  await insertStep();
  await page.locator("#editor-save-btn").click();
});
const third = gained(taken.before, taken.after);

// Save As New: a new title typed and a step inserted, then SAVE AS NEW.
taken = await step(steps, "saveAsNew", async () => {
  await openEditor(third.id);
  await retitle("Fixture Save As New");
  await insertStep();
  await page.locator("#editor-save-as-btn").click();
});
const copy = gained(taken.before, taken.after);

// Duplicate, from the row's menu, which keeps a draft in Streamline alone; then the draft edited and saved.
await step(steps, "duplicate", async () => {
  await menu(third.id, "Duplicate");
});
const draftId = await page.evaluate(async (title) => {
  const { availableProfiles } = await import("/src/modules/profileManager.js");
  return Object.values(availableProfiles).find((record) => record.isDraft && record.profile.title.startsWith(title))?.id ?? null;
}, BUNDLED);
if (!draftId) throw new Error("Duplicate made no draft");
await step(steps, "duplicateEdited", async () => {
  await openEditor(draftId);
  await insertStep();
  await insertStep();
  await page.locator("#editor-save-btn").click();
});

// Reset: the list's RESET on the Profile saved twice, the version before it picked, and confirmed.
await step(steps, "reset", async () => {
  await openSelector();
  await row(third.id).click();
  await page.waitForTimeout(400);
  await page.locator("#reset_btn").click();
  await page.locator(".pe-history-dialog [role=option]").first().waitFor({ timeout: 10_000 });
  await page.locator(".pe-history-dialog [role=option]").first().click();
  await page.locator(".pe-history-dialog button", { hasText: /^Confirm$/ }).click();
  await page.locator("#reset-profile-confirm").click();
});

// Hide, from the row's menu, and the list's delete: each on a current version, alone.
await step(steps, "hide", async () => {
  await menu(second.id, "Hide");
});
await step(steps, "delete", async () => {
  await openSelector();
  await row(copy.id).click();
  await page.waitForTimeout(400);
  await page.locator("#delete_profile").click();
});

await browser.close();

/**
 * The file made smaller. Of Decaid's bundled records, only those a step
 * changed or a record names as its parent are kept, the rest counted in
 * `bundledLeftOut`, as no step changed one of them. And each record's
 * `profile`, in a list or an answer, is `{"$profile": "<id>"}`, one copy of
 * each kept in `profiles` by the record's id, as no step changes the profile
 * a record holds.
 */
const named = new Set([bundled.id]);
const lists = Object.values(steps).flatMap((each) => [each.before, each.after]);
const firstList = new Map(lists[0].map((record) => [record.id, JSON.stringify(record)]));
for (const list of lists) {
  for (const record of list) {
    if (record.isDefault && firstList.get(record.id) !== JSON.stringify(record)) named.add(record.id);
    if (!record.isDefault && typeof record.parentId === "string") named.add(record.parentId);
  }
}
const copies = {};
const compact = (record) => {
  if (record === null || typeof record !== "object" || typeof record.id !== "string" || record.profile === null || typeof record.profile !== "object") return record;
  const text = JSON.stringify(record.profile);
  if (copies[record.id] !== undefined && JSON.stringify(copies[record.id]) !== text) throw new Error(`The profile of ${record.id} changed`);
  copies[record.id] = record.profile;
  return { ...record, profile: { $profile: record.id } };
};
const kept = (list) => list.filter((record) => !record.isDefault || named.has(record.id)).map(compact);
const leftOut = lists[0].filter((record) => record.isDefault && !named.has(record.id)).length;
for (const each of Object.values(steps)) {
  each.before = kept(each.before);
  each.after = kept(each.after);
  for (const exchange of each.exchanges) {
    const { body } = exchange.response;
    exchange.response.body = Array.isArray(body) ? body.map(compact) : compact(body);
  }
}
fs.writeFileSync(
  out,
  JSON.stringify({ decaid: info.fullVersion, streamline: /APP_VERSION = '([^']+)'/.exec(version)?.[1] ?? null, bundledLeftOut: leftOut, profiles: copies, steps }, null, 2) + "\n",
);
log(`wrote ${out}`);
