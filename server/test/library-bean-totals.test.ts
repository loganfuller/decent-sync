import { PrismaPg } from "@prisma/adapter-pg";
import { globalIdOf } from "@decent-sync/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { BeanBatchesService } from "../src/library/bean-batches.service.js";
import { BeansService } from "../src/library/beans.service.js";
import type { PrismaService } from "../src/prisma.service.js";
import { AdminApi, type LocationView, admin, signIn } from "./support/admin-api.js";
import { ASSISTANT_ENV, Assistant, type TestApp, serveTestApp } from "./support/assistants.js";
import { LoadedTablets, emptyLibrary } from "./support/loaded-tablets.js";
import { shotFixture } from "./support/shot-fixtures.js";
import type { SimulatedTablet } from "./support/simulated-tablet.js";
import { type TestServer, adminDatabaseUrl, startTestServer } from "./support/test-server.js";

// Seam 1, the REST API and the assistant tools for ticket #764: each Bean,
// listed or read, says how many of its Bean Batches are at a Location now and
// the sum of their Remaining Weights over the Locations that track them,
// worked out as Remaining Weight is (ADR-0037). Shots are pulled on a
// simulated tablet running the built plugin. Its serial is made up, 76401.

type Record_ = Record<string, unknown>;

interface Held {
  batchesAtLocation: number;
  totalRemainingWeight: number | null;
}

interface BatchView {
  id: string;
  archived: boolean;
  locations: { location: LocationView; remainingWeight: number | null }[];
  totalRemainingWeight: number | null;
}

interface BeanView extends Held {
  id: string;
  archived: boolean;
  batches: BatchView[];
}

const env = { ...ASSISTANT_ENV, SYNC_HELLO_TIMEOUT_SECONDS: "2", SYNC_HEARTBEAT_SECONDS: "1" };
const SERIAL = "76401";

