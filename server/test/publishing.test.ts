import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { GLOBAL_ID_KEY, type Profile, profileId, readProfile } from "@decent-sync/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AdminApi, type CreatedMachine, type LocationView, acceptInvite, admin, signIn } from "./support/admin-api.js";
import { ASSISTANT_ENV, Assistant, type TestApp, serveTestApp } from "./support/assistants.js";
import { LoadedTablets, emptyLibrary } from "./support/loaded-tablets.js";
import { SimulatedDye2, dye2List, dye2Migrated, selectRecipeInDye2 } from "./support/simulated-dye2.js";
import { type SimulatedTablet, derivedProfile } from "./support/simulated-tablet.js";
import { type TestServer, startTestServer } from "./support/test-server.js";

// Seam 2 for #580 and #736: publishing a Draft, returning to an earlier
// Profile Version, and attaching a Profile to another, through the REST API
// and the MCP endpoint, with a real server, a second instance sharing its
// PostgreSQL, and simulated tablets at two Locations: a cafe's, running DYE2,
// with a Profile of its own and a Recipe on it loaded, and a roastery's,
// which shows that Profile too. A new version takes the current one's place
// at every Location showing the Profile, with every Recipe on it, and the
// Profile's history says so (ADR-0038); a Draft that fell behind publishes
// on top; one with an earlier version's steps is a return; returning creates
// nothing and brings back the steps alone; attaching makes two Profiles one;
// the refusals, for a Machine that can't run the version and for Staff who
// don't work at every Location showing the Profile; two publishes at once
// through two instances; a separate Profile, which chooses its Locations; a
// tablet answering under another id; a tablet off when a Profile is published
// to its Location. A new version that changes only the title, author or
// notes of its Profile is an edit of them instead (#667). Serials are made
// up, from 58001.

type Fields = Record<string, unknown>;

interface Place {
  id: string;
  name: string;
}

interface RecipeRef {
  id: string;
  name: string | null;
  location: Place;
}

interface Published {
  profile: { id: string; title: string | null };
  profileId: string | null;
  version: number | null;
  as: "version" | "return" | "attached" | null;
  replaced: { id: string; title: string | null } | null;
  shownAt: Place[];
  hiddenAt: Place[];
  keptAt: unknown[];
  moved: RecipeRef[];
  forked: unknown[];
  edited: string[] | null;
}

interface Numbered {
  id: string;
  number: number | null;
}

interface Draft {
  id: string;
  saves: number;
  profile: Profile;
  profileId: string;
  publishesAs: "version" | "separate";
  newer: { id: string; title: string | null; savedAt: string }[];
  checks: { blocking: { code: string; message: string }[] };
  editsText: string[] | null;
  versionOf: { id: string; text: { title: string; author: string; notes: string } } | null;
  over: { profileId: string | null; current: Numbered & { title: string | null }; startedFrom: Numbered; behind: boolean; returnsTo: Numbered | null; changesText: string[] } | null;
}

interface ProfileView {
  id: string;
  profileId: string | null;
  title: string | null;
  content: Fields;
  archived: boolean;
  locations: { location: { id: string; name: string }; shown: boolean }[];
  refusedOn: { machine: { id: string; name: string }; error: string; refusedAt: string }[];
}

interface Versions {
  profile: { profileId: string | null; currentVersionId: string };
  versions: { id: string; number: number | null; current: boolean; title: string | null; parentId: string | null }[];
  history: {
    version: Numbered;
    as: "version" | "return" | "attached";
    at: string;
    by: { account: { id: string } | null; machine: unknown; connectedApp: unknown };
    replaced: Numbered | null;
    madeFrom: Numbered | null;
    attachedFrom: { profileId: string; title: string | null } | null;
  }[];
}

const env = { ...ASSISTANT_ENV, SYNC_HELLO_TIMEOUT_SECONDS: "2", SYNC_HEARTBEAT_SECONDS: "1" };

/** Classic Italian espresso, which Decaid bundles, by the id Decaid gives it. */
const CLASSIC = "profile:39e939592679fb194706";
const bundled = (JSON.parse(fs.readFileSync(new URL("./fixtures/decaid/profile-ids-v0.9.2/profile-ids.json", import.meta.url), "utf8")) as { bundled: Fields[] }).bundled;
const classicRecord = bundled.find((record) => record.id === CLASSIC)!;
const classic = readProfile(classicRecord.profile).profile!;

/** Classic Italian's steps with its last pressure step at `pressure`, titled. */
function soak(title: string, pressure: number): Profile {
  const last = classic.steps.map((step) => step.pump).lastIndexOf("pressure");
  return { ...classic, title, author: "Lab", notes: "", steps: classic.steps.map((step, index) => (index === last ? { ...step, pressure } : step)) };
}

/** Classic Italian's steps with its first asking for 17.93 ml/s, which a Bengle runs and a DE1 can't, and its last pressure step at `pressure`, titled. */
function fast(title: string, pressure: number): Profile {
  const profile = soak(title, pressure);
  return { ...profile, steps: profile.steps.map((step, index) => (index === 0 ? { ...step, pump: "flow" as const, flow: 17.93 } : step)) };
}

/** The cafe's own Profile, which its tablet brings. */
const cafeProfile = soak("Publish soak", 8);
const CAFE_SOAK = profileId(cafeProfile);

/** Waits, in a hook, where expect.poll can't, until `ready` holds: up to 30 s. */
async function until(what: string, ready: () => Promise<boolean> | boolean): Promise<void> {
  for (let waited = 0; waited < 30_000; waited += 100) {
    if (await ready()) return;
    await delay(100);
  }
  throw new Error(`${what} never happened`);
}

