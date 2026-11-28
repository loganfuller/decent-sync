import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdminApi, type CreatedMachine, type LocationView } from "./support/admin-api.js";
import { emptyLibrary, syncingTablet } from "./support/loaded-tablets.js";
import { type DecaidApi, type SimulatedTablet, de1ProOnDecaid093, derivedProfile } from "./support/simulated-tablet.js";
import { type TestServer, startTestServer } from "./support/test-server.js";

// Seam 1 for ticket #737: what a barista does to a Profile in Streamline,
// read from the tablet's report as ADR-0038 has it. A Save is a new version,
// current at every Location showing the Profile, credited to the Machine,
// whether its two records arrive in one report or two, and two Saves in one
// report as two versions in turn; a Save As New and a
// save over a bundled Profile are each a separate Profile at the tablet's
// Location; a Reset is a return to an earlier version; an earlier version
// made visible beside the current one is hidden again; a save made before a
// newer version became current was never current; and a version a Machine
// elsewhere can't run becomes current all the same. Through the built plugin
// in simulated tablets, which make the calls Streamline was recorded making
// (fixtures/decaid/streamline-profiles-*), on two server instances sharing
// one database, with assertions through the REST API and what each
// simulated tablet's Decaid holds. Serials are made up, from 73701.

type Record_ = Record<string, unknown>;

interface ProfileView {
  id: string;
  profileId: string | null;
  title: string | null;
  shownAt: { location: LocationView }[];
}

interface Numbered {
  id: string;
  number: number | null;
}

interface Versions {
  profile: { profileId: string | null; currentVersionId: string };
  versions: { id: string; number: number | null; current: boolean; neverCurrent: boolean; savedBy: { machine: { name: string } | null } | null }[];
  history: { version: Numbered; as: string; by: { machine: { name: string } | null; account: unknown }; replaced: Numbered | null; madeFrom: Numbered | null }[];
}

interface Refusal {
  change: string;
  kind: string;
  item: { id: string } | null;
  error: string;
}

const env = { SYNC_HELLO_TIMEOUT_SECONDS: "2", SYNC_HEARTBEAT_SECONDS: "1" };

/** Decaid's bundled Profiles, which every tablet has. */
const bundled = () => (de1ProOnDecaid093()["/profiles"] as Record_[]).filter((record) => record.isDefault === true);
const BUNDLED = "profile:990c28a4ecac8e5bf6ba";

/** A profile whose first step asks for 17.93 ml/s: a Bengle runs it, a DE1 can't. */
function fastProfile(title: string, pressure: number): Record_ {
  const profile = derivedProfile(title, pressure);
  return { ...profile, steps: (profile.steps as Record_[]).map((step, index) => (index === 0 ? { ...step, flow: 17.93 } : step)) };
}

