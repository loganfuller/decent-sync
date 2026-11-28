import { GLOBAL_ID_KEY, globalIdOf } from "@decent-sync/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdminApi, type CreatedMachine, type LocationView } from "./support/admin-api.js";
import { syncingTablet, emptyLibrary } from "./support/loaded-tablets.js";
import { editGrinderInDye2 } from "./support/simulated-dye2.js";
import { PluginStorage, type SimulatedTablet, derivedDe1Pro, simulatedLibrary } from "./support/simulated-tablet.js";
import { type TestServer, startTestServer } from "./support/test-server.js";

// Seam 1 for ticket #83: Grinders belong to a Location. A Grinder created on
// a tablet joins the Library belonging to that tablet's Location, and is
// written to that Location's tablets only. Archiving or deleting one on a
// tablet there Archives it, archived, never deleted, on the Location's
// other tablets, and un-archiving it restores it (ADR-0008, ADR-0019).
// Through the built plugin in simulated tablets, on two server instances
// sharing one database, with assertions through the REST API and what each
// simulated tablet's Decaid holds. Serials are made up, from 18001.

interface GrinderSummary {
  id: string;
  model: string | null;
  burrs: string | null;
  burrType: string | null;
  archived: boolean;
  location: LocationView | null;
  createdAt: string;
}

interface GrinderView extends GrinderSummary {
  content: Record<string, unknown>;
}

type Record_ = Record<string, unknown>;

const env = { SYNC_HELLO_TIMEOUT_SECONDS: "2", SYNC_HEARTBEAT_SECONDS: "1" };

/** A grinder's `extras` holding none of its range and defaults, as DYE2 v0.1.40's form saves an edit that leaves them blank. */
const NO_RANGE = { settingMin: null, settingMax: null, settingDefault: null, rpmMin: null, rpmMax: null, rpmDefault: null };

