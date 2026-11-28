import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { AdminApi, type LocationView, admin, signIn } from "./support/admin-api.js";
import { ASSISTANT_ENV, Assistant, type TestApp, serveTestApp } from "./support/assistants.js";
import { type TestServer, adminDatabaseUrl, startTestServer } from "./support/test-server.js";

// Seam 1, the REST API and the assistant tools for ticket #739: where an
// Archived item is still named, and where it stops being counted. The Recipes
// that name an item, as the confirmation before Archive lists them, read with
// a Bean, Grinder, Basket and Tool; a Bean's likely duplicates, which leave
// out Archived Beans; and find_library_items, which gives the items that are
// not Archived unless the Archived are asked for. The filter choices saying
// which are Archived are with the Shots they come from (shot-links.test.ts,
// shot-recipe-links.test.ts, assistant-records.test.ts).

type Record_ = Record<string, unknown>;

interface NamingRecipe {
  id: string;
  name: string | null;
  location: LocationView | null;
  slot: number | null;
}

interface Duplicate {
  id: string;
  roaster: string | null;
  name: string | null;
}

/** Each kind's REST route, its key in the answer to a read of one, and find_library_items' key. */
const KINDS = {
  bean: { path: "/beans", one: "bean", found: "beans" },
  beanBatch: { path: "/bean-batches", one: "batch", found: "beanBatches" },
  profile: { path: "/profiles", one: "profile", found: "profiles" },
  grinder: { path: "/grinders", one: "grinder", found: "grinders" },
  basket: { path: "/baskets", one: "basket", found: "baskets" },
  tool: { path: "/tools", one: "tool", found: "tools" },
  recipe: { path: "/recipes", one: "recipe", found: "recipes" },
} as const;
type Kind = keyof typeof KINDS;