describe("A tablet's report read for what was done to a Profile's versions", { timeout: 120_000 }, () => {
  let server: TestServer;
  let other: TestServer;
  let api: AdminApi;

  beforeAll(async () => {
    server = await startTestServer({ env });
    other = await startTestServer({ env, sharing: server });
    api = await AdminApi.setUp(server.url);
  });
  afterAll(async () => {
    await server?.stop();
  });

  const path = (id: unknown, rest = "") => `/profiles/${encodeURIComponent(String(id))}${rest}`;
  const view = async (id: unknown) => (await api.get<{ profile: ProfileView }>(path(id))).profile;
  const versionsOf = (id: unknown) => api.get<Versions>(path(id, "/versions"));
  /** The scenario's Locations showing the version, by name, or undefined while the Library lacks it. */
  const shownAt = async (scenario: string, id: unknown) => {
    const read = await api.call("GET", path(id));
    if (read.status !== 200) return undefined;
    return ((await read.json()) as { profile: ProfileView }).profile.shownAt.map((here) => here.location.name).filter((name) => name.startsWith(`${scenario} `));
  };
  const visibilityOn = (tablet: SimulatedTablet, id: unknown) => tablet.profiles().find((record) => record.id === id)?.visibility;
  const holds = (tablet: SimulatedTablet, id: unknown, visibility: string | undefined) => expect.poll(() => visibilityOn(tablet, id), { timeout: 20_000 }).toBe(visibility);
  const reported = (tablet: SimulatedTablet) => expect.poll(() => tablet.acknowledgedSome((frame: { name?: unknown }) => frame.name === "profiles")).toBe(true);

  function load(machine: CreatedMachine, decaid: DecaidApi, instance = server): SimulatedTablet {
    return syncingTablet(machine, instance, { api: { ...decaid, "/profiles": bundled() } });
  }

  /** A lab with a tablet and a cafe with one, on the other instance, both showing a Profile the lab's tablet saved, which a Recipe at the cafe names. */
  async function scenario(name: string, serials: number, pressure: number) {
    const labLocation = await api.createLocation(`${name} lab`, "America/Chicago");
    const cafeLocation = await api.createLocation(`${name} cafe`, "America/Chicago");
    const machines = [await api.createMachine(`${name} lab 1`, labLocation.id), await api.createMachine(`${name} cafe 1`, cafeLocation.id)] as const;
    const lab = load(machines[0], emptyLibrary(serials));
    const cafe = load(machines[1], emptyLibrary(serials + 1), other);
    await api.waitForOnline(...machines);
    await expect.poll(() => shownAt(name, BUNDLED)).toEqual([`${name} cafe`, `${name} lab`]);
    for (const tablet of [lab, cafe]) await reported(tablet);
    const first = String((await lab.addProfile(derivedProfile(`${name} House`, pressure))).id);
    await expect.poll(() => shownAt(name, first)).toEqual([`${name} lab`]);
    await api.send("PUT", path(first, `/locations/${cafeLocation.id}`), { shown: true }, 200);
    await holds(cafe, first, "visible");
    const recipe = (await api.send<{ recipe: { id: string } }>("POST", "/recipes", { locationId: cafeLocation.id, content: { name: `${name} Recipe`, profileId: first } }, 201)).recipe.id;
    const profileId = (await view(first)).profileId!;
    const recipeProfile = async () => (await api.get<{ recipe: { content: Record_ } }>(`/recipes/${recipe}`)).recipe.content.profileId;
    const everywhere = [`${name} cafe`, `${name} lab`];
    return { labLocation, cafeLocation, machines, lab, cafe, first, profileId, recipeProfile, everywhere };
  }

  /** The Profile as a Save leaves it: the version current everywhere, the one it replaced shown nowhere, the Recipe following, and the history crediting the Machine. */
  async function expectSaved(name: string, held: Awaited<ReturnType<typeof scenario>>, saved: string, from: string, machine: string, number: number) {
    await expect.poll(() => shownAt(name, saved), { timeout: 20_000 }).toEqual(held.everywhere);
    expect(await shownAt(name, from)).toEqual([]);
    const read = await versionsOf(saved);
    expect(read.profile).toEqual({ profileId: held.profileId, currentVersionId: saved });
    expect(read.versions.find((version) => version.id === saved)).toMatchObject({ number, current: true, neverCurrent: false, savedBy: { machine: { name: machine } } });
    expect(read.history[0]).toMatchObject({ version: { id: saved, number }, as: "version", by: { machine: { name: machine }, account: null }, replaced: { id: from }, madeFrom: { id: from } });
    expect(await held.recipeProfile()).toBe(saved);
    // Every tablet holds the new version, and the one it replaced hidden.
    for (const tablet of [held.lab, held.cafe]) {
      await holds(tablet, saved, "visible");
      await holds(tablet, from, "hidden");
    }
  }

  it("reads a Save as a new version, current at every Location showing the Profile, credited to the Machine, with the Recipes following", async () => {
    const held = await scenario("Saved", 73701, 6);
    // Both calls of the save in one report: made while the tablet has no network.
    held.lab.loseNetwork();
    const saved = String((await held.lab.addProfile(derivedProfile("Saved House", 6.25), { parentId: held.first })).id);
    held.lab.restoreNetwork();
    await expectSaved("Saved", held, saved, held.first, "Saved lab 1", 2);
    expect((await versionsOf(saved)).history).toHaveLength(1);
    expect((await view(saved)).title).toBe("Saved House");

    // A save that changes the title too is one new version, whose title is the Profile's from then on, on every tablet.
    held.cafe.loseNetwork();
    const renamed = String((await held.cafe.addProfile(derivedProfile("Saved House Blend", 6.5), { parentId: saved })).id);
    held.cafe.restoreNetwork();
    await expectSaved("Saved", held, renamed, saved, "Saved cafe 1", 3);
    await expect.poll(async () => (await view(renamed)).title).toBe("Saved House Blend");
    await expect.poll(() => (held.lab.profiles().find((record) => record.id === renamed)?.profile as Record_ | undefined)?.title, { timeout: 20_000 }).toBe("Saved House Blend");
  });

  it("reads two Saves in one report as two new versions in turn, the last current everywhere", async () => {
    const held = await scenario("Twice", 73771, 2);
    held.lab.loseNetwork();
    const saved = String((await held.lab.addProfile(derivedProfile("Twice House", 2.25), { parentId: held.first })).id);
    const again = String((await held.lab.addProfile(derivedProfile("Twice House", 2.5), { parentId: saved })).id);
    held.lab.restoreNetwork();
    await expect.poll(() => shownAt("Twice", again), { timeout: 20_000 }).toEqual(held.everywhere);
    expect(await shownAt("Twice", saved)).toEqual([]);
    expect(await shownAt("Twice", held.first)).toEqual([]);
    expect(await held.recipeProfile()).toBe(again);
    // The cafe's tablet is written the last version in place of the first, and nothing of the one between, which no Location shows.
    await holds(held.cafe, again, "visible");
    await holds(held.cafe, held.first, "hidden");
    expect(visibilityOn(held.cafe, saved)).toBeUndefined();
    await holds(held.lab, saved, "hidden");
    const read = await versionsOf(again);
    expect(read.profile).toEqual({ profileId: held.profileId, currentVersionId: again });
    expect(read.versions.map((version) => [version.id, version.number, version.current, version.neverCurrent])).toEqual([
      [again, 3, true, false],
      [saved, 2, false, false],
      [held.first, 1, false, false],
    ]);
    expect(read.history.map((entry) => [entry.version.id, entry.as, entry.replaced?.id])).toEqual([
      [again, "version", saved],
      [saved, "version", held.first],
    ]);
  });

  it("shows the Profile again at the saving tablet's Location where another tablet there had hidden it", async () => {
    const held = await scenario("Reshown", 73781, 1.5);
    const machine = await api.createMachine("Reshown lab 2", held.labLocation.id);
    const beside = load(machine, emptyLibrary(73783));
    await api.waitForOnline(machine);
    await holds(beside, held.first, "visible");
    // The lab's first tablet has no network while the other hides the Profile there, so it saves over a version it still shows.
    held.lab.loseNetwork();
    await beside.setProfileVisibility(held.first, "hidden");
    await expect.poll(() => shownAt("Reshown", held.first), { timeout: 20_000 }).toEqual(["Reshown cafe"]);
    const saved = String((await held.lab.addProfile(derivedProfile("Reshown House", 1.75), { parentId: held.first })).id);
    held.lab.restoreNetwork();
    await expect.poll(() => shownAt("Reshown", saved), { timeout: 20_000 }).toEqual(held.everywhere);
    expect(await shownAt("Reshown", held.first)).toEqual([]);
    await holds(beside, saved, "visible");
  });

  it("ends the same where the hide arrives in a later report: the separate Profile first made is folded into the one it was saved from", async () => {
    const held = await scenario("Folded", 73711, 5.5);
    // Streamline's first call, and a report of it: a separate Profile, shown at the lab, the original as it was.
    const made = await held.lab.callApi("POST", "/profiles", { profile: derivedProfile("Folded House", 5.75), parentId: held.first });
    expect(made.status).toBe(201);
    const saved = String((made.body as Record_).id);
    await expect.poll(() => shownAt("Folded", saved), { timeout: 20_000 }).toEqual(["Folded lab"]);
    const separate = (await view(saved)).profileId!;
    expect(separate).not.toBe(held.profileId);
    expect(await shownAt("Folded", held.first)).toEqual(held.everywhere);
    // Its second call, in a later report.
    await held.lab.setProfileVisibility(held.first, "hidden");
    await expectSaved("Folded", held, saved, held.first, "Folded lab 1", 2);
    // The Profile first made is gone, and the list holds the one Profile.
    expect((await api.call("GET", path(separate))).status).toBe(404);
    const listed = (await api.get<{ profiles: { id: string; title: string | null }[] }>("/profiles")).profiles.filter((profile) => profile.title === "Folded House");
    expect(listed.map((profile) => profile.id)).toEqual([saved]);
  });

  it("reads a Save As New, and a save over a bundled Profile, as a separate Profile shown at the tablet's Location, the original left as it is", async () => {
    const held = await scenario("Separate", 73721, 5);
    // Streamline's Save As New: the one call, under a title of its own.
    const made = await held.lab.callApi("POST", "/profiles", { profile: derivedProfile("Separate Copy", 5.25), parentId: held.first });
    const copy = String((made.body as Record_).id);
    await expect.poll(() => shownAt("Separate", copy), { timeout: 20_000 }).toEqual(["Separate lab"]);
    const read = await versionsOf(copy);
    expect(read.profile.profileId).not.toBe(held.profileId);
    expect(read.versions.map((version) => [version.id, version.number, version.current])).toEqual([[copy, 1, true]]);
    expect(read.history).toEqual([]);
    // The original is as it was, everywhere, and on the tablet.
    expect((await versionsOf(held.first)).profile).toEqual({ profileId: held.profileId, currentVersionId: held.first });
    expect(await shownAt("Separate", held.first)).toEqual(held.everywhere);
    expect(await held.recipeProfile()).toBe(held.first);
    expect(visibilityOn(held.lab, held.first)).toBe("visible");
    await holds(held.cafe, copy, undefined);

    // A save over one of Decaid's bundled Profiles, which Streamline leaves visible.
    const over = await held.cafe.callApi("POST", "/profiles", { profile: derivedProfile("Separate Bundled", 4.75), parentId: BUNDLED });
    const own = String((over.body as Record_).id);
    await expect.poll(() => shownAt("Separate", own), { timeout: 20_000 }).toEqual(["Separate cafe"]);
    expect((await versionsOf(own)).versions.map((version) => [version.id, version.number, version.current])).toEqual([[own, 1, true]]);
    expect(await shownAt("Separate", BUNDLED)).toEqual(held.everywhere);
    expect((await versionsOf(BUNDLED)).versions).toHaveLength(1);
  });

  it("reads a Reset as a return to the earlier version, everywhere, and hides an earlier version made visible beside the current one again", async () => {
    const held = await scenario("Reset", 73731, 4);
    held.lab.loseNetwork();
    const second = String((await held.lab.addProfile(derivedProfile("Reset House", 4.25), { parentId: held.first })).id);
    held.lab.restoreNetwork();
    await expectSaved("Reset", held, second, held.first, "Reset lab 1", 2);

    // An earlier version made visible while the current one stays visible is no return: the tablet is written it hidden again.
    await held.cafe.setProfileVisibility(held.first, "visible");
    await reported(held.cafe);
    await holds(held.cafe, held.first, "hidden");
    expect(await shownAt("Reset", held.first)).toEqual([]);
    expect((await versionsOf(second)).profile.currentVersionId).toBe(second);

    // Streamline's Reset, on the cafe's tablet: the current record deleted, then the earlier one made visible.
    expect((await held.cafe.callApi("DELETE", path(second))).status).toBe(200);
    await held.cafe.setProfileVisibility(held.first, "visible");
    await expect.poll(async () => (await versionsOf(held.first)).profile.currentVersionId, { timeout: 20_000 }).toBe(held.first);
    await expect.poll(() => shownAt("Reset", held.first), { timeout: 20_000 }).toEqual(held.everywhere);
    expect(await shownAt("Reset", second)).toEqual([]);
    const read = await versionsOf(held.first);
    // Nothing is created: the later version stays in the history, and the return is credited to the Machine.
    expect(read.versions.map((version) => [version.id, version.number, version.current])).toEqual([[second, 2, false], [held.first, 1, true]]);
    expect(read.history[0]).toMatchObject({ version: { id: held.first, number: 1 }, as: "return", by: { machine: { name: "Reset cafe 1" } }, replaced: { id: second } });
    expect(read.history).toHaveLength(2);
    expect(await held.recipeProfile()).toBe(held.first);
    // The lab's tablet follows: the earlier version visible again, the later one hidden.
    await holds(held.lab, held.first, "visible");
    await holds(held.lab, second, "hidden");
    expect(visibilityOn(held.cafe, second)).toBe("deleted");
  });

  it("hides the Profile at the tablet's Location alone when its current version is hidden there, as before", async () => {
    const held = await scenario("Hidden", 73741, 3);
    await held.cafe.setProfileVisibility(held.first, "hidden");
    await expect.poll(() => shownAt("Hidden", held.first), { timeout: 20_000 }).toEqual(["Hidden lab"]);
    expect((await versionsOf(held.first)).profile).toEqual({ profileId: held.profileId, currentVersionId: held.first });
    expect((await versionsOf(held.first)).history).toEqual([]);
    expect(visibilityOn(held.lab, held.first)).toBe("visible");
  });

  it("keeps a save made before the current version became current as a version that was never current, and writes the tablet the current one", async () => {
    const held = await scenario("Crossed", 73751, 7);
    // The lab's tablet saves over the Profile with no network, before the cafe's does.
    held.lab.loseNetwork();
    const early = String((await held.lab.addProfile(derivedProfile("Crossed House", 7.25), { parentId: held.first })).id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    held.cafe.loseNetwork();
    const current = String((await held.cafe.addProfile(derivedProfile("Crossed House", 7.5), { parentId: held.first })).id);
    held.cafe.restoreNetwork();
    await expect.poll(async () => (await versionsOf(held.first)).profile.currentVersionId, { timeout: 20_000 }).toBe(current);

    held.lab.restoreNetwork();
    await expect.poll(async () => (await versionsOf(held.first)).versions.length, { timeout: 20_000 }).toBe(3);
    const read = await versionsOf(held.first);
    // It joined the history with the next number, marked, and changed nothing that is current.
    expect(read.profile.currentVersionId).toBe(current);
    expect(read.versions.map((version) => [version.id, version.number, version.current, version.neverCurrent])).toEqual([
      [early, 3, false, true],
      [current, 2, true, false],
      [held.first, 1, false, false],
    ]);
    expect(read.versions[0]!.savedBy).toMatchObject({ machine: { name: "Crossed lab 1" } });
    expect(read.history.map((entry) => entry.version.id)).toEqual([current]);
    expect(await shownAt("Crossed", early)).toEqual([]);
    expect(await shownAt("Crossed", current)).toEqual(held.everywhere);
    expect(await held.recipeProfile()).toBe(current);
    // The tablet is written the current one, and its own save hidden.
    await holds(held.lab, current, "visible");
    await holds(held.lab, early, "hidden");
    await holds(held.cafe, early, undefined);

    // It can be returned to, as any earlier version can, and is then no longer marked.
    await api.send("POST", path(held.profileId, "/current"), { version: early }, 200);
    expect((await versionsOf(early)).versions.find((version) => version.id === early)).toMatchObject({ current: true, neverCurrent: false });
  });

  it("makes a version a Machine elsewhere can't run current all the same, writing that Machine nothing of it, with the refusal on its page", async () => {
    const bar = await api.createLocation("Reach bar", "America/Chicago");
    const cafe = await api.createLocation("Reach cafe", "America/Chicago");
    const bengle = await api.createMachine("Reach bar 1", bar.id);
    const de1 = await api.createMachine("Reach cafe 1", cafe.id);
    const library = emptyLibrary(73761);
    const barTablet = load(bengle, { ...library, "/machine/info": { ...(library["/machine/info"] as Record_), model: "Bengle" } });
    const cafeTablet = load(de1, emptyLibrary(73762), other);
    await api.waitForOnline(bengle, de1);
    await expect.poll(() => shownAt("Reach", BUNDLED)).toEqual(["Reach bar", "Reach cafe"]);
    for (const tablet of [barTablet, cafeTablet]) await reported(tablet);
    const first = String((await barTablet.addProfile(derivedProfile("Reach House", 8.5))).id);
    await expect.poll(() => shownAt("Reach", first)).toEqual(["Reach bar"]);
    await api.send("PUT", path(first, `/locations/${cafe.id}`), { shown: true }, 200);
    await holds(cafeTablet, first, "visible");

    // The bar's barista saves steps only a Bengle runs over it.
    barTablet.loseNetwork();
    const fast = String((await barTablet.addProfile(fastProfile("Reach House", 8.5), { parentId: first })).id);
    barTablet.restoreNetwork();
    await expect.poll(async () => (await versionsOf(first)).profile.currentVersionId, { timeout: 20_000 }).toBe(fast);
    await expect.poll(() => shownAt("Reach", fast)).toEqual(["Reach bar", "Reach cafe"]);

    // The cafe's DE1 is written nothing of it, and says why; the version it replaced is hidden there.
    const statusPath = `/machines/${de1.machine.id}/sharing-status`;
    await expect
      .poll(async () => (await api.get<{ status: { refused: Refusal[] } }>(statusPath)).status.refused, { timeout: 30_000 })
      .toEqual([expect.objectContaining({ change: "write", kind: "profile", item: expect.objectContaining({ id: fast }), error: expect.stringMatching(/^Not written: a DE1 can't run this Profile/) })]);
    await holds(cafeTablet, first, "hidden");
    expect(visibilityOn(cafeTablet, fast)).toBeUndefined();
  });
});
