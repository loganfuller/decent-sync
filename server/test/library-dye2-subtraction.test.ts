import { globalIdOf } from "@decent-sync/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdminApi, type CreatedMachine, type LocationView } from "./support/admin-api.js";
import { LoadedTablets, emptyLibrary } from "./support/loaded-tablets.js";
import { shotFixture } from "./support/shot-fixtures.js";
import type { SimulatedTablet } from "./support/simulated-tablet.js";
import { type TestServer, startTestServer } from "./support/test-server.js";

// Seam 1 for ticket #782 (ADR-0037): from v0.1.44 DYE2 lowers a batch's
// `weightRemaining` on its tablet by the dose of each Shot Decaid stores
// (`decrementBatchForShot` in dye2:dye2-plugin/src/utils/batch-weight.ts),
// which the server takes as no weight a barista entered, whichever of the
// Shot and the record reaches it first. Simulated tablets running the built
// plugin, two at one Location, each on its own server instance sharing one
// database; the test subtracts on a tablet's record as DYE2 does. Serials
// are made up, from 78201.

type Record_ = Record<string, unknown>;

interface AtLocation {
  location: LocationView;
  remainingWeight: number | null;
  entered: { weight: number; at: string } | null;
  used: { shots: number; weight: number } | null;
}

interface BatchView {
  id: string;
  locations: AtLocation[];
  finished: { location: LocationView }[];
}

interface Version {
  fields: Record_;
  location: LocationView | null;
  editedAt: string;
  source: { machine: { id: string } | null };
}

interface Bar {
  location: LocationView;
  machine: CreatedMachine;
  tablet: SimulatedTablet;
  serial: string;
}