describe("Where an Archived item is still named", { timeout: 120_000 }, () => {
  let server: TestServer;
  let api: AdminApi;
  let app: TestApp;
  let assistant: Assistant;
  let prisma: PrismaClient;
  let lab: LocationView;
  let cafe: LocationView;
  /** The Library the Recipes below name. */
  let made: { bean: string; batch: string; otherBatch: string; grinder: string; basket: string; tool: string };
  /** The Recipes: one at the cafe in slot 2 naming the batch and all the rest, one at the lab in no slot naming the Bean's other batch and the Tool, and one Archived naming them all. */
  let recipes: { cafe: string; lab: string; archived: string };

  beforeAll(async () => {
    server = await startTestServer({ env: ASSISTANT_ENV });
    api = await AdminApi.setUp(server.url);
    app = await serveTestApp();
    assistant = await Assistant.connect(server.url, app, await signIn(server.url, admin));
    const url = new URL(adminDatabaseUrl());
    url.pathname = `/${server.database}`;
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }) });
    // By name, the cafe before the lab.
    cafe = await api.createLocation("Named cafe", "America/Chicago");
    lab = await api.createLocation("Named lab", "America/Chicago");

    const bean = await create("/beans", { content: { roaster: "Roux", name: "Named Huila" } });
    const batch = await create("/bean-batches", { beanId: bean, content: { roastDate: "2026-11-01" }, locations: [{ locationId: cafe.id }] });
    const otherBatch = await create("/bean-batches", { beanId: bean, content: { roastDate: "2026-11-08" }, locations: [{ locationId: lab.id }] });
    const grinder = await create("/grinders", { locationId: cafe.id, content: { model: "Named EK43" } });
    const basket = await create("/baskets", { locationId: cafe.id, content: { name: "Named 18g" } });
    const tool = await create("/tools", { locationId: cafe.id, content: { name: "Named WDT" } });
    made = { bean, batch, otherBatch, grinder, basket, tool };
    const all = { beanBatchId: batch, grinderId: grinder, basketId: basket, toolIds: [tool] };
    recipes = {
      cafe: await create("/recipes", { locationId: cafe.id, slot: 2, content: { name: "Huila espresso", dose: 18, ...all } }),
      lab: await create("/recipes", { locationId: lab.id, slot: null, content: { name: "Huila filter", dose: 15, beanBatchId: otherBatch, toolIds: [tool] } }),
      archived: await create("/recipes", { locationId: cafe.id, slot: null, content: { name: "Huila retired", dose: 18, ...all } }),
    };
    await archive("recipe", recipes.archived);
  });
  afterAll(async () => {
    await prisma?.$disconnect();
    await assistant?.close();
    await app?.close();
    await server?.stop();
  });

  /** Creates an item, and resolves with its id. */
  const create = async (path: string, body: Record_) => Object.values(await api.send<Record<string, { id: string }>>("POST", path, body, 201))[0]!.id;
  const archive = (kind: Kind, id: string, archived = true) => api.send("PUT", `${KINDS[kind].path}/${id}/archived`, { archived });
  /** One item as the REST API returns it. */
  const read = async <T>(kind: Kind, id: string) => (await api.get<Record<string, T>>(`${KINDS[kind].path}/${id}`))[KINDS[kind].one]!;
  /** One item as get_library_item reads it. */
  const got = async <T>(kind: Kind, id: string) => (await assistant.call<Record<string, T>>("get_library_item", { kind, id }))[kind]!;
  /** Every item of the kind find_library_items gives, by id. */
  async function found(kind: Kind, input: Record_ = {}): Promise<{ id: string; archived: boolean }[]> {
    const page = await assistant.call<Record<string, { id: string; archived: boolean }[]> & { more: boolean }>("find_library_items", { kind, limit: 50, ...input });
    expect(page.more).toBe(false);
    return page[KINDS[kind].found]!;
  }

  it("answers a read of a Bean, Grinder, Basket and Tool with the Recipes, not Archived, that name it, at any Location, a Bean's those naming any of its batches, as get_library_item does", async () => {
    const atCafe = { id: recipes.cafe, name: "Huila espresso", location: expect.objectContaining({ id: cafe.id, name: "Named cafe" }), slot: 2 };
    const atLab = { id: recipes.lab, name: "Huila filter", location: expect.objectContaining({ id: lab.id, name: "Named lab" }), slot: null };
    // By Location, then slot, then name: the cafe's before the lab's. The Archived Recipe names each, and is in none.
    const expected: [Kind, string, unknown[]][] = [
      // Neither Recipe names the Bean itself: each names one of its batches.
      ["bean", made.bean, [atCafe, atLab]],
      ["grinder", made.grinder, [atCafe]],
      ["basket", made.basket, [atCafe]],
      ["tool", made.tool, [atCafe, atLab]],
    ];
    for (const [kind, id, naming] of expected) {
      expect((await read<{ recipes: NamingRecipe[] }>(kind, id)).recipes, kind).toEqual(naming);
      expect((await got<{ recipes: NamingRecipe[] }>(kind, id)).recipes, kind).toEqual(naming);
    }
    // A Bean Batch's, as before (#707): those naming it, not its Bean's other batch.
    expect((await read<{ recipes: NamingRecipe[] }>("beanBatch", made.batch)).recipes.map((recipe) => recipe.id)).toEqual([recipes.cafe]);

    // A Bean a Recipe names by itself, with no batch.
    const alone = await create("/beans", { content: { roaster: "Roux", name: "Named alone" } });
    const naming = await create("/recipes", { locationId: lab.id, slot: null, content: { name: "Alone", dose: 18, beanId: alone } });
    expect((await read<{ recipes: NamingRecipe[] }>("bean", alone)).recipes.map((recipe) => recipe.id)).toEqual([naming]);
    // An item no Recipe names has none.
    const spare = await create("/grinders", { locationId: lab.id, content: { model: "Named spare" } });
    expect((await read<{ recipes: NamingRecipe[] }>("grinder", spare)).recipes).toEqual([]);
    expect((await got<{ recipes: NamingRecipe[] }>("grinder", spare)).recipes).toEqual([]);
  });

  it("Archives an item Recipes name all the same, which keep naming it", async () => {
    for (const [kind, id] of [["grinder", made.grinder], ["basket", made.basket], ["tool", made.tool], ["bean", made.bean]] as const) {
      await archive(kind, id);
      const item = await read<{ archived: boolean; recipes: NamingRecipe[] }>(kind, id);
      expect(item.archived, kind).toBe(true);
      expect(item.recipes.map((recipe) => recipe.id), kind).toContain(recipes.cafe);
      await archive(kind, id, false);
    }
  });

  it("counts as a Bean's likely duplicates the other Beans, not Archived, with its roaster and name, and gives an Archived Bean none", async () => {
    // Two Beans with one roaster and name, as two tablets' records never merged (ADR-0018): the REST API refuses to create the second.
    const kept = await create("/beans", { content: { roaster: "Roux", name: "Named twice" } });
    const { matchKey } = await prisma.bean.findUniqueOrThrow({ where: { id: kept }, select: { matchKey: true } });
    const { id: other } = await prisma.bean.create({ data: { content: { roaster: "Roux", name: "Named twice" }, matchKey }, select: { id: true } });
    const duplicatesOf = async (id: string) => {
      const [one, listed, read_] = await Promise.all([
        read<{ likelyDuplicates: Duplicate[] }>("bean", id),
        api.get<{ beans: { id: string; likelyDuplicates: Duplicate[] }[] }>("/beans"),
        got<{ likelyDuplicates: Duplicate[] }>("bean", id),
      ]);
      // The list, the read of one and the assistant's read agree.
      expect(listed.beans.find((bean) => bean.id === id)!.likelyDuplicates).toEqual(one.likelyDuplicates);
      expect(read_.likelyDuplicates).toEqual(one.likelyDuplicates);
      return one.likelyDuplicates.map((bean) => bean.id);
    };
    expect(await duplicatesOf(kept)).toEqual([other]);
    expect(await duplicatesOf(other)).toEqual([kept]);

    // Archiving one of the two settles it, in both directions.
    await archive("bean", other);
    expect(await duplicatesOf(kept)).toEqual([]);
    expect(await duplicatesOf(other)).toEqual([]);
    // Restored, they are duplicates again.
    await archive("bean", other, false);
    expect(await duplicatesOf(kept)).toEqual([other]);
    expect(await duplicatesOf(other)).toEqual([kept]);
    await archive("bean", other);
  });

  it("finds the items of each kind that are not Archived with archived left out or false, and the Archived ones alone with it true", async () => {
    // One Archived of each kind beside those above; the Archived Recipe is made already.
    const bean = await create("/beans", { content: { roaster: "Roux", name: "Named gone" } });
    const { profiles } = await api.get<{ profiles: { id: string }[] }>("/profiles");
    const gone: Record<Kind, string | undefined> = {
      bean,
      beanBatch: await create("/bean-batches", { beanId: made.bean, content: { roastDate: "2026-10-01" }, locations: [{ locationId: cafe.id }] }),
      // A Library with no tablet has no Profile: the kind is still asked for, and gives none either way.
      profile: profiles[0]?.id,
      grinder: await create("/grinders", { locationId: cafe.id, content: { model: "Named gone" } }),
      basket: await create("/baskets", { locationId: cafe.id, content: { name: "Named gone" } }),
      tool: await create("/tools", { locationId: cafe.id, content: { name: "Named gone" } }),
      recipe: recipes.archived,
    };
    // A batch of an Archived Bean, itself not Archived, and one finished at its only Location.
    const ofGone = await create("/bean-batches", { beanId: bean, content: { roastDate: "2026-10-02" }, locations: [{ locationId: cafe.id }] });
    const finished = await create("/bean-batches", { beanId: made.bean, content: { roastDate: "2026-10-03" }, locations: [{ locationId: cafe.id }] });
    await api.send("PUT", `/bean-batches/${finished}/locations/${cafe.id}`, { atLocation: false });
    for (const kind of Object.keys(KINDS) as Kind[]) if (gone[kind] !== undefined && kind !== "recipe") await archive(kind, gone[kind]);

    for (const kind of Object.keys(KINDS) as Kind[]) {
      const [unsaid, current, archived] = [await found(kind), await found(kind, { archived: false }), await found(kind, { archived: true })];
      expect(unsaid, kind).toEqual(current);
      expect(current.every((item) => !item.archived), kind).toBe(true);
      expect(archived.every((item) => item.archived), kind).toBe(true);
      if (gone[kind] === undefined) continue;
      expect(current.map((item) => item.id), kind).not.toContain(gone[kind]);
      expect(archived.map((item) => item.id), kind).toContain(gone[kind]);
      expect(current.length, kind).toBeGreaterThan(0);
    }
    // By the item's own state: a batch whose Bean alone is Archived, and one finished at every Location, which is at none.
    const batches = await assistant.call<{ beanBatches: { id: string; archived: boolean; locations: unknown[] }[] }>("find_library_items", { kind: "beanBatch", limit: 50 });
    expect(batches.beanBatches.find((batch) => batch.id === ofGone)).toMatchObject({ archived: false });
    expect(batches.beanBatches.find((batch) => batch.id === finished)).toMatchObject({ archived: false, locations: [] });
    // With a Location or a name, the Archived are left out as well, and asked for alone.
    expect((await found("grinder", { locationId: cafe.id })).map((item) => item.id)).toEqual([made.grinder]);
    expect((await found("grinder", { locationId: cafe.id, archived: true })).map((item) => item.id)).toEqual([gone.grinder]);
    expect((await found("recipe", { name: "huila" })).map((item) => item.id).sort()).toEqual([recipes.cafe, recipes.lab].sort());
    expect((await found("recipe", { name: "huila", archived: true })).map((item) => item.id)).toEqual([recipes.archived]);
  });

  it("says when each item was Archived and what Archived it, in its list and read alone, to assistants too, a Staff member reading no account's name, and neither once restored (#740)", async () => {
    const adminId = (await api.get<{ account: { id: string } }>("/session")).account.id;
    const staff = await api.staffAt("since-staff@example.com", cafe);
    const bean = await create("/beans", { content: { roaster: "Roux", name: "Since Huila" } });
    const ids: Partial<Record<Kind, string>> = {
      bean,
      beanBatch: await create("/bean-batches", { beanId: bean, content: { roastDate: "2026-09-01" }, locations: [{ locationId: cafe.id }] }),
      grinder: await create("/grinders", { locationId: cafe.id, content: { model: "Since EK43" } }),
      basket: await create("/baskets", { locationId: cafe.id, content: { name: "Since 18g" } }),
      tool: await create("/tools", { locationId: cafe.id, content: { name: "Since WDT" } }),
      recipe: await create("/recipes", { locationId: cafe.id, slot: 3, content: { name: "Since espresso", dose: 18 } }),
    };
    interface Since {
      id: string;
      archivedAt: string | null;
      archivedBy: { machine: unknown; tabletId: unknown; account: { id: string; name: string | null } | null; connectedApp: unknown } | null;
    }
    /** The item in its kind's list, as the account reads it: a Recipe's is its Location's. */
    const listed = async (kind: Kind, id: string, as = api) => {
      const path = kind === "recipe" ? `/locations/${cafe.id}/recipes` : KINDS[kind].path;
      const lists = await as.get<Record<string, Since[]>>(path);
      return Object.values(lists)[0]!.find((item) => item.id === id)!;
    };
    const none = { archivedAt: null, archivedBy: null };
    for (const [kind, id] of Object.entries(ids) as [Kind, string][]) {
      expect(await read<Since>(kind, id), kind).toMatchObject(none);
      expect(await listed(kind, id), kind).toMatchObject(none);

      const before = Date.now();
      await archive(kind, id);
      const one = await read<Since>(kind, id);
      // By the Admin, in the management interface: no tablet and no Connected App.
      expect(one.archivedBy, kind).toEqual({ machine: null, tabletId: null, barista: null, account: { id: adminId, name: "Ada Admin" }, connectedApp: null });
      expect(Date.parse(one.archivedAt!), kind).toBeGreaterThanOrEqual(before - 1000);
      expect(Date.parse(one.archivedAt!), kind).toBeLessThanOrEqual(Date.now() + 1000);
      const inList = await listed(kind, id);
      expect({ archivedAt: inList.archivedAt, archivedBy: inList.archivedBy }, kind).toEqual({ archivedAt: one.archivedAt, archivedBy: one.archivedBy });
      // An assistant reads the same instant and source, alone and in what it finds.
      const read_ = await got<Since>(kind, id);
      expect(Date.parse(read_.archivedAt!), kind).toBe(Date.parse(one.archivedAt!));
      expect(read_.archivedBy, kind).toEqual(one.archivedBy);
      const [inFound] = (await found(kind, { archived: true })).filter((item) => item.id === id) as unknown as Since[];
      expect(Date.parse(inFound!.archivedAt!), kind).toBe(Date.parse(one.archivedAt!));
      expect(inFound!.archivedBy, kind).toEqual(one.archivedBy);
      // A Staff member reads the account by its id alone, as in the item's history.
      expect((await staff.get<Record<string, Since>>(`${KINDS[kind].path}/${id}`))[KINDS[kind].one]!.archivedBy?.account, kind).toEqual({ id: adminId, name: null });
      expect((await listed(kind, id, staff)).archivedBy?.account, kind).toEqual({ id: adminId, name: null });

      await archive(kind, id, false);
      expect(await read<Since>(kind, id), kind).toMatchObject(none);
      expect(await listed(kind, id), kind).toMatchObject(none);
      expect(await got<Since>(kind, id), kind).toMatchObject(none);
    }

    // Archived again, by a Staff member, after its restore: the first Archive since it was restored is what is read.
    await staff.send("PUT", `/grinders/${ids.grinder}/archived`, { archived: true });
    const staffId = (await staff.get<{ account: { id: string } }>("/session")).account.id;
    const byStaff = await read<Since>("grinder", ids.grinder!);
    expect(byStaff.archivedBy?.account).toEqual({ id: staffId, name: "Staff" });
    // Archived once more while it is Archived, which a Grinder's history keeps: still when and by whom it was first Archived.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await archive("grinder", ids.grinder!);
    expect(await read<Since>("grinder", ids.grinder!)).toMatchObject({ archivedAt: byStaff.archivedAt, archivedBy: byStaff.archivedBy });
    expect(await listed("grinder", ids.grinder!)).toMatchObject({ archivedAt: byStaff.archivedAt, archivedBy: byStaff.archivedBy });

    // An item Archived with no version saying so, as nothing the server writes leaves one: Archived, with neither.
    await prisma.itemVersion.deleteMany({ where: { kind: "tool", itemId: ids.tool! } });
    await prisma.$executeRaw`UPDATE tools SET archived = true WHERE id = ${ids.tool}::uuid`;
    expect(await read<Since & { archived: boolean }>("tool", ids.tool!)).toMatchObject({ archived: true, ...none });
    expect(await listed("tool", ids.tool!)).toMatchObject(none);
  });

  it("lists a Bean's batches each with where it was finished, as the read of one does (#740)", async () => {
    const bean = await create("/beans", { content: { roaster: "Roux", name: "Finished Huila" } });
    const batch = await create("/bean-batches", { beanId: bean, content: { roastDate: "2026-08-01" }, locations: [{ locationId: cafe.id }] });
    await api.send("PUT", `/bean-batches/${batch}/locations/${cafe.id}`, { atLocation: false });
    const one = await read<{ finished: { location: LocationView; finishedAt: string }[] }>("beanBatch", batch);
    expect(one.finished).toEqual([{ location: expect.objectContaining({ id: cafe.id }), remainingWeight: null, finishedAt: expect.any(String) }]);
    const ofBean = (await read<{ batches: { id: string; finished: unknown[] }[] }>("bean", bean)).batches;
    expect(ofBean).toEqual([expect.objectContaining({ id: batch, finished: one.finished })]);
    const { batches } = await api.get<{ batches: { id: string; finished: unknown[] }[] }>("/bean-batches");
    expect(batches.find((each) => each.id === batch)!.finished).toEqual(one.finished);
    const found_ = await assistant.call<{ beanBatches: { id: string; finished: { location: { id: string } }[] }[] }>("find_library_items", { kind: "beanBatch", name: "Finished Huila" });
    expect(found_.beanBatches[0]!.finished.map((here) => here.location.id)).toEqual([cafe.id]);
  });
});
