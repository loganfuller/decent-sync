import { globalIdOf } from "@decent-sync/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdminApi, type CreatedMachine, type LocationView } from "./support/admin-api.js";
import { emptyLibrary, syncingTablet } from "./support/loaded-tablets.js";
import { shotFixture, withShots } from "./support/shot-fixtures.js";
import { PluginStorage, type SimulatedTablet, derivedDe1Pro, derivedProfile } from "./support/simulated-tablet.js";
import { type TestServer, startTestServer } from "./support/test-server.js";

// Seam 1 for ticket #92: each Shot is linked to the Library's Bean Batch and
// Grinder it used, through the map of the tablet that reported it, and to the
// Profile it was pulled with, so Shots are filtered by them and each item
// lists its Shots. A Shot reported before its batch joined the Library is
// linked once its tablet's map holds it.
// Through the built plugin in simulated tablets, on two server instances
// sharing one database, with assertions through the REST API. Serials are
// made up, from 26001.

type Record_ = Record<string, unknown>;

interface ShotView {
  id: string;
  machine: { id: string } | null;
  beanBatch: { id: string; bean: { id: string; roaster: string | null; name: string | null }; roastDate: string | null; batchCode: string | null } | null;
  grinder: { id: string; model: string | null } | null;
  profile: { id: string; title: string | null } | null;
}

interface FilterOptions {
  beanBatches: ({ id: string; batchCode: string | null; archived: boolean } | null)[];
  grinders: ({ id: string; model: string | null; archived: boolean; location: LocationView | null } | null)[];
}

const env = { SYNC_HELLO_TIMEOUT_SECONDS: "2", SYNC_HEARTBEAT_SECONDS: "1" };

/** The profile with its pouring step's limiter as given: a limiter of value 0 is none, which streamline-js sends as null. */
function withLimiter(profile: Record_, limiter: Record_ | null): Record_ {
  return { ...profile, steps: (profile.steps as Record_[]).map((step, index) => (index === 1 ? { ...step, limiter } : step)) };
}

/** The profile with every step's temperature as given, as streamline-js's temperature setting writes it. */
function withTemperature(profile: Record_, temperature: number): Record_ {
  return { ...profile, steps: (profile.steps as Record_[]).map((step) => ({ ...step, temperature })) };
}

/** The bundled Profile the WorkFlow skin had selected on the test tablet, which its Shot was not pulled with. */
const SKIN_SELECTED = "profile:98fa00c191551b435845";
/** The bundled Profile the test tablet's Shot was pulled with, which streamline-js loaded into its Workflow. */
const LONDONIUM = "profile:729d284747718d27c93a";