const env = { SYNC_HELLO_TIMEOUT_SECONDS: "2", SYNC_HEARTBEAT_SECONDS: "1" };
const WAIT = { timeout: 20_000 };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("DYE2's own subtraction of a Shot's dose from a batch's weight is no weight entered", { timeout: 120_000 }, () => {
  let server: TestServer;
  let other: TestServer;
  let api: AdminApi;
  /** The bar's two Machines, the second connected through the other instance. */
  let one: Bar;
  let two: Bar;
  let bean: string;
  const tablets = new LoadedTablets();
  let serials = 78200;
  let shots = 0;

  async function machineAt(location: LocationView, name: string, instance: TestServer): Promise<Bar> {
    const machine = await api.createMachine(name, location.id);
    const serial = String(++serials);
    const tablet = tablets.syncing(machine, instance, { api: emptyLibrary(serial) });
    await api.waitForOnline(machine);
    return { location, machine, tablet, serial };
  }

  beforeAll(async () => {
    server = await startTestServer({ env });
    other = await startTestServer({ env, sharing: server });
    api = await AdminApi.setUp(server.url);
    const bar = await api.createLocation("Subtracting bar", "America/Chicago");
    one = await machineAt(bar, "Subtracting bar 1", server);
    two = await machineAt(bar, "Subtracting bar 2", other);
    bean = (await api.send<{ bean: { id: string } }>("POST", "/beans", { content: { roaster: "Roux", name: "Subtracted Guji" } }, 201)).bean.id;
  });
  afterAll(async () => {
    await tablets.unloadAll();
    await other?.stop();
    await server?.stop();
  });

  const getBatch = async (id: string) => (await api.get<{ batch: BatchView }>(`/bean-batches/${id}`)).batch;
  const atBar = (batch: BatchView) => batch.locations.find((here) => here.location.id === one.location.id);
  const history = (id: string) => api.get<{ versions: Version[]; lostEdits: unknown[] }>(`/bean-batches/${id}/history`);
  const held = (tablet: SimulatedTablet, id: string) => tablet.batches().find((record) => globalIdOf(record) === id);
  const weightOn = (place: Bar, id: string) => held(place.tablet, id)?.weightRemaining;
  const holds = async (id: string, weight: number | null, ...places: Bar[]) => {
    for (const place of places) await expect.poll(() => weightOn(place, id) ?? null, WAIT).toBe(weight);
  };
  /** The versions of the batch's history that set a weight. */
  const weights = async (id: string) => (await history(id)).versions.filter((version) => "remainingWeight" in version.fields);

  /** A batch of the Bean at the bar, of that roasted weight, with the weight given entered there, if any, once both tablets hold it. */
  async function batchAtBar(remainingWeight?: number, roasted?: number): Promise<string> {
    const entry = { locationId: one.location.id, ...(remainingWeight === undefined ? {} : { remainingWeight }) };
    const content = roasted === undefined ? {} : { weight: roasted };
    const { batch } = await api.send<{ batch: BatchView }>("POST", "/bean-batches", { beanId: bean, content, locations: [entry] }, 201);
    for (const place of [one, two]) {
      await expect.poll(() => held(place.tablet, batch.id) !== undefined && (remainingWeight === undefined || weightOn(place, batch.id) === remainingWeight), WAIT).toBe(true);
    }
    return batch.id;
  }

  /** The Shot a Machine pulls with the batch in its Workflow, named by its tablet's own id for it, measuring that dose. */
  function shotOf(place: Bar, batchId: string, dose: number, pulledAt: Date): Record_ {
    const fixture = shotFixture();
    const workflow = fixture.workflow as Record_;
    const { actualDoseWeight, ...annotations } = (fixture.annotations ?? {}) as Record_;
    return {
      ...fixture,
      id: `subtracted-${++shots}`,
      timestamp: pulledAt.toISOString(),
      annotations: { ...annotations, actualDoseWeight: dose },
      workflow: {
        ...workflow,
        machine: { ...(workflow.machine as Record_), serialNumber: place.serial },
        context: { ...(workflow.context as Record_), beanBatchId: held(place.tablet, batchId)!.id },
      },
    };
  }

  /** Lowers the record's weight by the dose on the tablet, as DYE2 v0.1.44 does once Decaid has stored a Shot of the batch. */
  async function subtract(place: Bar, batchId: string, dose: number): Promise<number> {
    const record = held(place.tablet, batchId)!;
    const from = (record.weightRemaining ?? record.weight) as number;
    const left = Math.max(0, Math.round((from - dose) * 10) / 10);
    await place.tablet.editBatch(record.id, { weightRemaining: left });
    return left;
  }

  /** A Shot pulled now on the Machine, which DYE2 subtracts on its tablet before the plugin has sent it. */
  async function pullSubtracted(place: Bar, batchId: string, dose: number): Promise<void> {
    const shot = shotOf(place, batchId, dose, new Date());
    // Decaid stores a Shot after it was pulled, and DYE2 subtracts it after that: the record is timed later than the Shot.
    await pause(20);
    await subtract(place, batchId, dose);
    place.tablet.pullShot(shot);
  }

  it("enters nothing for a Shot DYE2 subtracted on its tablet, on either instance, and leaves every tablet there holding the Remaining Weight", async () => {
    const id = await batchAtBar(400);
    const before = { weights: await weights(id), entered: atBar(await getBatch(id))!.entered };

    await pullSubtracted(one, id, 18);
    await holds(id, 382, one, two);
    await pullSubtracted(two, id, 19.5);
    await holds(id, 362.5, two, one);
    await expect.poll(async () => atBar(await getBatch(id))?.used, WAIT).toEqual({ shots: 2, weight: 37.5 });

    // Long enough for a weight held back to have been entered, were either one.
    await pause(11_000);
    expect(atBar(await getBatch(id))).toMatchObject({ remainingWeight: 362.5, entered: before.entered, used: { shots: 2, weight: 37.5 } });
    expect(await weights(id)).toEqual(before.weights);
    expect((await history(id)).lostEdits).toEqual([]);
    await holds(id, 362.5, one, two);
  });

  it("enters nothing where the tablet's record of the batch reaches the server before the Shots do, several of them subtracted", async () => {
    const id = await batchAtBar(300);
    const before = { weights: await weights(id), entered: atBar(await getBatch(id))!.entered };

    // Three Shots pulled and subtracted before the plugin sends any, as while the tablet could not reach the server.
    const pulled = [18, 18.4, 20].map((dose, index) => ({ dose, shot: shotOf(one, id, dose, new Date(Date.now() + index)) }));
    await pause(20);
    for (const { dose } of pulled) await subtract(one, id, dose);
    expect(weightOn(one, id)).toBe(243.6);
    // The record is reported, and its weight held back, as no stored Shot explains it.
    await pause(1_500);
    expect(atBar(await getBatch(id))).toMatchObject({ remainingWeight: 300, entered: before.entered });
    expect(weightOn(one, id)).toBe(243.6);

    for (const { shot } of pulled) one.tablet.pullShot(shot);
    await holds(id, 243.6, one, two);
    await pause(11_000);
    expect(atBar(await getBatch(id))).toMatchObject({ remainingWeight: 243.6, entered: before.entered, used: { shots: 3, weight: 56.4 } });
    expect(await weights(id)).toEqual(before.weights);
    expect((await history(id)).lostEdits).toEqual([]);
  });

  it("enters nothing for a dose DYE2 takes off a weight the server had already lowered, and writes the tablet the Remaining Weight", async () => {
    const id = await batchAtBar(400);
    const before = await weights(id);
    one.tablet.pullShot(shotOf(one, id, 18, new Date()));
    await holds(id, 382, one, two);

    // DYE2 reads the record only after the server's write, and takes the dose off again.
    expect(await subtract(one, id, 18)).toBe(364);
    await holds(id, 382, one);
    await pause(11_000);
    expect(atBar(await getBatch(id))).toMatchObject({ remainingWeight: 382, used: { shots: 1, weight: 18 } });
    expect(await weights(id)).toEqual(before);
    await holds(id, 382, one, two);
  });

  it("leaves a batch untracked at its Location untracked where DYE2 subtracts from its roasted weight", async () => {
    // A batch created with a roasted weight starts tracked from it: its weight is cleared, and with it each tablet's record's.
    const id = await batchAtBar(undefined, 250);
    expect((await api.call("PUT", `/bean-batches/${id}/locations/${one.location.id}`, { remainingWeight: null })).status).toBe(200);
    await holds(id, null, one, two);
    expect(atBar(await getBatch(id))).toMatchObject({ remainingWeight: null });
    const before = await weights(id);

    // DYE2 subtracts from the roasted weight where the record holds none.
    await pullSubtracted(one, id, 18);
    await pause(11_000);
    expect(atBar(await getBatch(id))).toMatchObject({ remainingWeight: null });
    expect(await weights(id)).toEqual(before);
    // The record holds no weight again.
    await holds(id, null, one, two);
  });

  it("judges a weight held back as it was first reported, though its record is archived before it is judged", async () => {
    const id = await batchAtBar(400);
    // Weighed on the second tablet, lower than its record held, so held back.
    await two.tablet.editBatch(held(two.tablet, id)!.id, { weightRemaining: 350 });
    await pause(1_000);
    // A Shot pulled on the first tablet since, which counts against the weight entered before it.
    one.tablet.pullShot(shotOf(one, id, 18, new Date()));
    await pause(1_000);
    // The second tablet's barista archives the record, its weight unchanged, while the weight is still held back.
    await two.tablet.editBatch(held(two.tablet, id)!.id, { archived: true });
    await expect.poll(async () => (await weights(id)).some((version) => version.fields.remainingWeight === 350), WAIT).toBe(true);
    // Entered when it was weighed, not when its record was archived: the Shot pulled between the two counts against it.
    const { versions } = await history(id);
    const entered = versions.find((version) => version.fields.remainingWeight === 350)!;
    const finished = versions.find((version) => version.fields.atLocation === false)!;
    expect(Date.parse(entered.editedAt)).toBeLessThan(Date.parse(finished.editedAt) - 1_500);
    expect((await getBatch(id)).finished).toMatchObject([{ location: { id: one.location.id } }]);
  });

  it("enters a weight held back at the Location it was reported at, though its Machine has moved to another before it is judged", async () => {
    const id = await batchAtBar(400);
    const elsewhere = await api.createLocation("Subtracting annex", "America/Chicago");
    const mover = await machineAt(one.location, "Subtracting bar mover", server);
    await holds(id, 400, mover);
    await mover.tablet.editBatch(held(mover.tablet, id)!.id, { weightRemaining: 350 });
    await pause(1_000);
    expect(atBar(await getBatch(id))).toMatchObject({ remainingWeight: 400 });
    await api.send("POST", `/machines/${mover.machine.machine.id}/location-history`, { locationId: elsewhere.id }, 201);
    await expect.poll(async () => atBar(await getBatch(id))?.entered?.weight, WAIT).toBe(350);
    expect((await weights(id))[0]).toMatchObject({ fields: { remainingWeight: 350 }, source: { machine: { id: mover.machine.machine.id } } });
    await holds(id, 350, one, two);
  });

  it("counts the Shots pulled since a weight held back against it, where DYE2 subtracts one of them from it before it is judged", async () => {
    const id = await batchAtBar(400);
    // Weighed on the first tablet, lower than its record held, so held back.
    await one.tablet.editBatch(held(one.tablet, id)!.id, { weightRemaining: 350 });
    await pause(1_000);
    // A Shot on the other tablet, then one on this tablet, which DYE2 subtracts from the weight just entered.
    two.tablet.pullShot(shotOf(two, id, 18, new Date()));
    await pause(500);
    await pullSubtracted(one, id, 18);
    expect(weightOn(one, id)).toBe(332);
    // The record is reported again, its weight as DYE2 left it, before the weight held back is judged.
    await pause(1_000);
    await one.tablet.editBatch(held(one.tablet, id)!.id, { roastLevel: "light" });
    await expect.poll(async () => atBar(await getBatch(id))?.entered?.weight, WAIT).toBe(350);
    // Entered as it was weighed, before both Shots, each of which counts against it.
    expect(atBar(await getBatch(id))).toMatchObject({ remainingWeight: 314, entered: { weight: 350 }, used: { shots: 2, weight: 36 } });
    expect((await weights(id)).filter((version) => version.source.machine !== null).map((version) => version.fields.remainingWeight)).toEqual([350]);
    await holds(id, 314, one, two);
  });

  it("enters a weight changed at the Location its Machine has moved to there, and the one held back at the Location it left there", async () => {
    const id = await batchAtBar(400);
    const elsewhere = await api.createLocation("Subtracting depot", "America/Chicago");
    const mover = await machineAt(one.location, "Subtracting bar second mover", server);
    await holds(id, 400, mover);
    const local = held(mover.tablet, id)!.id;
    await mover.tablet.editBatch(local, { weightRemaining: 350 });
    await pause(1_000);
    await api.send("POST", `/machines/${mover.machine.machine.id}/location-history`, { locationId: elsewhere.id }, 201);
    // Joined there, its record of the batch, which is not there, is archived; then its barista changes the weight again.
    await expect.poll(() => held(mover.tablet, id)?.archived, WAIT).toBe(true);
    await mover.tablet.editBatch(local, { weightRemaining: 300 });
    await expect.poll(async () => atBar(await getBatch(id))?.entered?.weight, WAIT).toBe(350);
    await pause(2_000);
    const entered = (await weights(id)).filter((version) => version.source.machine?.id === mover.machine.machine.id);
    expect(entered.map((version) => [version.fields.remainingWeight, version.location?.id]).sort()).toEqual([
      [300, elsewhere.id],
      [350, one.location.id],
    ]);
    expect(atBar(await getBatch(id))).toMatchObject({ remainingWeight: 350, entered: { weight: 350 } });
  });

  it("enters a weight held back on a record its tablet deletes before it is judged", async () => {
    const id = await batchAtBar(400);
    const local = held(two.tablet, id)!.id;
    await two.tablet.editBatch(local, { weightRemaining: 350 });
    await pause(1_000);
    expect((await two.tablet.callApi("DELETE", `/bean-batches/${String(local)}`)).status).toBeLessThan(300);
    await expect.poll(async () => (await getBatch(id)).finished.length, WAIT).toBe(1);
    await pause(11_000);
    expect((await weights(id)).filter((version) => version.source.machine !== null).map((version) => version.fields.remainingWeight)).toEqual([350]);
  });

  it("still takes a weight cleared on a tablet as entered, at once, leaving the batch untracked there", async () => {
    const id = await batchAtBar(400);
    await one.tablet.editBatch(held(one.tablet, id)!.id, { weightRemaining: null });
    await expect.poll(async () => atBar(await getBatch(id))?.remainingWeight, { timeout: 5_000 }).toBe(null);
    expect((await weights(id))[0]).toMatchObject({ fields: { remainingWeight: null }, source: { machine: { id: one.machine.machine.id } } });
    await holds(id, null, one, two);
  });

  it("enters nothing for a weight held back that its barista sets back to the one it replaced before it is judged", async () => {
    const id = await batchAtBar(400);
    const before = await weights(id);
    const local = held(one.tablet, id)!.id;
    await one.tablet.editBatch(local, { weightRemaining: 350 });
    await pause(1_000);
    await one.tablet.editBatch(local, { weightRemaining: 400 });
    await pause(11_000);
    expect(await weights(id)).toEqual(before);
    expect(atBar(await getBatch(id))).toMatchObject({ remainingWeight: 400 });
    // Nothing is held back any more: a weight entered since is taken as any is.
    await one.tablet.editBatch(local, { weightRemaining: 410 });
    await expect.poll(async () => atBar(await getBatch(id))?.entered?.weight, { timeout: 5_000 }).toBe(410);
  });

  it("finishes nothing where DYE2 takes a batch to zero, and still takes a lower weight no Shot explains as entered", async () => {
    const id = await batchAtBar(30);
    await pullSubtracted(one, id, 18);
    await holds(id, 12, one, two);
    await pullSubtracted(one, id, 18.5);
    await holds(id, 0, one, two);
    await pause(11_000);
    const batch = await getBatch(id);
    expect(atBar(batch)).toMatchObject({ remainingWeight: 0, entered: { weight: 30 } });
    expect(batch.finished).toEqual([]);
    expect(held(one.tablet, id)?.archived).toBe(false);

    // A barista weighs another batch: lower than its record held, and no Shot's dose, so entered once no Shot has explained it.
    const weighed = await batchAtBar(400);
    await pullSubtracted(one, weighed, 18);
    await holds(weighed, 382, one, two);
    await two.tablet.editBatch(held(two.tablet, weighed)!.id, { weightRemaining: 371.3 });
    await expect.poll(async () => atBar(await getBatch(weighed))?.entered?.weight, WAIT).toBe(371.3);
    expect((await weights(weighed))[0]).toMatchObject({ fields: { remainingWeight: 371.3 }, source: { machine: { id: two.machine.machine.id } } });
    await holds(weighed, 371.3, one, two);
  });
});