describe("What a Bean's batches hold, on each Bean listed or read", { timeout: 120_000 }, () => {
  let server: TestServer;
  let api: AdminApi;
  let app: TestApp;
  let assistant: Assistant;
  /** A Location with a Machine whose tablet is online, where Shots are pulled, and one with none. */
  let lab: LocationView;
  let cafe: LocationView;
  let tablet: SimulatedTablet;
  const tablets = new LoadedTablets();
  let shots = 0;
  let beans = 0;

  beforeAll(async () => {
    server = await startTestServer({ env });
    api = await AdminApi.setUp(server.url);
    app = await serveTestApp();
    assistant = await Assistant.connect(server.url, app, await signIn(server.url, admin));
    lab = await api.createLocation("Totals lab", "America/Chicago");
    cafe = await api.createLocation("Totals cafe", "America/Chicago");
    const machine = await api.createMachine("Totals lab bar", lab.id);
    tablet = tablets.syncing(machine, server, { api: emptyLibrary(SERIAL) });
    await api.waitForOnline(machine);
  });
  afterAll(async () => {
    await assistant?.close();
    await tablets.unloadAll();
    await app?.close();
    await server?.stop();
  });

  const newBean = async () => (await api.send<{ bean: BeanView }>("POST", "/beans", { content: { roaster: "Roux", name: `Totalled ${++beans}` } }, 201)).bean.id;
  /** A batch of the Bean created at the Location, with the weight given, or untracked there with none. */
  const batchAt = async (bean: string, location: LocationView, remainingWeight?: number) =>
    (await api.send<{ batch: BatchView }>("POST", "/bean-batches", { beanId: bean, content: {}, locations: [{ locationId: location.id, ...(remainingWeight === undefined ? {} : { remainingWeight }) }] }, 201)).batch.id;
  const put = async (batch: string, location: LocationView, body: Record_) => expect((await api.call("PUT", `/bean-batches/${batch}/locations/${location.id}`, body)).status).toBe(200);
  const read = async (bean: string) => (await api.get<{ bean: BeanView }>(`/beans/${bean}`)).bean;
  const listed = async (bean: string) => (await api.get<{ beans: BeanView[] }>("/beans")).beans.find((each) => each.id === bean)!;
  const held = ({ batchesAtLocation, totalRemainingWeight }: Held): Held => ({ batchesAtLocation, totalRemainingWeight });

  /**
   * What the Bean holds, which must be the same in the REST list, the REST
   * read and both assistant tools, and the same as the line beside the title
   * of its Batches card, which the page counts from the batches of its read.
   */
  async function heldBy(bean: string): Promise<Held> {
    const one = await read(bean);
    const here = one.archived ? [] : one.batches.filter((batch) => !batch.archived && batch.locations.length > 0);
    const totals = here.flatMap((batch) => (batch.totalRemainingWeight === null ? [] : [batch.totalRemainingWeight]));
    const line: Held = { batchesAtLocation: here.length, totalRemainingWeight: totals.length === 0 ? null : Math.round(totals.reduce((sum, total) => sum + total, 0) * 10) / 10 };
    expect(held(one), "the read against its own batches").toEqual(line);
    expect(held(await listed(bean)), "the list").toEqual(line);
    const got = await assistant.call<{ bean: Held }>("get_library_item", { kind: "bean", id: bean });
    expect(held(got.bean), "get_library_item").toEqual(line);
    const found = await assistant.call<{ beans: (Held & { id: string })[] }>("find_library_items", { kind: "bean", limit: 50, ...(one.archived ? { archived: true } : {}) });
    expect(held(found.beans.find((each) => each.id === bean)!), "find_library_items").toEqual(line);
    return line;
  }

  /** Pulls a Shot at the lab with the batch in its Workflow and the dose measured, and waits until the server has linked it. */
  async function pull(batch: string, actual: number): Promise<void> {
    await expect.poll(() => tablet.batches().some((record) => globalIdOf(record) === batch), { timeout: 15_000 }).toBe(true);
    const id = `totals-${++shots}`;
    const fixture = shotFixture();
    const workflow = fixture.workflow as Record_;
    tablet.pullShot({
      ...fixture,
      id,
      timestamp: new Date(Date.now() + 60_000).toISOString(),
      annotations: { ...((fixture.annotations ?? {}) as Record_), actualDoseWeight: actual },
      workflow: {
        ...workflow,
        machine: { ...(workflow.machine as Record_), serialNumber: SERIAL },
        context: { ...(workflow.context as Record_), beanBatchId: tablet.batches().find((record) => globalIdOf(record) === batch)!.id },
      },
    });
    await expect.poll(async () => ((await (await api.call("GET", `/shots/${id}`)).json()) as { shot?: { beanBatch: { id: string } | null } }).shot?.beanBatch?.id, { timeout: 15_000 }).toBe(batch);
  }

  it("gives none and a null total for a Bean with no batch, and counts an untracked batch with no weight, which is not zero", async () => {
    const bean = await newBean();
    expect(await heldBy(bean)).toEqual({ batchesAtLocation: 0, totalRemainingWeight: null });
    await batchAt(bean, cafe);
    expect(await heldBy(bean)).toEqual({ batchesAtLocation: 1, totalRemainingWeight: null });
    await batchAt(bean, lab);
    expect(await heldBy(bean)).toEqual({ batchesAtLocation: 2, totalRemainingWeight: null });
  });

  it("sums tracked batches, leaves an untracked one out of the weight while counting it, and counts a batch at several Locations once with its weight over those that track it", async () => {
    const bean = await newBean();
    const first = await batchAt(bean, lab, 1000);
    expect(await heldBy(bean)).toEqual({ batchesAtLocation: 1, totalRemainingWeight: 1000 });
    await batchAt(bean, cafe, 250.5);
    expect(await heldBy(bean)).toEqual({ batchesAtLocation: 2, totalRemainingWeight: 1250.5 });
    // Mixed: an untracked batch is one more batch and no more weight.
    const untracked = await batchAt(bean, cafe);
    expect(await heldBy(bean)).toEqual({ batchesAtLocation: 3, totalRemainingWeight: 1250.5 });
    // The first at a second Location with a weight: still one batch, both weights.
    await put(first, cafe, { atLocation: true, remainingWeight: 500 });
    expect(await heldBy(bean)).toEqual({ batchesAtLocation: 3, totalRemainingWeight: 1750.5 });
    // The untracked one at a second Location that tracks it: that Location's weight alone.
    await put(untracked, lab, { atLocation: true, remainingWeight: 40 });
    expect(await heldBy(bean)).toEqual({ batchesAtLocation: 3, totalRemainingWeight: 1790.5 });
  });

  it("works the weights out as Remaining Weight is, less the Shots pulled and unchanged by a Batch Move between Locations, not from what was entered", async () => {
    const bean = await newBean();
    const batch = await batchAt(bean, lab, 1000);
    await pull(batch, 18.5);
    expect(await heldBy(bean)).toEqual({ batchesAtLocation: 1, totalRemainingWeight: 981.5 });
    await api.send("POST", `/bean-batches/${batch}/moves`, { fromLocationId: lab.id, toLocationId: cafe.id, amount: 400 });
    expect((await read(bean)).batches[0]!.locations.map((here) => here.remainingWeight)).toEqual([400, 581.5]);
    expect(await heldBy(bean)).toEqual({ batchesAtLocation: 1, totalRemainingWeight: 981.5 });
    // The answers to changing the Bean carry what it holds, as its read does.
    const edited = await api.send<{ bean: BeanView }>("PATCH", `/beans/${bean}`, { content: { roaster: "Roux", name: "Totalled and renamed" } });
    expect(held(edited.bean)).toEqual({ batchesAtLocation: 1, totalRemainingWeight: 981.5 });
    const tool = await assistant.call<{ bean: Held }>("edit_bean", { id: bean, name: "Totalled and renamed again" });
    expect(held(tool.bean)).toEqual({ batchesAtLocation: 1, totalRemainingWeight: 981.5 });
  });

  it("counts neither a batch finished at every Location nor an Archived one, a batch finished at one of two only for the other, and none of an Archived Bean's", async () => {
    const bean = await newBean();
    const kept = await batchAt(bean, lab, 200);
    const finished = await batchAt(bean, lab, 300);
    const archived = await batchAt(bean, cafe, 500);
    await put(kept, cafe, { atLocation: true, remainingWeight: 100 });
    expect(await heldBy(bean)).toEqual({ batchesAtLocation: 3, totalRemainingWeight: 1100 });

    await put(finished, lab, { atLocation: false });
    expect(await heldBy(bean)).toEqual({ batchesAtLocation: 2, totalRemainingWeight: 800 });
    await api.send("PUT", `/bean-batches/${archived}/archived`, { archived: true });
    expect(await heldBy(bean)).toEqual({ batchesAtLocation: 1, totalRemainingWeight: 300 });
    // Finished at one of its two Locations: still one batch, with the other's weight.
    await put(kept, cafe, { atLocation: false });
    expect(await heldBy(bean)).toEqual({ batchesAtLocation: 1, totalRemainingWeight: 200 });

    // An Archived Bean's batches are at no Location, whatever their own state says.
    const retired = await api.send<{ bean: BeanView }>("PUT", `/beans/${bean}/archived`, { archived: true });
    expect(held(retired.bean)).toEqual({ batchesAtLocation: 0, totalRemainingWeight: null });
    expect(await heldBy(bean)).toEqual({ batchesAtLocation: 0, totalRemainingWeight: null });
    await api.send("PUT", `/beans/${bean}/archived`, { archived: false });
    expect((await heldBy(bean)).batchesAtLocation).toBe((await read(bean)).batches.filter((batch) => !batch.archived && batch.locations.length > 0).length);
  });

  it("lists many Beans with no query per Bean", async () => {
    const url = new URL(adminDatabaseUrl());
    url.pathname = `/${server.database}`;
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }), log: [{ emit: "event", level: "query" }] });
    let queries = 0;
    prisma.$on("query", () => void queries++);
    try {
      const service = new BeansService(prisma as unknown as PrismaService, new BeanBatchesService(prisma as unknown as PrismaService));
      const counted = async () => {
        queries = 0;
        const all = await service.list({ kind: "everything" });
        return { queries, beans: all.length, batches: all.reduce((sum, bean) => sum + bean.batchesAtLocation, 0) };
      };
      // A tracked batch and an untracked one already listed, so every query a list makes is made both times.
      const first = await newBean();
      await batchAt(first, cafe, 100);
      await batchAt(first, cafe);
      const few = await counted();
      for (let made = 0; made < 12; made++) {
        const bean = await newBean();
        await batchAt(bean, cafe, 100 + made);
        await batchAt(bean, lab);
      }
      const many = await counted();
      expect(many.beans).toBe(few.beans + 12);
      expect(many.batches).toBe(few.batches + 24);
      expect(many.queries).toBe(few.queries);
    } finally {
      await prisma.$disconnect();
    }
  });
});