describe("Grinders belonging to a Location", () => {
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

  /**
   * The built plugin on a tablet of the Machine, connected to an instance,
   * polling every 5 s (0.1 s here), its Decaid holding the grinders given,
   * none by default, as on a fresh install, and no beans or profiles, so
   * only Grinders are written to it.
   */
  function load(
    machine: CreatedMachine,
    serial: string,
    options: { instance?: TestServer; storage?: PluginStorage; grinders?: Record_[]; apiDelayMs?: (method: string, path: string) => number } = {},
  ): SimulatedTablet {
    const { instance = server, grinders = [], ...rest } = options;
    return syncingTablet(machine, instance, { api: { ...emptyLibrary(serial), "/grinders": grinders }, ...rest });
  }

  const libraryGrinders = async () => (await api.get<{ grinders: GrinderSummary[] }>("/grinders")).grinders;
  const viewGrinder = async (id: string) => (await api.get<{ grinder: GrinderView }>(`/grinders/${id}`)).grinder;
  const grindersOf = async (model: string) => (await libraryGrinders()).filter((grinder) => grinder.model === model);
  /** Resolves with the Library's one Grinder of that model, once there is one. */
  async function libraryGrinder(model: string): Promise<GrinderSummary> {
    await expect.poll(async () => (await grindersOf(model)).length).toBe(1);
    return (await grindersOf(model))[0]!;
  }
  /** The tablet's records of the Grinder, by the global id they carry. */
  const heldGrinder = (tablet: SimulatedTablet, id: string) => tablet.grinders().filter((record) => globalIdOf(record) === id);
  /** Resolves with the tablet's one record of the Grinder once it holds it so. */
  async function holds(tablet: SimulatedTablet, id: string, fields: Record_): Promise<Record_> {
    await expect.poll(() => heldGrinder(tablet, id)).toEqual([expect.objectContaining(fields)]);
    return heldGrinder(tablet, id)[0]!;
  }
  const grinderWrites = (tablet: SimulatedTablet) => tablet.writes.filter((write) => write.includes("/grinders"));
  /** The grinders the Machine's tablet last reported. */
  const reportedGrinders = async ({ machine }: CreatedMachine) =>
    (await api.get<{ collection: { value: unknown } }>(`/machines/${machine.id}/collections/grinders`)).collection.value;

  /** A lab with two tablets, the second on the other instance, and a cafe with one. */
  async function lab(name: string, serials: number) {
    const labLocation = await api.createLocation(`${name} lab`, "America/Chicago");
    const cafeLocation = await api.createLocation(`${name} cafe`, "America/Chicago");
    const machines = [
      await api.createMachine(`${name} lab 1`, labLocation.id),
      await api.createMachine(`${name} lab 2`, labLocation.id),
      await api.createMachine(`${name} cafe 1`, cafeLocation.id),
    ] as const;
    const one = load(machines[0], String(serials));
    const two = load(machines[1], String(serials + 1), { instance: other });
    const cafe = load(machines[2], String(serials + 2));
    await api.waitForOnline(...machines);
    return { labLocation, cafeLocation, machines, one, two, cafe };
  }

  /** Adds a grinder on the tablet, as a barista does, and resolves with its record and its Library Grinder, once both tablets of the lab hold it. */
  async function enterGrinder(one: SimulatedTablet, two: SimulatedTablet, model: string) {
    const record = await one.addGrinder({ model, burrs: "SSP MP", burrSize: 64, burrType: "flat", notes: "Fixture" });
    const grinder = await libraryGrinder(model);
    await holds(one, grinder.id, { id: record.id, archived: false });
    await holds(two, grinder.id, { archived: false });
    return { record, grinder };
  }

  it("writes a Grinder created on a lab tablet to the lab's other tablet, through another instance, and to no cafe tablet", async () => {
    const { labLocation, one, two, cafe } = await lab("Created", 18001);
    const { record, grinder } = await enterGrinder(one, two, "Created DF64");
    expect(grinder).toMatchObject({ burrs: "SSP MP", burrType: "flat", archived: false, location: labLocation });
    expect((await viewGrinder(grinder.id)).content).toEqual({ model: "Created DF64", burrs: "SSP MP", burrSize: 64, burrType: "flat", notes: "Fixture", settingType: "numeric" });

    const written = heldGrinder(two, grinder.id)[0]!;
    expect(written).toMatchObject({ model: "Created DF64", burrs: "SSP MP", burrSize: 64, extras: { [GLOBAL_ID_KEY]: grinder.id } });
    expect(written.id).not.toBe(record.id);
    expect(grinderWrites(two)).toEqual(["POST /grinders"]);
    // The tablet that created it is written only its global id.
    expect(grinderWrites(one)).toEqual([`PUT /grinders/${String(record.id)}`]);
    // No cafe tablet holds it.
    expect(cafe.grinders()).toEqual([]);
    expect(grinderWrites(cafe)).toEqual([]);
  });

  it("takes a feed rate note saved on DYE2's grinders page into the Grinder, and writes it to the lab's other tablet in extras.feedRate, beside each record's other extras keys, and one set in the management interface to both (dye2-v0.1.35/grinders.json)", async () => {
    const { one, two } = await lab("Feed rate", 18101);
    const { record, grinder } = await enterGrinder(one, two, "Feed rate EG-1");
    // Another app's key in each tablet's record, as a Beanconqueror import leaves one.
    const otherKeys = async (tablet: SimulatedTablet, value: string) => {
      const held = heldGrinder(tablet, grinder.id)[0]!;
      await tablet.editGrinder(held.id, { extras: { ...(held.extras as Record_), bcUuid: value } });
    };
    await otherKeys(one, "fixture-bc-one");
    await otherKeys(two, "fixture-bc-two");
    // DYE2's grinders page on one saves the note in its record's extras, over the keys there (`buildGrinderBody`).
    expect((await editGrinderInDye2(one, String(record.id), { feedRate: "manual FF/MF/SF" })).status).toBe(200);
    await expect.poll(async () => (await viewGrinder(grinder.id)).content.feedRate).toBe("manual FF/MF/SF");
    const written = await holds(two, grinder.id, { extras: { [GLOBAL_ID_KEY]: grinder.id, bcUuid: "fixture-bc-two", feedRate: "manual FF/MF/SF" } });
    expect(written).not.toHaveProperty("feedRate");
    // Its own record keeps its keys, with a null for each of the range and defaults its form left blank, as v0.1.40 saves an edit.
    expect(heldGrinder(one, grinder.id)[0]!.extras).toEqual({ [GLOBAL_ID_KEY]: grinder.id, bcUuid: "fixture-bc-one", feedRate: "manual FF/MF/SF", ...NO_RANGE });
    // A null there is none, so no edit: the other tablet's record is written the note alone.
    expect(Object.keys(written.extras as Record_).sort()).toEqual(["bcUuid", GLOBAL_ID_KEY, "feedRate"].sort());
    // Set in the management interface, it reaches both, in extras, and the other keys stay.
    expect((await api.call("PATCH", `/grinders/${grinder.id}`, { content: { feedRate: "feeder RPM 200-1200" } })).status).toBe(200);
    await holds(one, grinder.id, { extras: { [GLOBAL_ID_KEY]: grinder.id, bcUuid: "fixture-bc-one", feedRate: "feeder RPM 200-1200", ...NO_RANGE } });
    await holds(two, grinder.id, { extras: { [GLOBAL_ID_KEY]: grinder.id, bcUuid: "fixture-bc-two", feedRate: "feeder RPM 200-1200" } });
    // Cleared on DYE2's grinders page, it is cleared everywhere.
    expect((await editGrinderInDye2(two, String(heldGrinder(two, grinder.id)[0]!.id), { feedRate: "" })).status).toBe(200);
    await expect.poll(async () => (await viewGrinder(grinder.id)).content.feedRate ?? null).toBeNull();
    await expect.poll(() => (heldGrinder(one, grinder.id)[0]!.extras as Record_).feedRate ?? null).toBeNull();
    expect(heldGrinder(one, grinder.id)[0]!.extras).toMatchObject({ [GLOBAL_ID_KEY]: grinder.id, bcUuid: "fixture-bc-one" });
  });

  it("takes a range and defaults typed on DYE2's grinders page into the Grinder, a lowest setting of 0 as 0, and writes them to the lab's other tablet in extras, beside each record's other extras keys, and those set in the management interface to both (dye2-v0.1.40/grinder-form.json)", async () => {
    const { one, two, cafe } = await lab("Range", 18111);
    const { record, grinder } = await enterGrinder(one, two, "Range EG-1");
    // Another app's key in each tablet's record, as a Beanconqueror import leaves one, and a feed rate note.
    for (const [tablet, value] of [[one, "fixture-bc-one"], [two, "fixture-bc-two"]] as const) {
      const held = heldGrinder(tablet, grinder.id)[0]!;
      await tablet.editGrinder(held.id, { extras: { ...(held.extras as Record_), bcUuid: value } });
    }
    expect((await editGrinderInDye2(one, String(record.id), { feedRate: "manual FF/MF/SF" })).status).toBe(200);
    await holds(two, grinder.id, { extras: { [GLOBAL_ID_KEY]: grinder.id, bcUuid: "fixture-bc-two", feedRate: "manual FF/MF/SF" } });

    // Typed on one: the setting's range, from 0, and its default, and the RPM's range.
    const typed = { settingMin: "0", settingMax: "10", settingDefault: "4", rpmMin: "400", rpmMax: "1200" };
    expect((await editGrinderInDye2(one, String(record.id), typed)).status).toBe(200);
    const range = { settingMin: 0, settingMax: 10, settingDefault: 4, rpmMin: 400, rpmMax: 1200 };
    await expect.poll(async () => (await viewGrinder(grinder.id)).content).toMatchObject(range);
    expect((await viewGrinder(grinder.id)).content).not.toHaveProperty("rpmDefault");
    const written = await holds(two, grinder.id, { extras: { [GLOBAL_ID_KEY]: grinder.id, bcUuid: "fixture-bc-two", feedRate: "manual FF/MF/SF", ...range } });
    // In extras alone: Decaid's record has no field for them.
    for (const field of Object.keys(NO_RANGE)) expect(written, field).not.toHaveProperty(field);
    expect(heldGrinder(one, grinder.id)[0]!.extras).toEqual({ [GLOBAL_ID_KEY]: grinder.id, bcUuid: "fixture-bc-one", feedRate: "manual FF/MF/SF", ...range, rpmDefault: null });
    expect(cafe.grinders()).toEqual([]);

    // Set in the management interface, they reach both, in extras, and the other keys stay. A default outside the range is taken as typed.
    expect((await api.call("PATCH", `/grinders/${grinder.id}`, { content: { rpmDefault: 900, settingDefault: 40, settingMax: null } })).status).toBe(200);
    for (const [tablet, bcUuid] of [[one, "fixture-bc-one"], [two, "fixture-bc-two"]] as const) {
      await holds(tablet, grinder.id, { extras: expect.objectContaining({ [GLOBAL_ID_KEY]: grinder.id, bcUuid, feedRate: "manual FF/MF/SF", settingMin: 0, settingDefault: 40, rpmMin: 400, rpmMax: 1200, rpmDefault: 900 }) });
      expect((heldGrinder(tablet, grinder.id)[0]!.extras as Record_).settingMax ?? null).toBeNull();
    }
    const content = (await viewGrinder(grinder.id)).content;
    expect(content).toMatchObject({ settingMin: 0, settingDefault: 40, rpmMin: 400, rpmMax: 1200, rpmDefault: 900 });
    expect(content).not.toHaveProperty("settingMax");

    // A lowest above a highest is refused, over what the Grinder holds, and changes nothing.
    const refusal = async (body: Record_) => {
      const response = await api.call("PATCH", `/grinders/${grinder.id}`, { content: body });
      return [response.status, ((await response.json()) as { message: string }).message];
    };
    expect(await refusal({ rpmMin: 1300 })).toEqual([400, "The lowest RPM cannot be above the highest"]);
    expect(await refusal({ settingMin: 5, settingMax: 4 })).toEqual([400, "The lowest setting cannot be above the highest"]);
    expect(await refusal({ settingType: "preset", settingDefault: 2 })).toEqual([400, "A Grinder with named positions holds no range or default for its setting"]);
    expect(await refusal({ rpmDefault: "fast" })).toEqual([400, ["rpmDefault must be a number"]]);
    expect((await viewGrinder(grinder.id)).content).toEqual(content);

    // Given named positions in the management interface, it holds no range or default for its setting; its RPM's stay.
    expect((await api.call("PATCH", `/grinders/${grinder.id}`, { content: { settingType: "preset", settingValues: ["Fine", "Coarse"] } })).status).toBe(200);
    const named = (await viewGrinder(grinder.id)).content;
    expect(named).toMatchObject({ settingType: "preset", rpmMin: 400, rpmMax: 1200, rpmDefault: 900 });
    for (const field of ["settingMin", "settingMax", "settingDefault"]) expect(named, field).not.toHaveProperty(field);
    for (const tablet of [one, two]) {
      await holds(tablet, grinder.id, { settingType: "preset", extras: expect.objectContaining({ rpmMin: 400, rpmMax: 1200, rpmDefault: 900 }) });
      await expect.poll(() => ["settingMin", "settingMax", "settingDefault"].map((field) => (heldGrinder(tablet, grinder.id)[0]!.extras as Record_)[field] ?? null)).toEqual([null, null, null]);
    }
  });

  it("clears a Grinder's setting range as DYE2's grinders page edits it to named positions, on the lab's other tablet too, and takes a grinder new on a tablet with its range", async () => {
    const { one, two } = await lab("Named", 18121);
    const { record, grinder } = await enterGrinder(one, two, "Named EG-1");
    expect((await editGrinderInDye2(one, String(record.id), { settingMin: "1", settingMax: "9", rpmDefault: "800" })).status).toBe(200);
    await holds(two, grinder.id, { extras: expect.objectContaining({ settingMin: 1, settingMax: 9, rpmDefault: 800 }) });

    const onTwo = String(heldGrinder(two, grinder.id)[0]!.id);
    expect((await editGrinderInDye2(two, onTwo, { settingType: "preset", settingValues: "Fine, Medium, Coarse" })).status).toBe(200);
    await expect.poll(async () => (await viewGrinder(grinder.id)).content.settingType).toBe("preset");
    const content = (await viewGrinder(grinder.id)).content;
    expect(content).toMatchObject({ settingValues: ["Fine", "Medium", "Coarse"], rpmDefault: 800 });
    for (const field of ["settingMin", "settingMax", "settingDefault"]) expect(content, field).not.toHaveProperty(field);
    await holds(one, grinder.id, { settingType: "preset", extras: expect.objectContaining({ rpmDefault: 800 }) });
    await expect.poll(() => ["settingMin", "settingMax"].map((field) => (heldGrinder(one, grinder.id)[0]!.extras as Record_)[field] ?? null)).toEqual([null, null]);

    // A grinder made on DYE2's page with a range joins the Library with it.
    expect((await editGrinderInDye2(one, null, { model: "Named Ranged", settingMin: "0", settingMax: "50", rpmDefault: "700" })).status).toBe(201);
    const ranged = await libraryGrinder("Named Ranged");
    expect((await viewGrinder(ranged.id)).content).toMatchObject({ model: "Named Ranged", settingMin: 0, settingMax: 50, rpmDefault: 700 });
    await holds(two, ranged.id, { extras: expect.objectContaining({ settingMin: 0, settingMax: 50, rpmDefault: 700 }) });
  });

  it("Archives a Grinder deleted or archived on one lab tablet, archiving it on the lab's other tablet, never deleting it, and restores it when un-archived", async () => {
    const { one, two } = await lab("Deleted", 18011);
    const deleted = await enterGrinder(one, two, "Deleted Niche");

    await one.deleteGrinder(deleted.record.id);
    await expect.poll(async () => (await libraryGrinder("Deleted Niche")).archived).toBe(true);
    // The list and the read of it say when it was Archived, and by the Machine whose tablet deleted it (#740).
    const byTablet = { archivedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), archivedBy: { machine: { id: expect.any(String), name: "Deleted lab 1" }, tabletId: expect.any(String), barista: null, account: null, connectedApp: null } };
    expect(await libraryGrinder("Deleted Niche")).toMatchObject(byTablet);
    expect(await viewGrinder(deleted.grinder.id)).toMatchObject(byTablet);
    const archived = await holds(two, deleted.grinder.id, { archived: true });
    expect(two.writes.some((write) => write.startsWith("DELETE"))).toBe(false);
    // The tablet that deleted it holds it no more, and is not written it again.
    expect(heldGrinder(one, deleted.grinder.id)).toEqual([]);
    expect(grinderWrites(one).filter((write) => write.startsWith("POST "))).toEqual([]);

    // Un-archived on the other tablet, it is restored: offered at the lab again, it is written again to the tablet that deleted it.
    await two.editGrinder(archived.id, { archived: false });
    await expect.poll(async () => (await libraryGrinder("Deleted Niche")).archived).toBe(false);
    expect(await viewGrinder(deleted.grinder.id)).toMatchObject({ archivedAt: null, archivedBy: null });
    await holds(one, deleted.grinder.id, { archived: false });

    // Another archived on a tablet is archived on the other, and un-archived there once un-archived on the first.
    const { record, grinder } = await enterGrinder(one, two, "Archived EK43");
    await one.editGrinder(record.id, { archived: true });
    await expect.poll(async () => (await libraryGrinder("Archived EK43")).archived).toBe(true);
    expect((await viewGrinder(grinder.id)) as unknown).toMatchObject({ archivedAt: expect.any(String), archivedBy: { machine: { name: "Deleted lab 1" }, account: null } });
    await holds(two, grinder.id, { archived: true });
    await one.editGrinder(record.id, { archived: false });
    await expect.poll(async () => (await libraryGrinder("Archived EK43")).archived).toBe(false);
    await holds(two, grinder.id, { archived: false });
  });

  it("Archives a Grinder archived on a tablet just before the server wrote its global id, which kept it archived, rather than undoing it", async () => {
    const labLocation = await api.createLocation("Kept lab", "America/Chicago");
    const first = await api.createMachine("Kept lab 1", labLocation.id);
    const second = await api.createMachine("Kept lab 2", labLocation.id);
    let archived = false;
    // A barista archives the grinder on the tablet just as the plugin reads it to write its global id.
    const one: SimulatedTablet = load(first, "18071", {
      apiDelayMs: (method, path) => {
        if (!archived && method === "GET" && /^\/grinders\/[^/?]+$/.test(path)) {
          archived = true;
          void one.callApi("PUT", path, { archived: true });
        }
        return 0;
      },
    });
    const two = load(second, "18072", { instance: other });
    await api.waitForOnline(first, second);
    const record = await one.addGrinder({ model: "Kept Mythos", burrs: "Mythos 75mm" });
    const grinder = await libraryGrinder("Kept Mythos");

    // The answer showed it archived, which the write did not set: the Grinder is Archived, and archived on the other tablet.
    await expect.poll(async () => (await libraryGrinder("Kept Mythos")).archived).toBe(true);
    expect(archived).toBe(true);
    await holds(one, grinder.id, { id: record.id, archived: true, extras: { [GLOBAL_ID_KEY]: grinder.id } });
    await holds(two, grinder.id, { archived: true });
    expect(grinderWrites(one)).toEqual([`PUT /grinders/${String(record.id)}`]);
    expect((await libraryGrinder("Kept Mythos")).archived).toBe(true);
  });

  it("keeps two Grinders of the same model at two Locations two Grinders, each written only at its own", async () => {
    const { labLocation, cafeLocation, one, two, cafe } = await lab("Same", 18031);
    await one.addGrinder({ model: "Same ZP6", burrType: "conical" });
    await cafe.addGrinder({ model: "Same ZP6", burrType: "conical" });
    await expect.poll(async () => (await grindersOf("Same ZP6")).map((grinder) => grinder.location?.name)).toEqual([cafeLocation.name, labLocation.name]);
    const [atCafe, atLab] = await grindersOf("Same ZP6");
    expect(atCafe!.id).not.toBe(atLab!.id);
    await holds(one, atLab!.id, { archived: false });
    await holds(two, atLab!.id, { archived: false });
    await holds(cafe, atCafe!.id, { archived: false });
    // Each tablet holds its own Location's only.
    expect(heldGrinder(cafe, atLab!.id)).toEqual([]);
    expect(heldGrinder(two, atCafe!.id)).toEqual([]);
    expect(two.grinders()).toHaveLength(1);
  });

  it("adds the grinders a tablet held before its Machine had a Location to the Location it joins, which had none, but not one archived there, and writes it the others", async () => {
    const location = await api.createLocation("Joined lab", "UTC");
    const first = await api.createMachine("Joined lab 1", location.id);
    const second = await api.createMachine("Joined lab 2", location.id);
    const own = derivedDe1Pro({ serial: "18041" })["/grinders"] as Record_[];
    const [archived] = simulatedLibrary()["/grinders"] as Record_[];
    const one = load(first, "18041", { grinders: [...own, archived!] });
    const two = load(second, "18042", { instance: other });
    await api.waitForOnline(first, second);
    for (const record of own) {
      const grinder = await libraryGrinder(String(record.model));
      expect(grinder.location).toEqual(location);
      await holds(two, grinder.id, { model: record.model, archived: false });
    }
    // The one it archived stays out of the Library, archived on it with no global id, and no other tablet is written it.
    expect(await grindersOf(String(archived!.model))).toEqual([]);
    const kept = one.grinders().find((record) => record.id === archived!.id)!;
    expect(kept.archived).toBe(true);
    expect(globalIdOf(kept)).toBeNull();
    expect(grinderWrites(two)).toEqual(["POST /grinders", "POST /grinders"]);
  });

  it("Archives nothing for a tablet whose Decaid data was reset, and writes it its Location's Grinders", async () => {
    const location = await api.createLocation("Reset grinder lab", "UTC");
    const first = await api.createMachine("Reset grinder lab 1", location.id);
    const second = await api.createMachine("Reset grinder lab 2", location.id);
    const one = load(first, "18051");
    const storage = new PluginStorage();
    const two = load(second, "18052", { storage });
    await api.waitForOnline(first, second);
    const { grinder } = await enterGrinder(one, two, "Reset Mazzer");

    // Its Decaid data reset, the tablet has a new tablet id, and no grinders: none was deleted there.
    await two.unload();
    await api.waitForMachine(second.machine.name, (viewed) => !viewed.online);
    storage.clear();
    const reset = load(second, "18052", { storage });
    await holds(reset, grinder.id, { archived: false });
    expect((await libraryGrinder("Reset Mazzer")).archived).toBe(false);
    expect(grinderWrites(reset)).toEqual(["POST /grinders"]);
  });

  it("changes nothing at another Location for a moved tablet un-archiving or deleting its old Location's Grinder, which stays archived on it", async () => {
    const { one, two, cafeLocation, machines } = await lab("Moved", 18061);
    const { record, grinder } = await enterGrinder(one, two, "Moved Kafatek");

    // Moved to the cafe, the second lab tablet has the lab's Grinder archived, as the cafe does not offer it.
    expect((await api.call("POST", `/machines/${machines[1].machine.id}/location-history`, { locationId: cafeLocation.id })).status).toBe(201);
    const moved = await holds(two, grinder.id, { archived: true });
    expect((await libraryGrinder("Moved Kafatek")).archived).toBe(false);
    await one.editGrinder(record.id, { archived: true });
    await expect.poll(async () => (await libraryGrinder("Moved Kafatek")).archived).toBe(true);

    // Un-archived at the cafe, it is not restored: it belongs to the lab, so the tablet is written it archived again.
    const writes = grinderWrites(two).length;
    await two.editGrinder(moved.id, { archived: false });
    await expect.poll(() => grinderWrites(two).length).toBeGreaterThan(writes);
    await holds(two, grinder.id, { archived: true });
    expect((await libraryGrinder("Moved Kafatek")).archived).toBe(true);

    // Restored at the lab, it stays archived at the cafe, and deleting it there, where it was held archived, Archives nothing.
    await one.editGrinder(record.id, { archived: false });
    await expect.poll(async () => (await libraryGrinder("Moved Kafatek")).archived).toBe(false);
    await two.deleteGrinder(moved.id);
    // Its report without it is taken in as it is stored.
    await expect.poll(async () => reportedGrinders(machines[1])).toEqual([]);
    expect(await libraryGrinder("Moved Kafatek")).toMatchObject({ archived: false, location: { name: "Moved lab" } });
    expect(heldGrinder(one, grinder.id)).toEqual([expect.objectContaining({ archived: false })]);
    expect(two.grinders()).toEqual([]);
  });
});