describe("Publishing a Draft, returning to an earlier version, and attaching a Profile", { timeout: 120_000 }, () => {
  let server: TestServer;
  let other: TestServer;
  let api: AdminApi;
  let otherApi: AdminApi;
  let staff: AdminApi;
  let bothStaff: AdminApi;
  let viewer: AdminApi;
  let adminId: string;
  let cafe: LocationView;
  let roastery: LocationView;
  let bar: LocationView;
  let cafeMachine: CreatedMachine;
  let roasteryMachine: CreatedMachine;
  let cafeTablet: SimulatedTablet;
  let roasteryTablet: SimulatedTablet;
  let app: TestApp;
  let assistant: Assistant;
  let staffAssistant: Assistant;
  const tablets = new LoadedTablets();
  /** The Recipes on the cafe's Profile: the cafe's espresso, loaded on its Machine with a Reference Shot, its ristretto, and one Archived; and the roastery's. */
  const recipes = { espresso: "", ristretto: "", retired: "", roast: "" };
  const SHOT = "publish-reference-shot";
  /** The cafe's Profile's own id, which stays as it gains versions. */
  let soakId = "";

  const path = (id: string, rest = "") => `/profiles/${encodeURIComponent(id)}${rest}`;
  const profile = async (id: string, as: AdminApi = api) => (await as.get<{ profile: ProfileView }>(path(id))).profile;
  const shownAt = async (id: string) => (await profile(id)).locations.filter((here) => here.shown).map((here) => here.location.name).sort();
  const versionsOf = (id: string, as: AdminApi = api) => as.get<Versions>(path(id, "/versions"));
  const currentOf = async (id: string) => (await versionsOf(id)).profile.currentVersionId;
  const recipe = async (id: string) => (await api.get<{ recipe: { content: Fields; referenceShot: { id: string } | null } }>(`/recipes/${id}`)).recipe;
  const named = async () => Object.fromEntries(await Promise.all(Object.entries(recipes).map(async ([key, id]) => [key, (await recipe(id)).content.profileId] as const)));
  const start = async (body: Fields, as: AdminApi = api) => (await as.send<{ draft: Draft }>("POST", "/drafts", body, 201)).draft;
  const save = async (draft: Draft, changed: Profile, as: AdminApi = api) => (await as.send<{ draft: Draft }>("PUT", `/drafts/${draft.id}`, { profile: changed, saves: draft.saves }, 200)).draft;
  const publish = async (draft: Draft, body: Fields = {}, as: AdminApi = api) =>
    (await as.send<{ published: Published }>("POST", `/drafts/${draft.id}/publish`, { saves: draft.saves, ...body }, 200)).published;
  /** A Draft of the cafe's Profile, from its current version, with its last pressure step at `pressure`. */
  const changed = async (pressure: number, as: AdminApi = api, title?: string) => {
    const draft = await start({ profileId: soakId, as: "version" }, as);
    return save(draft, { ...soak(title ?? draft.profile.title, pressure), author: draft.profile.author, notes: draft.profile.notes }, as);
  };
  const refusal = async (as: AdminApi, method: string, route: string, body: unknown, status: number) => {
    const response = await as.call(method, route, body);
    expect(response.status, `${method} ${route}`).toBe(status);
    return (await response.json()) as { message: unknown; checks?: { code: string }[]; locations?: Place[]; machines?: { name: string }[] };
  };
  const both = () => [
    { id: cafe.id, name: "Publish cafe" },
    { id: roastery.id, name: "Publish roastery" },
  ];
  /** The tablet's record of the Profile, if it holds one. */
  const held = (tablet: SimulatedTablet, id: string) => tablet.profiles().find((record) => record.id === id);
  const loadedOn = async () => (await api.get<{ machine: { loadedRecipe: { recipe: { id: string } } | null } }>(`/machines/${cafeMachine.machine.id}`)).machine.loadedRecipe?.recipe.id ?? null;
  /** The pressure of the last pressure step of the cafe Machine's Workflow's profile. */
  const workflowPressure = () => {
    const steps = ((cafeTablet.workflow().profile as Fields | undefined)?.steps ?? []) as Fields[];
    return steps.filter((step) => step.pump === "pressure").at(-1)?.pressure;
  };
  /** The entries of the Recipe's history that set its Profile. */
  const editsOf = async (id: string) =>
    (await api.get<{ versions: { fields: Fields }[] }>(`/recipes/${id}/history`)).versions.filter((version) => version.fields.profileId !== undefined).map((version) => version.fields.profileId);
  const profileCount = async () => (await api.get<{ profiles: unknown[] }>("/profiles")).profiles.length;
  /** The tablet's record of the Profile's title, author and notes, if it holds one. */
  const textOn = (tablet: SimulatedTablet, id: string) => {
    const record = tablet.profiles().find((each) => each.id === id)?.profile as Fields | undefined;
    return record && { title: record.title, author: record.author, notes: record.notes };
  };
  /** A Profile the cafe's tablet saves, by a barista, once the Library has it in a Profile of its own. */
  async function savedOnCafeTablet(title: string, pressure: number): Promise<string> {
    const record = await cafeTablet.addProfile({ ...derivedProfile(title, pressure), author: "Lab", notes: "First notes" });
    await expect.poll(async () => (await api.call("GET", path(String(record.id)))).status, { timeout: 15_000 }).toBe(200);
    await expect.poll(async () => (await profile(String(record.id))).profileId, { timeout: 15_000 }).not.toBeNull();
    return String(record.id);
  }

  beforeAll(async () => {
    server = await startTestServer({ env });
    other = await startTestServer({ env, sharing: server });
    api = await AdminApi.setUp(server.url);
    otherApi = api.at(other.url);
    adminId = (await api.get<{ account: { id: string } }>("/session")).account.id;
    cafe = await api.createLocation("Publish cafe", "America/Chicago");
    roastery = await api.createLocation("Publish roastery", "America/Chicago");
    bar = await api.createLocation("Publish bar", "America/Chicago");
    cafeMachine = await api.createMachine("Publish cafe 1", cafe.id);
    roasteryMachine = await api.createMachine("Publish roastery 1", roastery.id);
    // The bar's Machine is a Bengle, so the account's Drafts are held to a Bengle's ranges, which a DE1 can't all run.
    const bengle = await api.createMachine("Publish bar 1", bar.id);
    const database = await server.connectDatabase();
    try {
      await database.query("UPDATE machines SET model = 'Bengle' WHERE id = $1", [bengle.machine.id]);
    } finally {
      await database.end();
    }
    const own = { ...classicRecord, id: CAFE_SOAK, profile: cafeProfile, isDefault: false };
    cafeTablet = tablets.syncing(cafeMachine, server, { api: { ...emptyLibrary("58001"), ...dye2Migrated(), "/profiles": [classicRecord, own] }, dye2: new SimulatedDye2() });
    roasteryTablet = tablets.syncing(roasteryMachine, other, { api: emptyLibrary("58002") });
    await api.waitForOnline(cafeMachine, roasteryMachine);
    await until("the cafe's Profile joining the Library, in a Profile", async () => (await api.call("GET", path(CAFE_SOAK))).status === 200 && (await profile(CAFE_SOAK)).profileId !== null);
    soakId = (await profile(CAFE_SOAK)).profileId!;

    // The Recipes on it: the cafe's, the espresso with a Reference Shot pulled there and one Archived, and the roastery's, which shows the Profile there too.
    for (const [key, name, at, slot] of [
      ["espresso", "Publish Espresso", cafe, 1],
      ["ristretto", "Publish Ristretto", cafe, 2],
      ["retired", "Publish Retired", cafe, 3],
      ["roast", "Publish Roast", roastery, 1],
    ] as const) {
      recipes[key] = (await api.send<{ recipe: { id: string } }>("POST", "/recipes", { locationId: at.id, slot, content: { name, profileId: CAFE_SOAK } }, 201)).recipe.id;
    }
    await api.send("PUT", `/recipes/${recipes.retired}/archived`, { archived: true }, 200);
    const recorded = JSON.parse(fs.readFileSync(new URL("./fixtures/decaid/simulated-shots-v0.9.2/classic-italian.json", import.meta.url), "utf8")) as Fields;
    const workflow = recorded.workflow as Fields;
    cafeTablet.pullShot({ ...recorded, id: SHOT, workflow: { ...workflow, profile: cafeProfile, machine: { ...(workflow.machine as Fields), serialNumber: "58001" } } });
    await until("the Shot", async () => (await api.call("GET", `/shots/${SHOT}`)).status === 200);
    await api.send("PUT", `/recipes/${recipes.espresso}/reference-shot`, { shotId: SHOT }, 200);

    // The cafe's Machine loads the espresso from DYE2's Select Recipe page.
    const inList = () => (dye2List(cafeTablet, "recipes") as Fields[] | undefined)?.find((record) => record[GLOBAL_ID_KEY] === recipes.espresso);
    await until("the espresso on the cafe's tablet", () => inList() !== undefined);
    cafeTablet.connectMachine();
    await selectRecipeInDye2(cafeTablet, String(inList()!.id));
    await until("the espresso loaded", async () => (await loadedOn()) === recipes.espresso);
    await until("the Profile on the roastery's tablet", () => held(roasteryTablet, CAFE_SOAK)?.visibility === "visible");

    const { link: staffLink } = await api.invite("publish-staff@example.com", "staff", [roastery.id]);
    const staffCookie = await acceptInvite(server.url, staffLink, { name: "Publish Staff", password: "publish staff password" });
    staff = AdminApi.signedInAs(server.url, staffCookie);
    const { link: bothLink } = await api.invite("publish-both@example.com", "staff", [cafe.id, roastery.id]);
    bothStaff = AdminApi.signedInAs(server.url, await acceptInvite(server.url, bothLink, { name: "Publish Both", password: "publish both password" }));
    const { link } = await api.invite("publish-viewer@example.com", "viewer");
    viewer = AdminApi.signedInAs(server.url, await acceptInvite(server.url, link, { name: "Publish Viewer", password: "publish viewer password" }));
    app = await serveTestApp();
    assistant = await Assistant.connect(server.url, app, await signIn(server.url, admin));
    staffAssistant = await Assistant.connect(server.url, app, staffCookie);
  });
  afterAll(async () => {
    await tablets.unloadAll();
    await assistant?.close();
    await staffAssistant?.close();
    await app?.close();
    await server?.stop();
  });

  /** The versions the tests publish of the cafe's Profile, by Decaid's id. */
  const second = profileId(soak("Publish soak", 7.5));
  const third = profileId(soak("Publish soak", 7.2));

  it("publishes a new version as the Profile's current version everywhere: shown wherever the Profile is, the old one hidden there, every Recipe following with no entry in its history, and a Machine with one loaded taking the steps", async () => {
    const count = await profileCount();
    const draft = await changed(7.5);
    expect(draft).toMatchObject({ newer: [], over: { profileId: soakId, current: { id: CAFE_SOAK, number: 1 }, startedFrom: { id: CAFE_SOAK, number: 1 }, behind: false, returnsTo: null, changesText: [] } });
    // The Locations and Recipes the release before asked for are accepted and ignored: it reaches the roastery and the ristretto all the same.
    const published = await publish(draft, { locations: [cafe.id], recipes: [recipes.espresso] });
    const place = (location: LocationView) => ({ id: location.id, name: location.name });
    expect(published).toEqual({
      profile: { id: second, title: "Publish soak" },
      profileId: soakId,
      version: 2,
      as: "version",
      replaced: { id: CAFE_SOAK, title: "Publish soak" },
      shownAt: both(),
      hiddenAt: both(),
      keptAt: [],
      moved: [
        { id: recipes.espresso, name: "Publish Espresso", location: place(cafe) },
        { id: recipes.ristretto, name: "Publish Ristretto", location: place(cafe) },
        { id: recipes.roast, name: "Publish Roast", location: place(roastery) },
      ],
      forked: [],
      edited: [],
    });
    // The Draft is gone, and the Profile is the one it was, with one row, read through the other instance at once.
    expect((await api.call("GET", `/drafts/${draft.id}`)).status).toBe(404);
    expect(await profileCount()).toBe(count);
    expect(await profile(soakId, otherApi)).toMatchObject({ id: second, profileId: soakId, title: "Publish soak", content: { parentId: CAFE_SOAK, profile: { title: "Publish soak", author: "Lab" } } });
    expect(await shownAt(second)).toEqual(["Publish cafe", "Publish roastery"]);
    expect(await shownAt(CAFE_SOAK)).toEqual([]);

    // Its versions, and its history: the version, when, and the account that published it.
    const read = await versionsOf(soakId, otherApi);
    expect(read.versions).toMatchObject([
      { id: second, number: 2, current: true, parentId: CAFE_SOAK },
      { id: CAFE_SOAK, number: 1, current: false },
    ]);
    expect(read.history).toMatchObject([
      { version: { id: second, number: 2 }, as: "version", at: expect.any(String), by: { account: { id: adminId }, machine: null }, replaced: { id: CAFE_SOAK, number: 1 }, madeFrom: { id: CAFE_SOAK, number: 1 }, attachedFrom: null },
    ]);

    // Every Recipe on the Profile names it, the Archived one too, and none's history gained an entry; the espresso keeps its Reference Shot.
    expect(await named()).toEqual({ espresso: second, ristretto: second, retired: second, roast: second });
    for (const id of Object.values(recipes)) expect(await editsOf(id)).toEqual([CAFE_SOAK]);
    expect((await recipe(recipes.espresso)).referenceShot?.id).toBe(SHOT);

    // Each Location's tablet holds it, saved from the one before, which is hidden there; and the cafe's Machine, with the espresso loaded, runs it.
    for (const tablet of [cafeTablet, roasteryTablet]) {
      await expect.poll(() => held(tablet, second), { timeout: 15_000 }).toMatchObject({ parentId: CAFE_SOAK, visibility: "visible" });
      await expect.poll(() => held(tablet, CAFE_SOAK)?.visibility, { timeout: 15_000 }).toBe("hidden");
    }
    await expect.poll(workflowPressure, { timeout: 15_000 }).toBe(7.5);
    expect(await loadedOn()).toBe(recipes.espresso);
  });

  it("keeps the Profile's title, author and notes on a new version, and edits those the Draft changed in the same publish", async () => {
    // A Draft that changes the steps and the title and notes: one new version, and one edit of the title and notes.
    const draft = await start({ profileId: soakId, as: "version" });
    const retitled = await save(draft, { ...soak("Publish soak house", 7.2), notes: "House notes" });
    expect(retitled).toMatchObject({ editsText: null, over: { changesText: ["title", "notes"], behind: false }, checks: { blocking: [] } });
    const published = await publish(retitled);
    expect(published).toMatchObject({ profile: { id: third, title: "Publish soak house" }, profileId: soakId, version: 3, as: "version", replaced: { id: second }, edited: ["title", "notes"] });
    expect((await profile(soakId)).content.profile).toMatchObject({ title: "Publish soak house", author: "Lab", notes: "House notes" });
    // The edit is in the history of the version that held them then, by the account, as an edit on the Profile's page is.
    const edits = (await api.get<{ versions: { fields: Fields; source: { account: { id: string } | null } }[] }>(path(second, "/history"))).versions;
    expect(edits.find((version) => version.fields.title !== undefined)).toMatchObject({ fields: { title: "Publish soak house", notes: "House notes" }, source: { account: { id: adminId } } });
    await expect.poll(() => textOn(cafeTablet, third), { timeout: 15_000 }).toEqual({ title: "Publish soak house", author: "Lab", notes: "House notes" });
    await expect.poll(workflowPressure, { timeout: 15_000 }).toBe(7.2);

    // A title another Profile has is refused, as its checks say, and leaves everything as it was.
    const taken = await savedOnCafeTablet("Publish taken", 9.55);
    const asTaken = await changed(7.15, api, "publish TAKEN ");
    expect(asTaken.checks.blocking).toEqual([{ code: "titleInUse", step: null, path: "title", message: 'A Profile in the Library is titled "Publish taken" already.' }]);
    expect((await refusal(api, "POST", `/drafts/${asTaken.id}/publish`, { saves: asTaken.saves }, 409)).checks?.map((check) => check.code)).toEqual(["titleInUse"]);
    expect(await currentOf(soakId)).toBe(third);
    expect(taken).not.toBe(third);
  });

  it("publishes a Draft that fell behind as the next version on top of the current one, after saying so, and forks nothing", async () => {
    const count = await profileCount();
    const behind = await start({ profileId: soakId, as: "version" });
    // Someone else publishes a newer version meanwhile, through the other instance.
    const fourth = (await publish(await changed(7.1, otherApi), {}, otherApi)).profile.id;
    const read = (await api.get<{ draft: Draft }>(`/drafts/${behind.id}`)).draft;
    expect(read).toMatchObject({
      over: { current: { id: fourth, number: 4 }, startedFrom: { id: third, number: 3 }, behind: true },
      newer: [{ id: fourth, title: "Publish soak house", savedAt: expect.any(String) }],
    });
    const published = await publish(await save(read, { ...read.profile, steps: soak("x", 6.9).steps }));
    expect(published).toMatchObject({ profileId: soakId, version: 5, as: "version", replaced: { id: fourth }, shownAt: both(), forked: [] });
    // One Profile still, one line of history, which says which version it was made from.
    expect(await profileCount()).toBe(count);
    expect((await profile(published.profile.id)).content.parentId).toBe(third);
    const { versions, history } = await versionsOf(soakId);
    expect(versions.map((version) => [version.number, version.current])).toEqual([[5, true], [4, false], [3, false], [2, false], [1, false]]);
    expect(history[0]).toMatchObject({ version: { number: 5 }, as: "version", replaced: { id: fourth, number: 4 }, madeFrom: { id: third, number: 3 } });
    expect(await named()).toEqual({ espresso: published.profile.id, ristretto: published.profile.id, retired: published.profile.id, roast: published.profile.id });
  });

  it("starts a Draft from any version in the history, with that version's steps and the Profile's title, author and notes", async () => {
    const draft = await start({ profileId: second, as: "version" });
    expect(draft.profile).toEqual({ ...soak("Publish soak house", 7.5), notes: "House notes" });
    expect(draft).toMatchObject({ profileId: second, over: { profileId: soakId, startedFrom: { id: second, number: 2 }, current: { number: 5 }, behind: true, returnsTo: { id: second, number: 2 }, changesText: [] } });
    await api.send("DELETE", `/drafts/${draft.id}`, undefined, 204);
  });

  it("publishes a Draft with the steps of an earlier version of its own Profile as a return to it, and refuses one with the steps of another Profile's version, naming that Profile", async () => {
    const before = (await versionsOf(soakId)).versions.length;
    const draft = await changed(8);
    expect(draft).toMatchObject({ profileId: CAFE_SOAK, over: { returnsTo: { id: CAFE_SOAK, number: 1 } }, checks: { blocking: [] } });
    const published = await publish(draft);
    expect(published).toMatchObject({ profile: { id: CAFE_SOAK, title: "Publish soak house" }, profileId: soakId, version: 1, as: "return", shownAt: both(), edited: [] });
    const { versions, history } = await versionsOf(soakId);
    expect(versions).toHaveLength(before);
    expect(history[0]).toMatchObject({ version: { id: CAFE_SOAK, number: 1 }, as: "return", by: { account: { id: adminId } }, madeFrom: null });
    await expect.poll(workflowPressure, { timeout: 15_000 }).toBe(8);

    // Another Profile's steps, its current version's or an earlier one's, whatever the title.
    const stray = await savedOnCafeTablet("Publish stranger", 9.65);
    const strayDraft = await start({ profileId: stray, as: "version" });
    const strayNext = (await publish(await save(strayDraft, { ...strayDraft.profile, steps: soak("x", 4.4).steps }))).profile.id;
    for (const [steps, title] of [
      [(await profile(strayNext)).content.profile, "Publish stranger"],
      [(await profile(stray)).content.profile, "Publish stranger"],
    ] as const) {
      const asStray = await save(await start({ profileId: soakId, as: "version" }), { ...(steps as Profile), title: "Publish soak house" });
      expect(asStray.over?.returnsTo).toBeNull();
      const refused = await refusal(api, "POST", `/drafts/${asStray.id}/publish`, { saves: asStray.saves }, 409);
      expect(refused.message).toBe(`The Draft can't be published: Its steps are those of "${title}", which the Library has.`);
      expect(refused.checks?.map((check) => check.code)).toEqual(["sameSteps"]);
    }
    expect(await currentOf(soakId)).toBe(CAFE_SOAK);
  });

  it("returns to an earlier version everywhere, with every Recipe, creating nothing and bringing back the steps alone", async () => {
    const count = await profileCount();
    const before = await versionsOf(soakId);
    const returned = (await otherApi.send<{ published: Published }>("POST", path(soakId, "/current"), { version: second }, 200)).published;
    expect(returned).toMatchObject({
      profile: { id: second, title: "Publish soak house" },
      profileId: soakId,
      version: 2,
      as: "return",
      replaced: { id: CAFE_SOAK },
      shownAt: both(),
      hiddenAt: both(),
      keptAt: [],
      forked: [],
      edited: null,
    });
    expect(returned.moved.map((moved) => moved.id).sort()).toEqual([recipes.espresso, recipes.ristretto, recipes.roast].sort());
    expect(await profileCount()).toBe(count);
    const after = await versionsOf(soakId);
    // Nothing is created, and the later versions stay: an entry, and no number.
    expect(after.versions.map((version) => [version.id, version.number, version.current])).toEqual(before.versions.map((version) => [version.id, version.number, version.id === second]));
    expect(after.history).toHaveLength(before.history.length + 1);
    expect(after.history[0]).toMatchObject({ version: { id: second, number: 2 }, as: "return", by: { account: { id: adminId } }, replaced: { id: CAFE_SOAK, number: 1 } });
    expect(await shownAt(second)).toEqual(["Publish cafe", "Publish roastery"]);
    expect(await shownAt(CAFE_SOAK)).toEqual([]);
    expect(await named()).toEqual({ espresso: second, ristretto: second, retired: second, roast: second });
    for (const id of Object.values(recipes)) expect(await editsOf(id)).toEqual([CAFE_SOAK]);

    // It has the Profile's title, author and notes now, not those it had, on the server and on each tablet that holds it.
    expect((await profile(second)).content.profile).toMatchObject({ title: "Publish soak house", author: "Lab", notes: "House notes", steps: soak("x", 7.5).steps });
    for (const tablet of [cafeTablet, roasteryTablet]) {
      await expect.poll(() => held(tablet, second)?.visibility, { timeout: 15_000 }).toBe("visible");
      await expect.poll(() => textOn(tablet, second), { timeout: 15_000 }).toEqual({ title: "Publish soak house", author: "Lab", notes: "House notes" });
      await expect.poll(() => held(tablet, CAFE_SOAK)?.visibility, { timeout: 15_000 }).toBe("hidden");
    }
    await expect.poll(workflowPressure, { timeout: 15_000 }).toBe(7.5);

    // The route the release before used still returns, everywhere, whatever Locations and Recipes it names.
    const again = (await api.send<{ published: Published }>("POST", path(third, "/return"), { from: second, locations: [cafe.id], recipes: [recipes.espresso] }, 200)).published;
    expect(again).toMatchObject({ profile: { id: third }, version: 3, as: "return", shownAt: both() });
    expect(await named()).toEqual({ espresso: third, ristretto: third, retired: third, roast: third });

    // Only to another version of the Profile.
    expect((await refusal(api, "POST", path(soakId, "/current"), { version: third }, 400)).message).toMatch(/at that version already/);
    expect((await refusal(api, "POST", path(soakId, "/current"), { version: CLASSIC }, 409)).message).toMatch(/not a version/);
    expect((await refusal(api, "POST", path(CLASSIC, "/return"), { from: second }, 409)).message).toMatch(/not a version/);
    expect((await refusal(api, "POST", path(soakId, "/current"), { version: "profile:00000000000000000000" }, 404)).message).toBe("No such Profile");
    expect((await refusal(api, "POST", path(soakId, "/current"), {}, 400)).message).toMatch(/version must be/);
    expect(await currentOf(soakId)).toBe(third);
  });

  it("refuses all three, naming the Location and the Machine, while a Machine at a Location showing the Profile can't run the version", async () => {
    // A Profile the Bengle bar runs, whose first version a DE1 can't, and whose second any Machine can.
    const made = await publish(await save(await start({ profileId: CLASSIC, as: "separate" }), fast("Publish fast", 5.3)), { locations: [bar.id] });
    const fastId = made.profileId!;
    const first = made.profile.id;
    const plain = (await publish(await save(await start({ profileId: fastId, as: "version" }), soak("Publish fast", 5.3)))).profile.id;
    await api.send("PUT", path(fastId, `/locations/${cafe.id}`), { shown: true }, 200);
    const state = async () => ({ current: await currentOf(fastId), versions: (await versionsOf(fastId)).versions.length, history: (await versionsOf(fastId)).history.length, shown: await shownAt(plain) });
    const before = await state();
    const cant = /^"Publish fast" can't reach Publish cafe: Publish cafe 1 is a DE1, which can't run /;

    // A return to the version the cafe's DE1 can't run.
    const returning = await refusal(api, "POST", path(fastId, "/current"), { version: first }, 409);
    expect(returning.message).toMatch(cant);
    expect(returning.machines?.map((machine) => machine.name)).toEqual(["Publish cafe 1"]);
    // A new version it can't run, which leaves the Draft, and no version.
    const draft = await save(await start({ profileId: fastId, as: "version" }), fast("Publish fast", 5.5));
    expect((await refusal(api, "POST", `/drafts/${draft.id}/publish`, { saves: draft.saves }, 409)).message).toMatch(cant);
    expect((await api.call("GET", `/drafts/${draft.id}`)).status).toBe(200);
    expect((await api.call("GET", path(profileId(fast("Publish fast", 5.5))))).status).toBe(404);
    // A Profile it can't run, attached to one the cafe shows.
    const faster = (await publish(await save(await start({ profileId: CLASSIC, as: "separate" }), fast("Publish faster", 5.7)), { locations: [bar.id] })).profileId!;
    const attaching = await refusal(api, "POST", path(faster, "/attach"), { to: fastId }, 409);
    expect(attaching.message).toMatch(/^"Publish faster" can't reach Publish cafe: Publish cafe 1 is a DE1/);
    expect((await api.call("GET", path(faster))).status).toBe(200);
    // Through an assistant too.
    const tool = await assistant.client.callTool({ name: "return_to_profile_version", arguments: { profileId: first } });
    expect(tool.isError).toBe(true);
    expect(JSON.stringify(tool.content)).toMatch(/can't reach Publish cafe: Publish cafe 1 is a DE1/);
    expect(await state()).toEqual(before);

    // Once no Location showing it has such a Machine, each goes through.
    await api.send("PUT", path(fastId, `/locations/${cafe.id}`), { shown: false }, 200);
    expect((await api.send<{ published: Published }>("POST", path(fastId, "/current"), { version: first }, 200)).published).toMatchObject({ as: "return", shownAt: [{ id: bar.id, name: "Publish bar" }] });
  });

  it("lets Staff do them only when they work at every Location showing the Profile, naming those they don't, and a Viewer none", async () => {
    const elsewhere = /^Staff .+ only when they work at every Location showing the Profile, and you don't work at Publish cafe: ask an Admin$/;
    // The roastery's Staff: the Profile is shown at the cafe too.
    const draft = await changed(6.7, staff);
    const refused = await refusal(staff, "POST", `/drafts/${draft.id}/publish`, { saves: draft.saves, locations: [roastery.id] }, 403);
    expect(refused.message).toMatch(elsewhere);
    expect(refused.locations).toEqual([{ id: cafe.id, name: "Publish cafe" }]);
    expect((await refusal(staff, "POST", path(soakId, "/current"), { version: second }, 403)).message).toMatch(elsewhere);
    expect((await refusal(staff, "POST", path(second, "/return"), { from: third, locations: [roastery.id] }, 403)).message).toMatch(elsewhere);
    const stray = await savedOnCafeTablet("Publish staff stray", 9.75);
    expect((await refusal(staff, "POST", path(stray, "/attach"), { to: soakId }, 403)).message).toMatch(elsewhere);
    const tool = await staffAssistant.client.callTool({ name: "publish_draft", arguments: { id: draft.id, saves: draft.saves } });
    expect(tool.isError).toBe(true);
    expect(JSON.stringify(tool.content)).toMatch(/you don't work at Publish cafe/);
    expect(await currentOf(soakId)).toBe(third);

    // Staff who work at both may, and so may the roastery's Staff for a Profile shown only there.
    expect(await publish(draft, {}, bothStaff)).toMatchObject({ as: "version", version: 6, shownAt: both() });
    const theirs = await publish(await save(await start({ profileId: CLASSIC, as: "separate" }, staff), soak("Publish by Staff", 5.2), staff), { locations: [roastery.id] }, staff);
    const next = await save(await start({ profileId: theirs.profileId!, as: "version" }, staff), soak("Publish by Staff", 5.25), staff);
    expect(await publish(next, {}, staff)).toMatchObject({ as: "version", version: 2, shownAt: [{ id: roastery.id, name: "Publish roastery" }] });
    expect((await staff.send<{ published: Published }>("POST", path(theirs.profileId!, "/current"), { version: theirs.profile.id }, 200)).published.as).toBe("return");

    // A separate Profile is theirs to show only at their own Locations, as before.
    const separate = await save(await start({ profileId: CLASSIC, as: "separate" }, staff), soak("Publish by Staff too", 5.15), staff);
    expect((await refusal(staff, "POST", `/drafts/${separate.id}/publish`, { saves: separate.saves, locations: [cafe.id, roastery.id] }, 403)).message).toMatch(/only at the Locations they work at/);

    const forViewer = await changed(6.65);
    expect((await refusal(viewer, "POST", `/drafts/${forViewer.id}/publish`, { saves: forViewer.saves }, 403)).message).toBe("A Viewer can't change anything");
    expect((await refusal(viewer, "POST", path(soakId, "/current"), { version: second }, 403)).message).toBe("A Viewer can't change anything");
    expect((await refusal(viewer, "POST", path(stray, "/attach"), { to: soakId }, 403)).message).toBe("A Viewer can't change anything");
    await api.send("DELETE", `/drafts/${forViewer.id}`, undefined, 204);
  });

  it("attaches a Profile to another: its current version that Profile's, its other versions in that history, the Recipes of both on it, and its own row gone", async () => {
    // A Profile of two versions, shown at the cafe with a Recipe on it, as a record the server took as separate.
    const strayFirst = await savedOnCafeTablet("Publish stray", 9.85);
    const strayId = (await profile(strayFirst)).profileId!;
    const strayDraft = await start({ profileId: strayId, as: "version" });
    const strayCurrent = (await publish(await save(strayDraft, { ...strayDraft.profile, steps: soak("x", 4.6).steps }))).profile.id;
    const onStray = (await api.send<{ recipe: { id: string } }>("POST", "/recipes", { locationId: cafe.id, content: { name: "Publish Stray Shot", profileId: strayId } }, 201)).recipe.id;
    const before = await versionsOf(soakId);
    const was = before.profile.currentVersionId;
    const count = await profileCount();

    // Not itself, and neither side one of Decaid's bundled Profiles.
    expect((await refusal(api, "POST", path(strayId, "/attach"), { to: strayCurrent }, 400)).message).toMatch(/can't be attached to itself/);
    expect((await refusal(api, "POST", path(CLASSIC, "/attach"), { to: soakId }, 409)).message).toMatch(/bundled/);
    expect((await refusal(api, "POST", path(strayId, "/attach"), { to: CLASSIC }, 409)).message).toMatch(/bundled/);
    expect((await refusal(api, "POST", path(strayId, "/attach"), {}, 400)).message).toMatch(/to must be/);

    const attached = (await api.send<{ published: Published }>("POST", path(strayId, "/attach"), { to: soakId }, 200)).published;
    expect(attached).toMatchObject({
      profile: { id: strayCurrent, title: "Publish soak house" },
      profileId: soakId,
      version: 8,
      as: "attached",
      replaced: { id: was },
      shownAt: both(),
      hiddenAt: both(),
      edited: null,
    });
    expect(attached.moved.map((moved) => moved.id).sort()).toEqual([recipes.espresso, recipes.ristretto, recipes.roast].sort());
    // Its own row is gone, and the Profile it was attached to keeps its id, title, author and notes.
    expect(await profileCount()).toBe(count - 1);
    expect((await api.call("GET", path(strayId))).status).toBe(404);
    expect(await profile(soakId, otherApi)).toMatchObject({ id: strayCurrent, profileId: soakId, title: "Publish soak house", content: { profile: { author: "Lab", notes: "House notes" } } });
    // Its versions joined the history, numbered after those there, in the order they had.
    const after = await versionsOf(soakId);
    expect(after.versions.map((version) => [version.id, version.number, version.current])).toEqual([
      [strayCurrent, 8, true],
      [strayFirst, 7, false],
      ...before.versions.map((version) => [version.id, version.number, false]),
    ]);
    expect(after.history[0]).toMatchObject({ version: { id: strayCurrent, number: 8 }, as: "attached", by: { account: { id: adminId } }, replaced: { id: was }, attachedFrom: { profileId: strayId, title: "Publish stray" } });
    // The Recipes of both are on it, and each Location showing either shows it.
    expect(await named()).toEqual({ espresso: strayCurrent, ristretto: strayCurrent, retired: strayCurrent, roast: strayCurrent });
    expect((await recipe(onStray)).content.profileId).toBe(strayCurrent);
    expect(await shownAt(strayCurrent)).toEqual(["Publish cafe", "Publish roastery"]);
    expect(await shownAt(was)).toEqual([]);
    for (const tablet of [cafeTablet, roasteryTablet]) {
      await expect.poll(() => held(tablet, strayCurrent)?.visibility, { timeout: 15_000 }).toBe("visible");
      await expect.poll(() => textOn(tablet, strayCurrent)?.title, { timeout: 15_000 }).toBe("Publish soak house");
      await expect.poll(() => held(tablet, was)?.visibility, { timeout: 15_000 }).toBe("hidden");
    }
    await expect.poll(workflowPressure, { timeout: 15_000 }).toBe(4.6);
    // The version before is one return away.
    expect((await api.send<{ published: Published }>("POST", path(soakId, "/current"), { version: was }, 200)).published).toMatchObject({ as: "return", version: 6 });
  });

  it("leaves one current version, and both in the history, when two publish to one Profile at once through two instances", async () => {
    const before = await versionsOf(soakId);
    const [one, two] = [await changed(6.4), await changed(6.3, otherApi)];
    const published = await Promise.all([publish(one), publish(two, {}, otherApi)]);
    const ids = published.map((each) => each.profile.id);
    expect(published.map((each) => each.version).sort((a, b) => a! - b!)).toEqual([9, 10]);
    const after = await versionsOf(soakId);
    expect(after.versions).toHaveLength(before.versions.length + 2);
    expect(after.versions.filter((version) => version.current).map((version) => version.number)).toEqual([10]);
    expect(after.history).toHaveLength(before.history.length + 2);
    expect(after.history.slice(0, 2).map((entry) => entry.version.number)).toEqual([10, 9]);
    const current = after.profile.currentVersionId;
    expect(ids).toContain(current);
    // The later took the earlier's place, everywhere, and every Recipe is on it.
    expect(after.history[0]!.replaced).toMatchObject({ number: 9 });
    expect(await shownAt(current)).toEqual(["Publish cafe", "Publish roastery"]);
    expect(await shownAt(ids.find((id) => id !== current)!)).toEqual([]);
    expect(Object.values(await named())).toEqual([current, current, current, current]);
  });

  it("publishes, returns and attaches through an assistant, which reads the history, within the account's Locations", async () => {
    const draft = await changed(6.2);
    expect((await assistant.call<{ draft: Draft }>("get_draft", { id: draft.id })).draft.over).toMatchObject({ profileId: soakId, behind: false, current: { number: 10 } });
    // The Locations and Recipes its inputs still take are ignored.
    const { published } = await assistant.call<{ published: Published }>("publish_draft", { id: draft.id, saves: draft.saves, locations: [cafe.id], recipes: [recipes.espresso] });
    expect(published).toMatchObject({ profileId: soakId, version: 11, as: "version", shownAt: both() });
    // Every Recipe on the Profile: the three it had, and the one the Profile attached above brought.
    expect(published.moved).toHaveLength(4);
    const tenth = published.replaced!.id;
    const { published: returned } = await assistant.call<{ published: Published }>("return_to_profile_version", { profileId: tenth, from: soakId, locations: [cafe.id] });
    expect(returned).toMatchObject({ profile: { id: tenth }, version: 10, as: "return", shownAt: both() });

    const stray = await savedOnCafeTablet("Publish assistant stray", 9.95);
    const { published: attached } = await assistant.call<{ published: Published }>("attach_profile", { profileId: stray, to: soakId });
    expect(attached).toMatchObject({ profile: { id: stray, title: "Publish soak house" }, profileId: soakId, version: 12, as: "attached" });

    const read = await assistant.call<Versions>("get_profile_versions", { profileId: soakId });
    expect(read.history.slice(0, 3)).toMatchObject([
      { version: { id: stray, number: 12 }, as: "attached", by: { account: { id: adminId }, connectedApp: expect.anything() }, attachedFrom: { title: "Publish assistant stray" } },
      { version: { id: tenth, number: 10 }, as: "return" },
      { version: { number: 11 }, as: "version", madeFrom: { number: 10 } },
    ]);

    for (const [name, input] of [
      ["return_to_profile_version", { profileId: tenth }],
      ["attach_profile", { profileId: await savedOnCafeTablet("Publish assistant stray too", 9.9), to: soakId }],
    ] as const) {
      const result = await staffAssistant.client.callTool({ name, arguments: input });
      expect(result.isError, name).toBe(true);
      expect(JSON.stringify(result.content), name).toMatch(/you don't work at Publish cafe/);
    }
  });

  it("publishes a separate Profile, and a new one, at the Locations chosen, leaving the one it came from as it is", async () => {
    const current = await currentOf(soakId);
    const before = { shown: await shownAt(current), recipes: await named(), versions: (await versionsOf(soakId)).versions.length };
    const draft = await save(await start({ profileId: soakId, as: "separate" }), soak("Publish soak copy", 6.5));
    expect(draft).toMatchObject({ publishesAs: "separate", over: null });
    expect((await refusal(api, "POST", `/drafts/${draft.id}/publish`, { saves: draft.saves }, 400)).message).toEqual([expect.stringMatching(/at least one/)]);
    expect((await refusal(api, "POST", `/drafts/${draft.id}/publish`, { saves: draft.saves, locations: ["00000000-0000-4000-8000-000000000000"] }, 404)).message).toBe("No such Location");
    const published = await publish(draft, { locations: [roastery.id] }, otherApi);
    expect(published).toMatchObject({ as: null, version: 1, replaced: null, shownAt: [{ id: roastery.id }], hiddenAt: [], moved: [], edited: null });
    // A Profile of its own, which says which Profile it was started from, saved from the version it came from as Streamline saves a Duplicate.
    expect(published.profileId).not.toBe(soakId);
    expect(await api.get<{ profile: { startedFrom: { profileId: string } | null; content: Fields } }>(path(published.profile.id))).toMatchObject({ profile: { startedFrom: { profileId: soakId }, content: { parentId: current } } });
    expect(await shownAt(published.profile.id)).toEqual(["Publish roastery"]);
    expect({ shown: await shownAt(current), recipes: await named(), versions: (await versionsOf(soakId)).versions.length }).toEqual(before);
    await expect.poll(() => held(roasteryTablet, published.profile.id)?.visibility, { timeout: 15_000 }).toBe("visible");
    expect(held(cafeTablet, published.profile.id)).toBeUndefined();

    // A separate Profile may take no title shown where it would be, nor steps the Library has; a new one needs a title.
    const titled = await save(await start({ profileId: soakId, as: "separate" }), soak("publish SOAK house ", 6));
    expect((await refusal(api, "POST", `/drafts/${titled.id}/publish`, { saves: titled.saves, locations: [cafe.id] }, 409)).checks?.map((check) => check.code)).toEqual(["titleInUse"]);
    const copy = await start({ profileId: CLASSIC, as: "separate" });
    expect((await refusal(api, "POST", `/drafts/${copy.id}/publish`, { saves: copy.saves, locations: [cafe.id] }, 409)).message).toMatch(/Its steps are those of "Classic Italian espresso"/);
    expect((await refusal(api, "POST", "/drafts", { profileId: CLASSIC, as: "version" }, 409)).message).toMatch(/bundled/);
    const untitled = await save(await start({ shape: "classic" }), soak("", 5.5));
    expect((await refusal(api, "POST", `/drafts/${untitled.id}/publish`, { saves: untitled.saves, locations: [roastery.id] }, 409)).checks?.map((check) => check.code)).toContain("noTitle");

    // Saved by someone else since the person read it.
    const read = await start({ profileId: CLASSIC, as: "separate" });
    await save(read, soak("Publish saved since", 5.8), otherApi);
    expect((await refusal(api, "POST", `/drafts/${read.id}/publish`, { saves: read.saves, locations: [roastery.id] }, 409)).message).toMatch(/saved since/);
    expect((await api.call("GET", `/drafts/${read.id}`)).status).toBe(200);
  });

  it("publishes a new version that changes only the Profile's notes as an edit of that Profile, written to its tablets, changing nothing else (#667)", async () => {
    const id = await savedOnCafeTablet("Publish text", 9.05);
    const onIt = (await api.send<{ recipe: { id: string } }>("POST", "/recipes", { locationId: cafe.id, content: { name: "Publish Text Espresso", profileId: id } }, 201)).recipe.id;
    const before = { count: await profileCount(), shown: await shownAt(id), content: (await profile(id)).content, versions: await versionsOf(id) };

    // Unchanged, it is the Profile itself, which leaves nothing to publish: no check says so, but publishing refuses it.
    const draft = await start({ profileId: id, as: "version" });
    expect(draft).toMatchObject({ profileId: id, editsText: [], checks: { blocking: [] } });
    const nothing = await refusal(api, "POST", `/drafts/${draft.id}/publish`, { saves: draft.saves }, 409);
    expect(nothing.message).toBe('Nothing has changed since the Draft began: its steps, title, author and notes are those of "Publish text", so there is nothing to publish');
    expect(nothing.checks).toBeUndefined();

    // Its notes reworded: an edit of them, which its checks no longer stop, whatever Locations or Recipes are named.
    const reworded = await save(draft, { ...draft.profile, notes: "Reworded notes" });
    expect(reworded).toMatchObject({ profileId: id, editsText: ["notes"], over: { changesText: ["notes"] }, checks: { blocking: [] } });
    const published = await publish(reworded, { locations: [cafe.id], recipes: [onIt] });
    expect(published).toEqual({ profile: { id, title: "Publish text" }, profileId: before.versions.profile.profileId, version: 1, as: null, replaced: null, shownAt: [], hiddenAt: [], keptAt: [], moved: [], forked: [], edited: ["notes"] });

    // The Draft is gone, and the Profile, under its id, read through the other instance, has the notes and nothing else changed: no version, and no entry in its history.
    expect((await api.call("GET", `/drafts/${reworded.id}`)).status).toBe(404);
    expect(await profileCount()).toBe(before.count);
    const after = (await profile(id, otherApi)).content;
    expect(after.profile).toEqual({ ...(before.content.profile as Fields), notes: "Reworded notes" });
    expect(after.parentId).toEqual(before.content.parentId);
    expect(await shownAt(id)).toEqual(before.shown);
    expect((await recipe(onIt)).content.profileId).toBe(id);
    expect(await versionsOf(id)).toMatchObject({ versions: [{ id, number: 1, current: true }], history: [] });
    const history = (await api.get<{ versions: { fields: Fields; source: { account: { id: string } | null; machine: unknown } }[] }>(path(id, "/history"))).versions;
    expect(history[0]).toMatchObject({ fields: { notes: "Reworded notes" }, source: { account: { id: adminId }, machine: null } });

    // The tablet that holds it gets the notes, still one record under its id.
    await expect.poll(() => textOn(cafeTablet, id), { timeout: 15_000 }).toEqual({ title: "Publish text", author: "Lab", notes: "Reworded notes" });
    expect(cafeTablet.profiles().filter((record) => (record.profile as Fields).title === "Publish text").map((record) => record.id)).toEqual([id]);
  });

  it("edits only what the Draft changed since it began: an edit of another field made since stays, and one of the same field is kept as a Lost Edit (#667)", async () => {
    const id = await savedOnCafeTablet("Publish meanwhile", 9.45);
    const draft = await start({ profileId: id, as: "version" });
    // Retitled and given notes on its page after the Draft began, which still holds the title and notes it began with.
    await api.send("PATCH", path(id), { content: { title: "Publish meanwhile (house)", notes: "Page notes" } }, 200);
    const reworded = await save(draft, { ...draft.profile, notes: "Draft notes" });
    expect(reworded).toMatchObject({
      editsText: ["notes"],
      versionOf: { id, text: { title: "Publish meanwhile", author: "Lab", notes: "First notes" } },
      checks: { blocking: [] },
    });
    expect(await publish(reworded)).toMatchObject({ profile: { id, title: "Publish meanwhile (house)" }, edited: ["notes"] });
    // The title stays the page's; the Draft's notes, the later edit, win over the page's, which are kept as a Lost Edit.
    expect((await profile(id)).content.profile).toMatchObject({ title: "Publish meanwhile (house)", author: "Lab", notes: "Draft notes" });
    const { lostEdits } = await api.get<{ lostEdits: { field: string; value: unknown }[] }>(path(id, "/history"));
    expect(lostEdits.map(({ field, value }) => ({ field, value }))).toEqual([{ field: "notes", value: "Page notes" }]);

    // A Draft that changes nothing since it began has nothing to publish, though the Profile changed since.
    const later = await start({ profileId: id, as: "version" });
    await api.send("PATCH", path(id), { content: { author: "Roaster" } }, 200);
    expect((await api.get<{ draft: Draft }>(`/drafts/${later.id}`)).draft).toMatchObject({ editsText: [], checks: { blocking: [] } });
    expect((await refusal(api, "POST", `/drafts/${later.id}/publish`, { saves: later.saves }, 409)).message).toMatch(/^Nothing has changed since the Draft began/);

    // A new version made after the edit keeps the page's title too, which the Draft never changed.
    const stepped = await save(later, { ...later.profile, steps: soak("x", 4.2).steps });
    expect(await publish(stepped)).toMatchObject({ profile: { title: "Publish meanwhile (house)" }, version: 2, edited: [] });
    expect((await profile(id)).content.profile).toMatchObject({ title: "Publish meanwhile (house)", author: "Roaster", notes: "Draft notes" });
  });

  it("refuses, as an edit of the Profile, a title another Profile has, Archived ones too (#667)", async () => {
    const id = await savedOnCafeTablet("Publish retitled", 9.15);
    const draft = await start({ profileId: id, as: "version" });

    // Another Profile's title, as Streamline compares titles: its checks say so, and publishing refuses it, leaving the Draft and the Profile.
    const taken = await save(draft, { ...draft.profile, title: "publish SOAK house " });
    expect(taken.editsText).toEqual(["title"]);
    expect(taken.checks.blocking).toEqual([{ code: "titleInUse", step: null, path: "title", message: 'A Profile in the Library is titled "Publish soak house" already.' }]);
    expect((await refusal(api, "POST", `/drafts/${taken.id}/publish`, { saves: taken.saves }, 409)).checks?.map((check) => check.code)).toEqual(["titleInUse"]);
    expect((await api.get<{ draft: Draft }>(`/drafts/${taken.id}`)).draft.saves).toBe(taken.saves);
    expect(((await profile(id)).content.profile as Fields).title).toBe("Publish retitled");

    // An Archived Profile's title too, as tablets keep their records hidden.
    const archived = await savedOnCafeTablet("Publish archived title", 9.35);
    await api.send("PUT", path(archived, "/archived"), { archived: true }, 200);
    const asArchived = await save(taken, { ...draft.profile, title: "Publish Archived Title" });
    expect((await refusal(api, "POST", `/drafts/${asArchived.id}/publish`, { saves: asArchived.saves }, 409)).checks?.map((check) => check.code)).toEqual(["titleInUse"]);

    // A title of its own is taken, with its author, as one edit.
    const retitled = await save(asArchived, { ...draft.profile, title: "Publish retitled v2", author: "Coffee lead" });
    expect((await publish(retitled)).edited).toEqual(["title", "author"]);
    expect(((await profile(id)).content.profile as Fields)).toMatchObject({ title: "Publish retitled v2", author: "Coffee lead", notes: "First notes" });

    // A Profile that is Archived keeps the current version it has.
    const next = await save(await start({ profileId: archived, as: "version" }), { ...(await start({ profileId: archived, as: "separate" })).profile, title: "Publish archived title", steps: soak("x", 4.1).steps });
    expect((await refusal(api, "POST", `/drafts/${next.id}/publish`, { saves: next.saves }, 409)).message).toMatch(/is Archived: restore it/);
  });

  it("publishes a new version whose Profile the Library deleted since as a Profile of its own, at the Locations chosen", async () => {
    const gone = await cafeTablet.addProfile(derivedProfile("Publish gone", 9.6));
    await expect.poll(async () => (await api.call("GET", path(String(gone.id)))).status, { timeout: 15_000 }).toBe(200);
    const draft = await save(await start({ profileId: String(gone.id), as: "version" }), soak("Publish gone", 5.9));
    expect((await api.call("DELETE", path(String(gone.id)))).status).toBe(204);
    expect((await api.get<{ draft: Draft }>(`/drafts/${draft.id}`)).draft.over).toBeNull();
    const published = await publish(draft, { locations: [roastery.id] });
    expect(published).toMatchObject({ as: null, replaced: null, shownAt: [{ id: roastery.id }], hiddenAt: [], moved: [] });
    expect((await profile(published.profile.id)).content.parentId).toBeNull();
  });

  it("reports on the Profile's page a tablet answering under another id", async () => {
    roasteryTablet.hashesProfilesOtherwise = true;
    try {
      const draft = await save(await start({ profileId: CLASSIC, as: "separate" }), soak("Publish rehashed", 5.4));
      const published = await publish(draft, { locations: [roastery.id] });
      await expect
        .poll(async () => (await profile(published.profile.id)).refusedOn, { timeout: 15_000 })
        .toEqual([{ machine: { id: roasteryMachine.machine.id, name: "Publish roastery 1" }, error: expect.stringMatching(/under another id, profile:[0-9a-f]{20}: Decaid computes this Profile's id otherwise/), refusedAt: expect.any(String) }]);
      // The assistant reads it too.
      const { profile: read } = await assistant.call<{ profile: { refusedOn: unknown[] } }>("get_library_item", { kind: "profile", id: published.profile.id });
      expect(read.refusedOn).toHaveLength(1);
    } finally {
      roasteryTablet.hashesProfilesOtherwise = false;
    }
  });

  it("publishes to a Location whose tablet is off, which gets it on connecting", async () => {
    const annex = await api.createLocation("Publish annex", "America/Chicago");
    const annexMachine = await api.createMachine("Publish annex 1", annex.id);
    const draft = await save(await start({ profileId: CLASSIC, as: "separate" }), soak("Publish while off", 5.1));
    const published = await publish(draft, { locations: [annex.id] });
    expect(published.shownAt).toEqual([{ id: annex.id, name: "Publish annex" }]);
    const annexTablet = tablets.syncing(annexMachine, server, { api: emptyLibrary("58003") });
    await api.waitForOnline(annexMachine);
    await expect.poll(() => held(annexTablet, published.profile.id)?.visibility, { timeout: 15_000 }).toBe("visible");
  });

  /** Resolves once `count` queries like `query`, an ILIKE pattern, wait for a lock. */
  const waiting = async (query: string, count: number) => {
    const database = await server.connectDatabase();
    try {
      await vi.waitFor(
        async () => {
          const { rows } = await database.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE $1",
            [query],
          );
          if (rows[0]!.n < count) throw new Error(`${rows[0]!.n} of ${count} queries like ${query} wait for a lock`);
        },
        { timeout: 15_000, interval: 20 },
      );
    } finally {
      await database.end();
    }
  };
  /** The title, author and notes of the version. */
  const textOf = async (id: string) => {
    const { title, author, notes } = (await profile(id)).content.profile as Fields;
    return { title, author, notes };
  };
  /** A Draft of the Profile `id` is a version of, with its last pressure step at `pressure` and the text it began with. */
  const stepsOnly = async (id: string, pressure: number) => {
    const draft = await start({ profileId: id, as: "version" });
    return save(draft, { ...soak(draft.profile.title, pressure), author: draft.profile.author, notes: draft.profile.notes });
  };

  it("makes an edit and an Archive that waited for a publish on the version it made current, not on the one it replaced", async () => {
    const draft = await changed(4.9);
    const replaced = await currentOf(soakId);
    let publishing: Promise<Published> | undefined;
    let editing: Promise<{ profile: ProfileView }> | undefined;
    let archiving: Promise<{ profile: ProfileView }> | undefined;
    try {
      const holder = await server.connectDatabase();
      try {
        // A Recipe's row held, so the publish waits for it holding the rows of the version it replaces and the one it makes current.
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM recipes WHERE id = $1 FOR UPDATE", [recipes.roast]);
        publishing = publish(draft);
        await waiting("%FROM recipes r JOIN profiles named%", 1);
        // Both read the current version as the one being replaced, then wait for its row.
        editing = api.send<{ profile: ProfileView }>("PATCH", path(soakId), { content: { notes: "Edited while publishing" } }, 200);
        archiving = otherApi.send<{ profile: ProfileView }>("PUT", path(soakId, "/archived"), { archived: true }, 200);
        await waiting("%FROM profiles WHERE id = ANY%FOR NO KEY UPDATE%", 2);
        await holder.query("COMMIT");
      } finally {
        await holder.end();
      }
      const made = (await publishing).profile.id;
      expect(made).not.toBe(replaced);
      expect(await currentOf(soakId)).toBe(made);
      // Each was made on the version made current, and answers it.
      expect((await editing).profile.id).toBe(made);
      expect((await archiving).profile).toMatchObject({ id: made, archived: true });
      expect(((await profile(made)).content.profile as Fields).notes).toBe("Edited while publishing");
      const before = await profile(replaced);
      expect(before.archived).toBe(false);
      expect((before.content.profile as Fields).notes).not.toBe("Edited while publishing");
    } finally {
      await Promise.allSettled([publishing, editing, archiving]);
      await api.send("PUT", path(soakId, "/archived"), { archived: false }, 200);
    }
  });

  it("publishes a Draft the release before began before an attach, on either side, editing only the text it changed of what it began over", async () => {
    // One begun on the Profile attached to, and one on the Profile attached, which has a text of its own, both before the attach.
    const ours = await stepsOnly(soakId, 4.7);
    const stray = await savedOnCafeTablet("Publish attached before", 9.25);
    const theirs = await stepsOnly(stray, 4.6);
    // Started by the release before, which keeps no text a Draft began with, so it is worked out from the history.
    const database = await server.connectDatabase();
    try {
      await database.query("UPDATE drafts SET started_text = NULL WHERE id = ANY($1::uuid[])", [[ours.id, theirs.id]]);
    } finally {
      await database.end();
    }
    await api.send("POST", path(stray, "/attach"), { to: soakId }, 200);
    const kept = await textOf(await currentOf(soakId));
    expect(kept.title).not.toBe("Publish attached before");
    // An edit of the Profile's notes after the attach, which neither Draft changed, so neither undoes.
    await api.send("PATCH", path(soakId), { content: { notes: "Edited after the attach" } }, 200);
    for (const draft of [ours, theirs]) {
      const read = (await api.get<{ draft: Draft }>(`/drafts/${draft.id}`)).draft;
      expect(read.over?.changesText, draft.profile.title).toEqual([]);
      const published = await publish(read);
      expect(await textOf(published.profile.id)).toEqual({ ...kept, notes: "Edited after the attach" });
    }
  });

  it("publishes a Draft begun while an attach of its Profile waited to commit against the text it began with", async () => {
    const stray = await savedOnCafeTablet("Publish attached meanwhile", 9.7);
    const strayProfile = (await profile(stray)).profileId!;
    const kept = await textOf(await currentOf(soakId));
    const holder = await server.connectDatabase();
    let attaching: Promise<unknown> | undefined;
    let draft: Draft;
    try {
      // The attached Profile's row held, so the attach waits for it in a transaction begun before the Draft, holding what it took.
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM library_profiles WHERE id = $1::uuid FOR UPDATE", [strayProfile]);
      attaching = api.send("POST", path(stray, "/attach"), { to: soakId }, 200);
      await waiting("%FROM library_profiles l WHERE l.id = (SELECT library_profile_id%", 1);
      draft = await stepsOnly(stray, 4.5);
      await holder.query("COMMIT");
    } finally {
      await holder.end();
    }
    await attaching;
    // It began over the attached Profile's text, which it kept, so it changes none of the text of the Profile it is now a version of.
    const read = (await api.get<{ draft: Draft }>(`/drafts/${draft.id}`)).draft;
    expect(read.over).toMatchObject({ profileId: soakId, changesText: [] });
    expect(await textOf((await publish(read)).profile.id)).toEqual(kept);
  });

  it("attaches a Profile once when two attach it to two Profiles at once, refusing the other, which is not the one it named", async () => {
    const [stray, one, two] = [await savedOnCafeTablet("Publish attached twice", 9.0), await savedOnCafeTablet("Publish attach one", 9.1), await savedOnCafeTablet("Publish attach two", 9.2)];
    const lasting = async (id: string) => (await profile(id)).profileId!;
    const [strayId, oneId, twoId] = [await lasting(stray), await lasting(one), await lasting(two)];
    const holder = await server.connectDatabase();
    let answers: Response[];
    try {
      // Both read the Profiles, then wait for PROFILE_JOINING_LOCK, held here.
      await holder.query("SELECT pg_advisory_lock(4000008)");
      const both = [api.call("POST", path(strayId, "/attach"), { to: oneId }), otherApi.call("POST", path(strayId, "/attach"), { to: twoId })];
      await waiting("%pg_advisory_xact_lock%", 2);
      await holder.query("SELECT pg_advisory_unlock(4000008)");
      answers = await Promise.all(both);
    } finally {
      await holder.end();
    }
    // The other is refused: 409 where it read the Profiles before the first committed, 404 where the background placing job's wait for the lock
    // was counted above and it read them after, the Profile it named gone.
    const [first, second] = answers.map((answer) => answer.status).sort();
    expect(first).toBe(200);
    expect([404, 409]).toContain(second);
    // Neither Profile it was attached to is attached to the other.
    const kept = answers[0]!.status === 200 ? oneId : twoId;
    const other = kept === oneId ? twoId : oneId;
    expect((await versionsOf(kept)).versions.map((version) => version.id)).toContain(stray);
    expect((await versionsOf(other)).versions.map((version) => version.id)).not.toContain(stray);
    expect((await api.call("GET", path(other))).status).toBe(200);
  });
});