describe("Shots linked to the Library", () => {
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

  /** The built plugin on a tablet of the Machine, polling every 5 s (0.1 s here), its Decaid's Library as given, empty by default. */
  function load(
    machine: CreatedMachine,
    serial: string,
    { instance = server, library, storage }: { instance?: TestServer; library?: Record_; storage?: PluginStorage } = {},
  ): SimulatedTablet {
    return syncingTablet(machine, instance, { api: { ...emptyLibrary(serial), ...library }, storage });
  }

  const held = (records: Record_[], id: string) => records.find((record) => globalIdOf(record) === id);
  const viewShot = async (id: string) => (await api.get<{ shot: ShotView }>(`/shots/${id}`)).shot;
  /** Resolves with the id of the Library's Profile of that title, once it has one. */
  async function libraryProfileId(title: string): Promise<string> {
    const find = async () => (await api.get<{ profiles: { id: string; title: string }[] }>("/profiles")).profiles.find((p) => p.title === title)?.id;
    await expect.poll(find).toBeTruthy();
    return (await find())!;
  }
  /** The ids of the Shots a filtered list holds, in list order. */
  const listed = async (query: string) => (await api.get<{ shots: ShotView[] }>(`/shots?${query}`)).shots.map((shot) => shot.id);

  /**
   * A Shot pulled on the Machine of that serial, derived from the test
   * tablet's, its Workflow naming the batch and Grinder by the ids given and
   * holding the profile given, if any. The skin's selected profile id stays
   * the fixture's, which names a bundled Profile the Shot was not pulled with.
   */
  function shotWith(id: string, serial: string, context: Record_, profile?: Record_): Record_ {
    const fixture = shotFixture();
    const workflow = fixture.workflow as Record_;
    return {
      ...fixture,
      id,
      workflow: {
        ...workflow,
        ...(profile ? { profile } : {}),
        machine: { ...(workflow.machine as Record_), serialNumber: serial },
        context: { ...(workflow.context as Record_), ...context },
      },
    };
  }

  it("links Shots pulled with a shared batch at two Locations to it, each to its Location's Grinder and to the Profile they were pulled with, and filters by them", async () => {
    const lab = await api.createLocation("Linked lab", "America/Chicago");
    const cafe = await api.createLocation("Linked cafe", "America/New_York");
    const labMachine = await api.createMachine("Linked lab 1", lab.id);
    const cafeMachine = await api.createMachine("Linked cafe 1", cafe.id);
    // The lab tablet holds the bundled Profile the fixture Shot's skin selected, so it joins the Library.
    const selected = (derivedDe1Pro({})["/profiles"] as Record_[]).find((record) => record.id === SKIN_SELECTED)!;
    const labTablet = load(labMachine, "26001", { library: { "/profiles": [selected] } });
    const cafeTablet = load(cafeMachine, "26002", { instance: other });
    await api.waitForOnline(labMachine, cafeMachine);

    const bean = (await api.send<{ bean: { id: string } }>("POST", "/beans", { content: { roaster: "Roux", name: "Linked Guji" } }, 201)).bean;
    const batch = (
      await api.send<{ batch: { id: string } }>("POST", "/bean-batches", { beanId: bean.id, content: { roastDate: "2026-10-01" }, locations: [{ locationId: lab.id }] }, 201)
    ).batch;
    await api.send("PUT", `/bean-batches/${batch.id}/locations/${cafe.id}`, { atLocation: true });
    const grinder = async (location: LocationView, model: string) =>
      (await api.send<{ grinder: { id: string } }>("POST", "/grinders", { locationId: location.id, content: { model } }, 201)).grinder;
    const labGrinder = await grinder(lab, "Linked lab EK43");
    const cafeGrinder = await grinder(cafe, "Linked cafe EK43");
    for (const tablet of [labTablet, cafeTablet]) await expect.poll(() => held(tablet.batches(), batch.id)).toBeTruthy();
    await expect.poll(() => held(labTablet.grinders(), labGrinder.id)).toBeTruthy();
    await expect.poll(() => held(cafeTablet.grinders(), cafeGrinder.id)).toBeTruthy();

    // A Profile a lab barista saved joins the Library; the Shot's Workflow holds it as Decaid holds it.
    const profile = (await labTablet.addProfile(derivedProfile("Linked bloom", 7.5))).profile as Record_;
    const libraryProfile = async () => (await api.get<{ profiles: { id: string; title: string }[] }>("/profiles")).profiles.find((p) => p.title === "Linked bloom");
    await expect.poll(libraryProfile).toBeTruthy();
    const profileId = (await libraryProfile())!.id;

    // Each tablet names the batch and its Grinder by its own ids.
    const labLocal = { beanBatchId: held(labTablet.batches(), batch.id)!.id, grinderId: held(labTablet.grinders(), labGrinder.id)!.id };
    const cafeLocal = { beanBatchId: held(cafeTablet.batches(), batch.id)!.id, grinderId: held(cafeTablet.grinders(), cafeGrinder.id)!.id };
    expect(labLocal.beanBatchId).not.toBe(cafeLocal.beanBatchId);
    labTablet.pullShot(shotWith("linked-lab-shot", "26001", labLocal, profile));
    // A skin sets the Workflow's profile's target weight to the Shot's yield: still the Profile, as no other matches it but for that.
    labTablet.pullShot(shotWith("linked-yield-shot", "26001", labLocal, { ...profile, target_weight: 41.5 }));
    // The cafe Shot's Workflow holds a profile no tablet saved, while its skin's id names one the Library has.
    cafeTablet.pullShot(shotWith("linked-cafe-shot", "26002", cafeLocal, derivedProfile("Linked unsaved bloom", 7.6)));
    await expect.poll(async () => (await api.call("GET", "/shots/linked-cafe-shot")).status).toBe(200);
    await expect.poll(async () => (await api.call("GET", "/shots/linked-lab-shot")).status).toBe(200);
    await expect.poll(async () => (await api.call("GET", "/shots/linked-yield-shot")).status).toBe(200);

    expect(await viewShot("linked-lab-shot")).toMatchObject({
      machine: { id: labMachine.machine.id },
      beanBatch: { id: batch.id, bean: { id: bean.id, roaster: "Roux", name: "Linked Guji" }, roastDate: "2026-10-01T00:00:00.000", batchCode: null },
      grinder: { id: labGrinder.id, model: "Linked lab EK43" },
      profile: { id: profileId, title: "Linked bloom" },
    });
    // The skin's selected id names a Profile the Library has, which the cafe Shot's Workflow's profile is not: it is linked to none.
    await expect.poll(async () => (await api.call("GET", `/profiles/${encodeURIComponent(SKIN_SELECTED)}`)).status).toBe(200);
    expect(await viewShot("linked-cafe-shot")).toMatchObject({ machine: { id: cafeMachine.machine.id }, beanBatch: { id: batch.id }, grinder: { id: cafeGrinder.id }, profile: null });

    // The batch's Shots come from Machines at both Locations; each Grinder's from its own.
    expect(new Set(await listed(`beanBatchId=${batch.id}`))).toEqual(new Set(["linked-lab-shot", "linked-yield-shot", "linked-cafe-shot"]));
    expect(new Set(await listed(`beanId=${bean.id}`))).toEqual(new Set(["linked-lab-shot", "linked-yield-shot", "linked-cafe-shot"]));
    expect(new Set(await listed(`grinderId=${labGrinder.id}`))).toEqual(new Set(["linked-lab-shot", "linked-yield-shot"]));
    expect(await listed(`grinderId=${cafeGrinder.id}&machineId=${cafeMachine.machine.id}`)).toEqual(["linked-cafe-shot"]);
    expect(new Set(await listed(`profileId=${encodeURIComponent(profileId)}`))).toEqual(new Set(["linked-lab-shot", "linked-yield-shot"]));
    expect(await listed(`grinderId=${cafeGrinder.id}&machineId=${labMachine.machine.id}`)).toEqual([]);
    expect(await listed(`profileId=${encodeURIComponent(SKIN_SELECTED)}`)).toEqual([]);

    const options = await api.get<FilterOptions>("/shots/filters");
    expect(options.beanBatches).toContainEqual(expect.objectContaining({ id: batch.id }));

    // A Shot's batch carries its Batch Code, null until it has one: read by itself, in the list, and among the batches the filter offers (#732).
    const named = { id: batch.id, bean: { id: bean.id, roaster: "Roux", name: "Linked Guji" }, roastDate: "2026-10-01T00:00:00.000" };
    const batchInList = async () => (await api.get<{ shots: ShotView[] }>(`/shots?beanBatchId=${batch.id}&limit=100`)).shots.map((shot) => shot.beanBatch);
    const offered = async () => (await api.get<FilterOptions>("/shots/filters")).beanBatches.find((one) => one?.id === batch.id);
    expect(await batchInList()).toEqual([1, 2, 3].map(() => ({ ...named, batchCode: null })));
    expect(await offered()).toEqual({ ...named, batchCode: null, archived: false });
    await api.send("PATCH", `/bean-batches/${batch.id}`, { content: { batchCode: "LR-1001" } });
    expect((await viewShot("linked-lab-shot")).beanBatch).toEqual({ ...named, batchCode: "LR-1001" });
    expect(await batchInList()).toEqual([1, 2, 3].map(() => ({ ...named, batchCode: "LR-1001" })));
    expect(await offered()).toEqual({ ...named, batchCode: "LR-1001", archived: false });
    expect(options.grinders).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: labGrinder.id, model: "Linked lab EK43", location: lab }),
        expect.objectContaining({ id: cafeGrinder.id, model: "Linked cafe EK43", location: cafe }),
      ]),
    );

    // An Archived item stays a choice, as Shots are history, and the choices say which are (#739): a Grinder by its own
    // state, and a batch by its own or its Bean's. Its Shots are found by it as before.
    const archivedChoices = async () => {
      const choices = await api.get<FilterOptions>("/shots/filters");
      return {
        batch: choices.beanBatches.find((one) => one?.id === batch.id)?.archived,
        lab: choices.grinders.find((one) => one?.id === labGrinder.id)?.archived,
        cafe: choices.grinders.find((one) => one?.id === cafeGrinder.id)?.archived,
      };
    };
    expect(await archivedChoices()).toEqual({ batch: false, lab: false, cafe: false });
    await api.send("PUT", `/grinders/${cafeGrinder.id}/archived`, { archived: true });
    await api.send("PUT", `/beans/${bean.id}/archived`, { archived: true });
    expect(await archivedChoices()).toEqual({ batch: true, lab: false, cafe: true });
    expect((await api.get<{ batch: { archived: boolean } }>(`/bean-batches/${batch.id}`)).batch.archived).toBe(false);
    expect(new Set(await listed(`beanBatchId=${batch.id}`))).toEqual(new Set(["linked-lab-shot", "linked-yield-shot", "linked-cafe-shot"]));
    expect(await listed(`grinderId=${cafeGrinder.id}&machineId=${cafeMachine.machine.id}`)).toEqual(["linked-cafe-shot"]);
    await api.send("PUT", `/beans/${bean.id}/archived`, { archived: false });
    await api.send("PUT", `/bean-batches/${batch.id}/archived`, { archived: true });
    expect(await archivedChoices()).toEqual({ batch: true, lab: false, cafe: true });

    // Malformed ids name nothing, as in a path.
    expect((await api.call("GET", "/shots?beanBatchId=not-an-id")).status).toBe(404);
    expect((await api.call("GET", "/shots?grinderId=not-an-id")).status).toBe(404);
  });

  it("links a Shot to the one of two Profiles differing only in target weight whose title or target weight it holds, and to neither when it holds neither", async () => {
    const location = await api.createLocation("Weighed cafe", "America/Chicago");
    const machine = await api.createMachine("Weighed cafe 1", location.id);
    const tablet = load(machine, "26041");
    await api.waitForOnline(machine);
    const base = derivedProfile("Weighed bloom", 6.5);
    const lighter = (await tablet.addProfile({ ...base, title: "Weighed bloom 36", target_weight: 36 })).profile as Record_;
    const heavier = (await tablet.addProfile({ ...base, title: "Weighed bloom 40", target_weight: 40 })).profile as Record_;
    const libraryId = async (title: string) => (await api.get<{ profiles: { id: string; title: string }[] }>("/profiles")).profiles.find((p) => p.title === title)?.id;
    await expect.poll(() => libraryId("Weighed bloom 40")).toBeTruthy();
    await expect.poll(() => libraryId("Weighed bloom 36")).toBeTruthy();
    const [lighterId, heavierId] = [(await libraryId("Weighed bloom 36"))!, (await libraryId("Weighed bloom 40"))!];

    tablet.pullShot(shotWith("weighed-36", "26041", {}, lighter));
    tablet.pullShot(shotWith("weighed-40", "26041", {}, heavier));
    // A skin set its target weight to its yield: the yield is an override of the Profile it loaded, which it names.
    tablet.pullShot(shotWith("weighed-yield", "26041", {}, { ...lighter, target_weight: 37.5 }));
    // Under a title neither has, either could be it, so it is linked to neither.
    tablet.pullShot(shotWith("weighed-untitled", "26041", {}, { ...lighter, title: "Weighed bloom renamed", target_weight: 37.5 }));
    for (const id of ["weighed-36", "weighed-40", "weighed-yield", "weighed-untitled"]) await expect.poll(async () => (await api.call("GET", `/shots/${id}`)).status).toBe(200);

    expect((await viewShot("weighed-36")).profile).toMatchObject({ id: lighterId, title: "Weighed bloom 36" });
    expect((await viewShot("weighed-40")).profile).toMatchObject({ id: heavierId, title: "Weighed bloom 40" });
    expect((await viewShot("weighed-yield")).profile?.id).toBe(lighterId);
    expect((await viewShot("weighed-untitled")).profile).toBeNull();
    expect(new Set(await listed(`profileId=${encodeURIComponent(lighterId)}`))).toEqual(new Set(["weighed-36", "weighed-yield"]));
    expect(await listed(`profileId=${encodeURIComponent(heavierId)}`)).toEqual(["weighed-40"]);
  });

  it("links the test tablet's Shot to the Londonium it was pulled with, which streamline-js sent with its value-0 limiter as none and its yield as target", async () => {
    const location = await api.createLocation("Streamline cafe", "America/Chicago");
    const machine = await api.createMachine("Streamline cafe 1", location.id);
    const londonium = (derivedDe1Pro({})["/profiles"] as Record_[]).find((record) => record.id === LONDONIUM)!;
    const tablet = load(machine, "26051", { library: { "/profiles": [londonium] } });
    await api.waitForOnline(machine);
    await expect.poll(async () => (await api.call("GET", `/profiles/${encodeURIComponent(LONDONIUM)}`)).status).toBe(200);

    // The Shot's Workflow's Londonium is not the record's: one step's limiter of value 0 is null, and its target weight is the yield.
    const recorded = (shotFixture().workflow as { profile: { steps: { limiter: unknown }[]; target_weight: number } }).profile;
    const kept = (londonium.profile as { steps: { limiter: unknown }[]; target_weight: number });
    expect(recorded.steps[0]!.limiter).toBeNull();
    expect(kept.steps[0]!.limiter).toEqual({ value: 0, range: 0.6 });
    expect(recorded.target_weight).not.toBe(kept.target_weight);

    tablet.pullShot(shotWith("streamline-shot", "26051", {}));
    await expect.poll(async () => (await api.call("GET", "/shots/streamline-shot")).status).toBe(200);
    expect((await viewShot("streamline-shot")).profile).toMatchObject({ id: LONDONIUM, title: "Londonium" });
    expect(await listed(`profileId=${encodeURIComponent(LONDONIUM)}&machineId=${machine.machine.id}`)).toEqual(["streamline-shot"]);
  });

  it("links a Shot to the Profile with its target weight first, then the one whose steps are its own as they are before one whose value-0 limiters it holds as none", async () => {
    const location = await api.createLocation("Copied cafe", "America/Chicago");
    const machine = await api.createMachine("Copied cafe 1", location.id);
    const tablet = load(machine, "26061");
    await api.waitForOnline(machine);
    // A profile with a limiter of value 0, and the copy a barista saved of it as streamline-js loaded it, with that limiter null.
    const kept = (await tablet.addProfile(withLimiter(derivedProfile("Copied bloom", 4.15), { value: 0, range: 0.6 }))).profile as Record_;
    const copied = (await tablet.addProfile({ ...withLimiter(kept, null), title: "Copied bloom copy" })).profile as Record_;
    const keptId = await libraryProfileId("Copied bloom");
    const copiedId = await libraryProfileId("Copied bloom copy");
    expect(keptId).not.toBe(copiedId);

    tablet.pullShot(shotWith("copied-kept", "26061", {}, kept));
    tablet.pullShot(shotWith("copied-copy", "26061", {}, copied));
    // A skin set the copy's target weight to the yield: the copy is still the only Profile with its steps as they are.
    tablet.pullShot(shotWith("copied-copy-yield", "26061", {}, { ...copied, target_weight: 37.5 }));
    for (const id of ["copied-kept", "copied-copy", "copied-copy-yield"]) await expect.poll(async () => (await api.call("GET", `/shots/${id}`)).status).toBe(200);

    expect((await viewShot("copied-kept")).profile?.id).toBe(keptId);
    expect((await viewShot("copied-copy")).profile?.id).toBe(copiedId);
    expect((await viewShot("copied-copy-yield")).profile?.id).toBe(copiedId);
    expect(await listed(`profileId=${encodeURIComponent(keptId)}`)).toEqual(["copied-kept"]);
    expect(new Set(await listed(`profileId=${encodeURIComponent(copiedId)}`))).toEqual(new Set(["copied-copy", "copied-copy-yield"]));

    // A copy saved with another target weight. A Shot holding the copy's steps and title with the original's target
    // weight is the copy's, with its yield overridden. Under a title neither has, it is the original's: a target weight
    // the Shot holds counts before its steps as they are, as streamline-js sends every profile it loads with its value-0
    // limiters null.
    const original = (await tablet.addProfile({ ...withLimiter(derivedProfile("Weighed copy bloom", 4.45), { value: 0, range: 0.6 }), target_weight: 36 })).profile as Record_;
    const reweighed = (await tablet.addProfile({ ...withLimiter(original, null), title: "Weighed copy bloom 40", target_weight: 40 })).profile as Record_;
    const originalId = await libraryProfileId("Weighed copy bloom");
    const reweighedId = await libraryProfileId("Weighed copy bloom 40");
    tablet.pullShot(shotWith("copied-reweighed-yield", "26061", {}, { ...reweighed, target_weight: 36 }));
    tablet.pullShot(shotWith("copied-original-weight", "26061", {}, { ...reweighed, title: "Weighed copy bloom renamed", target_weight: 36 }));
    for (const id of ["copied-reweighed-yield", "copied-original-weight"]) await expect.poll(async () => (await api.call("GET", `/shots/${id}`)).status).toBe(200);
    expect((await viewShot("copied-reweighed-yield")).profile?.id).toBe(reweighedId);
    expect((await viewShot("copied-original-weight")).profile?.id).toBe(originalId);
  });

  it("links a Shot whose temperature and yield a barista overrode to the Profile it was pulled with, and one a barista saved at that temperature to that one", async () => {
    const location = await api.createLocation("Warmed cafe", "America/Chicago");
    const machine = await api.createMachine("Warmed cafe 1", location.id);
    const tablet = load(machine, "26091");
    await api.waitForOnline(machine);
    const pulled = (await tablet.addProfile(withLimiter(derivedProfile("Warmed bloom", 4.55), { value: 0, range: 0.6 }))).profile as Record_;
    const pulledId = await libraryProfileId("Warmed bloom");

    // streamline-js's side panel: 94 degrees written into every step, the yield as its target weight, the limiter as none.
    tablet.pullShot(shotWith("warmed-overridden", "26091", {}, { ...withTemperature(withLimiter(pulled, null), 94), target_weight: 41 }));
    await expect.poll(async () => (await api.call("GET", "/shots/warmed-overridden")).status).toBe(200);
    expect((await viewShot("warmed-overridden")).profile).toMatchObject({ id: pulledId, title: "Warmed bloom" });

    // A barista saves it at 94 degrees as a Profile of its own: a Shot pulled with that one is its, and the overridden
    // Shot, which names the first, is still the first's.
    const saved = (await tablet.addProfile({ ...withTemperature(pulled, 94), title: "Warmed bloom 94" })).profile as Record_;
    const savedId = await libraryProfileId("Warmed bloom 94");
    tablet.pullShot(shotWith("warmed-saved", "26091", {}, withLimiter(saved, null)));
    await expect.poll(async () => (await api.call("GET", "/shots/warmed-saved")).status).toBe(200);
    expect((await viewShot("warmed-saved")).profile?.id).toBe(savedId);
    expect((await viewShot("warmed-overridden")).profile?.id).toBe(pulledId);
    expect(await listed(`profileId=${encodeURIComponent(pulledId)}`)).toEqual(["warmed-overridden"]);
    expect(await listed(`profileId=${encodeURIComponent(savedId)}`)).toEqual(["warmed-saved"]);
  });

  it("refuses to hard-delete a Profile a Shot pulled through streamline-js used, its overrides and all, on the server and on the tablet that has yet to send the Shot", async () => {
    const location = await api.createLocation("Zeroed cafe", "America/Chicago");
    const machine = await api.createMachine("Zeroed cafe 1", location.id);
    const tablet = load(machine, "26071");
    await api.waitForOnline(machine);
    const sent = (await tablet.addProfile(withLimiter(derivedProfile("Zeroed bloom", 4.25), { value: 0, range: 0.6 }))).profile as Record_;
    const unsent = (await tablet.addProfile(withLimiter(derivedProfile("Zeroed unsent bloom", 4.35), { value: 0, range: 0.6 }))).profile as Record_;
    const sentId = await libraryProfileId("Zeroed bloom");
    const unsentId = await libraryProfileId("Zeroed unsent bloom");

    // The server has the Shot, whose Workflow holds the profile with that limiter null and another temperature in every step.
    tablet.pullShot(shotWith("zeroed-sent", "26071", {}, withTemperature(withLimiter(sent, null), 95)));
    await expect.poll(async () => (await api.call("GET", "/shots/zeroed-sent")).status).toBe(200);
    const refused = await api.call("DELETE", `/profiles/${encodeURIComponent(sentId)}`);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toMatch(/A Shot names this Profile/);

    // The tablet has yet to send the Shot when the delete reaches it: Decaid is slow to read it, so the server plans the
    // delete before it has the Shot just pulled.
    const releaseShots = tablet.holdShotReads();
    tablet.pullShot(shotWith("zeroed-unsent", "26071", {}, withTemperature(withLimiter(unsent, null), 95)));
    expect((await api.call("DELETE", `/profiles/${encodeURIComponent(unsentId)}`)).status).toBe(204);
    await expect.poll(() => tablet.received.some((frame) => (frame as { type?: unknown }).type === "delete")).toBe(true);
    releaseShots();
    await expect
      .poll(() => server.output(), { timeout: 20_000 })
      .toMatch(/did not delete "profile" .*A Shot this plugin has queued or has yet to send names the record/);
    await expect.poll(async () => (await api.call("GET", "/shots/zeroed-unsent")).status).toBe(200);
    expect(tablet.profiles().some((record) => record.id === unsentId)).toBe(true);
    expect(tablet.writes.filter((write) => write.startsWith("DELETE "))).toEqual([]);
  });

  it("keeps a Shot whose batch and Grinder the Library lacks unlinked and listed", async () => {
    const location = await api.createLocation("Unlinked cafe", "America/Chicago");
    const machine = await api.createMachine("Unlinked cafe 1", location.id);
    const tablet = load(machine, "26011");
    await api.waitForOnline(machine);

    tablet.pullShot(shotWith("unlinked-shot", "26011", { beanBatchId: "batch-the-library-lacks", grinderId: "grinder-the-library-lacks" }));
    await expect.poll(async () => (await api.call("GET", "/shots/unlinked-shot")).status).toBe(200);
    expect(await viewShot("unlinked-shot")).toMatchObject({ beanBatch: null, grinder: null });
    expect(await listed(`machineId=${machine.machine.id}`)).toEqual(["unlinked-shot"]);
    expect(await listed(`machineId=${machine.machine.id}&beanBatchId=none&grinderId=none`)).toEqual(["unlinked-shot"]);
    const options = await api.get<FilterOptions>("/shots/filters");
    expect(options.beanBatches).toContain(null);
    expect(options.grinders).toContain(null);
  });

  it("links a Shot reported before its batch and Grinder joined the Library once the tablet's map holds them", async () => {
    // The Machine is at no Location, so its tablet's batch and Grinder stay out of the Library.
    const machine = await api.createMachine("Before 1");
    const library = derivedDe1Pro({});
    const beans = (library["/beans"] as Record_[]).map((bean) => ({ ...bean, name: `Before ${String(bean.name)}` }));
    const tablet = load(machine, "26021", { library: { "/beans": beans, "/bean-batches": library["/bean-batches"], "/grinders": library["/grinders"] } });
    await api.waitForOnline(machine);

    // The test tablet's Shot names one of its batches and grinders.
    tablet.pullShot(shotWith("before-shot", "26021", {}));
    await expect.poll(async () => (await api.call("GET", "/shots/before-shot")).status).toBe(200);
    expect(await viewShot("before-shot")).toMatchObject({ beanBatch: null, grinder: null });

    // Moved to a Location offering no batches or Grinders yet, its tablet brings its own, which join the Library.
    const location = await api.createLocation("Before cafe", "America/Chicago");
    expect((await api.call("POST", `/machines/${machine.machine.id}/location-history`, { locationId: location.id })).status).toBe(201);
    // Its batches and grinders are reported, and so taken in, one list at a time.
    await expect.poll(async () => (await viewShot("before-shot")).beanBatch?.bean.name).toBe("Before Ethiopia Generic 100g Sample");
    await expect.poll(async () => (await viewShot("before-shot")).grinder?.model).toBe("DF64 v2");
    const linked = await viewShot("before-shot");
    expect(await listed(`beanBatchId=${linked.beanBatch!.id}`)).toEqual(["before-shot"]);
  });

  it("links a Shot stored without its tablet once that tablet's plugin loads again and lists it", async () => {
    const location = await api.createLocation("Listed cafe", "America/Chicago");
    const machine = await api.createMachine("Listed cafe 1", location.id);
    const library = derivedDe1Pro({});
    const beans = (library["/beans"] as Record_[]).map((bean) => ({ ...bean, name: `Listed ${String(bean.name)}` }));
    const decaid = {
      library: { ...withShots({ "/beans": beans, "/bean-batches": library["/bean-batches"], "/grinders": library["/grinders"] }, [shotWith("listed-shot", "26081", {})]) },
      storage: new PluginStorage(),
      instance: other,
    };
    const tablet = load(machine, "26081", decaid);
    await api.waitForOnline(machine);
    // The Location offered none, so the tablet's own batches and grinders join the Library, and the Shot it sent is linked.
    await expect.poll(async () => (await api.call("GET", "/shots/listed-shot")).status).toBe(200);
    await expect.poll(async () => (await viewShot("listed-shot")).beanBatch?.bean.name).toBe("Listed Ethiopia Generic 100g Sample");
    await expect.poll(async () => (await viewShot("listed-shot")).grinder?.model).toBe("DF64 v2");
    const linked = await viewShot("listed-shot");

    // As stored before Shots kept the tablet that reported them.
    await tablet.unload();
    const database = await server.connectDatabase();
    try {
      await database.query("UPDATE shots SET tablet_id = NULL, library_batch_id = NULL, library_grinder_id = NULL WHERE id = $1", ["listed-shot"]);
    } finally {
      await database.end();
    }
    expect(await viewShot("listed-shot")).toMatchObject({ beanBatch: null, grinder: null });

    // Loaded again, the plugin's index lists the Shot, which it holds, so its ids are that tablet's.
    load(machine, "26081", decaid);
    await expect.poll(async () => (await viewShot("listed-shot")).beanBatch?.id).toBe(linked.beanBatch!.id);
    expect((await viewShot("listed-shot")).grinder?.id).toBe(linked.grinder!.id);
  });

  it("keeps a Shot's link when the tablet deletes its record, and refuses to hard-delete what it is linked to", async () => {
    const location = await api.createLocation("Kept cafe", "America/Chicago");
    const machine = await api.createMachine("Kept cafe 1", location.id);
    const tablet = load(machine, "26031", { instance: other });
    await api.waitForOnline(machine);
    const bean = (await api.send<{ bean: { id: string } }>("POST", "/beans", { content: { roaster: "Roux", name: "Kept Guji" } }, 201)).bean;
    const batch = (await api.send<{ batch: { id: string } }>("POST", "/bean-batches", { beanId: bean.id, content: {}, locations: [{ locationId: location.id }] }, 201)).batch;
    await expect.poll(() => held(tablet.batches(), batch.id)).toBeTruthy();
    const localId = held(tablet.batches(), batch.id)!.id;

    const shot = shotWith("kept-shot", "26031", { beanBatchId: localId });
    tablet.pullShot(shot);
    await expect.poll(async () => (await api.call("GET", "/shots/kept-shot")).status).toBe(200);
    expect((await viewShot("kept-shot")).beanBatch?.id).toBe(batch.id);

    // Once the tablet has answered every write, so its record has seen the batch added there, a barista deletes the
    // batch on it, finishing it there, then rates the Shot.
    await expect.poll(async () => (await api.get<{ status: { waiting: number | null } }>(`/machines/${machine.machine.id}/sharing-status`)).status.waiting).toBe(0);
    expect((await tablet.callApi("DELETE", `/bean-batches/${String(localId)}`)).status).toBeLessThan(300);
    await expect.poll(async () => (await api.get<{ batch: { locations: unknown[] } }>(`/bean-batches/${batch.id}`)).batch.locations).toEqual([]);
    const { measurements: _, ...metadata } = shot;
    tablet.fire("shotUpdated", { id: shot.id, shot: { ...metadata, updatedAt: "2026-11-01T12:01:00Z", annotations: { enjoyment: 80 } } });
    await expect.poll(async () => (await api.get<{ shot: { enjoyment: number | null } }>("/shots/kept-shot")).shot.enjoyment).toBe(80);

    expect((await viewShot("kept-shot")).beanBatch?.id).toBe(batch.id);
    for (const path of [`/bean-batches/${batch.id}`, `/beans/${bean.id}`]) {
      const response = await api.call("DELETE", path);
      expect(response.status).toBe(409);
      expect(((await response.json()) as { message: string }).message).toMatch(/A Shot names/);
    }
  });
});
