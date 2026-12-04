import { Injectable, NotFoundException } from "@nestjs/common";
import { type ShotDelivery, type ShotIndex, type SimulationShot, isRecordId, profileOf, shotSamples, simulationShotOf } from "@decent-sync/protocol";
import type { Scope } from "../accounts/scope.js";
import { Prisma } from "../generated/prisma/client.js";
import { type BatchLink, batchLink, viewBatchLink } from "../library/batch-links.js";
import { announceShotToHeldWeights } from "../library/bean-batches.js";
import { announceWeights, countedShot } from "../library/remaining-weight.js";
import { viewLocation } from "../locations/locations.service.js";
import { creditHardware, creditReporter } from "../machines/credit.js";
import { creditShotLocation } from "../machines/location-history.js";
import { PrismaService } from "../prisma.service.js";
import type { Reporter } from "../sync/identity.js";
import { CURVES_REVISION, extractCurves, extractShot, measuredDetails, recordedDetails, recordingSeconds, shownDuration, number, object, shotHardware, shotVersion, string } from "./extraction.js";
import { type ShotFilters, baristaNamesSql, shotFilterSql } from "./filters.js";
import { claimListed, resolveLinks, shotProfileSql, shotRecipeSql } from "./links.js";
import { announceReferenceShots } from "./reference-announcements.js";
import { type ShotEditFields, type ShotEditView, editStanding, listShotEdits, settleShotEdits, settleStoredVersion, undecidedSql } from "./shot-edits.js";
import { shotSpecs } from "./shot-specs.js";
import { type Bucket, type BucketedGroup, DEFAULT_NUMBERS, type Grouping, type NumberName, type ShotSummary, type SummaryGroup, summarise } from "./summary.js";

/** Advisory lock class for one Shot id; distinct from the server's other lock classes. */
const SHOT_LOCK = 4_000_003;

/**
 * Holds the Shot's advisory lock until the transaction ends: what stores a
 * Shot's record, a delivery from its tablet or an edit made through the
 * server (shot-edits.service.ts), is decided one at a time, on any instance.
 */
export async function lockShot(tx: Prisma.TransactionClient, shotId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SHOT_LOCK}::int, hashtext(${shotId}::text))`;
}

/** Metadata and curves are deliberately separate queries: lists never read curves, and a detail read reads them once, in a query of their own. */
@Injectable()
export class ShotsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Stores a Shot delivery, unless it is not a record Decaid v0.9.0 or later
   * sends: then it is ignored, and what it lacks is returned, to be logged.
   * Returns null otherwise, including for an id the server cannot store,
   * which is ignored too, as the plugin never sends one.
   *
   * A newer version of a Shot that was edited through the server (ADR-0031)
   * is decided against its edits still awaiting their tablet
   * (`settleShotEdits`): those the tablet's later change overtook are
   * dropped, and the rest stay set in the record stored. `sent` is what the
   * reporting connection has written to that Shot on its tablet and has had
   * no answer to, which such a version may be the tablet's report of. The
   * version before it is decided first where the previous release stored
   * it (`settleStoredVersion`), so the newer one is read against what the
   * tablet held then.
   */
  async store(message: ShotDelivery, reporter: Reporter, sent: readonly ShotEditFields[] = []): Promise<string | null> {
    const { measurements, ...incoming } = message.shot;
    const version = shotVersion(incoming);
    const full = message.type === "shot";
    if (!isRecordId(message.shotId)) return null;
    if (version === null) return "no updatedAt in UTC ending in Z";
    if (full && !Array.isArray(measurements)) return "no measurements array";
    await this.prisma.$transaction(async (tx) => {
      // Serializes even the first insertion across instances. No row is held
      // until credit is resolved: hardware adoption can finish while we wait
      // for its hardware lock. Adoption never takes this advisory lock.
      await lockShot(tx, message.shotId);
      const read = () => tx.$queryRaw<{ record: Prisma.JsonObject; hasFullRecord: boolean; newer: boolean; heldRating: number | null; heldNote: string | null; undecided: boolean }[]>`
        SELECT record, has_full_record AS "hasFullRecord", ${version}::timestamptz > version_at AS newer, held_rating AS "heldRating", held_note AS "heldNote",
          ${undecidedSql("shots")} AS undecided
        FROM shots WHERE id = ${message.shotId}`;
      let [found] = await read();
      // The version stored was the previous release's to store, which decided nothing: it is decided before a newer one is.
      if (found?.newer && found.undecided) {
        await settleStoredVersion(tx, message.shotId);
        [found] = await read();
      }
      const stored = found;
      if (stored && !stored.newer && (!full || stored.hasFullRecord)) return;
      /** What it counted as against its batch's weight, which the Location's tablets hold. */
      const counted = stored ? await countedShot(tx, message.shotId) : null;

      // Every delivery carries complete metadata, so the newer one is kept
      // whole. A full record older than an early edit only adds its curves.
      const reported = !stored || stored.newer;
      // But for the rating and note of edits made through the server that still stand, where the Shot has had any.
      const settled = stored?.newer && stored.heldRating !== null && stored.heldNote !== null
        ? await settleShotEdits(tx, message.shotId, incoming as Prisma.JsonObject, version, { rating: stored.heldRating, note: stored.heldNote }, sent)
        : null;
      const record = settled ? settled.record : reported ? incoming : stored.record;
      const { recipeRecordId, ...metadata } = extractShot(record);
      // The pull time needs the curves too, so it is set with them; edits never load or rewrite them,
      // so they leave the values computed from them as they are, whoever computed them (CurvesRefresh).
      const curves = full ? extractCurves(record, measurements) : null;
      // The first full record credits the Shot, with its Machine's row locked, and sets the pull time
      // its Location is credited by. Later records change neither, so they cannot race a change to
      // that Machine's Location History, or the adoption of a Pending Machine's Shot.
      const credit = full && !stored?.hasFullRecord ? await this.credit(tx, incoming, reporter) : null;
      // Its ids are the reporting tablet's, so they resolve through its map, after the Machine's row lock credit takes.
      const links = reported ? { tabletId: reporter.tabletId, ...(await resolveLinks(tx, reporter.tabletId, message.shotId, { ...metadata, recipeRecordId })) } : null;
      const data = {
        ...metadata,
        ...links,
        ...(curves && storedCurves(curves, !stored?.hasFullRecord)),
        hasFullRecord: full || stored?.hasFullRecord === true,
        record: record as Prisma.InputJsonObject,
        ...(settled && { heldRating: settled.held.rating, heldNote: settled.held.note }),
        ...credit,
      };
      if (stored) await tx.shot.update({ where: { id: message.shotId }, data });
      else await tx.shot.create({ data: { id: message.shotId, versionAt: new Date(0), ...data } });
      // Prisma's Date loses Decaid's microseconds. Let PostgreSQL parse and
      // retain them, so two edits within one millisecond compare correctly.
      if (!stored || stored.newer) {
        // With the version what the tablet holds was read at, where it was.
        const held = settled ? Prisma.sql`, held_version_at = ${version}::timestamptz` : Prisma.empty;
        await tx.$executeRaw`UPDATE shots SET version_at = ${version}::timestamptz ${held} WHERE id = ${message.shotId}`;
      }
      if (credit) await creditShotLocation(tx, message.shotId);
      // The Recipe it is linked to is not hard-deleted until the Shot is stored, which the delete then finds linked to it:
      // whatever this delivery stores, as a full record after an early edit sets the Machine and time the link reads.
      await tx.$queryRaw`SELECT 1 FROM recipes WHERE id = (SELECT ${shotRecipeSql("s")} FROM shots AS s WHERE s.id = ${message.shotId}) FOR KEY SHARE`;
      if (full) {
        const value = measurements as Prisma.InputJsonValue;
        await tx.shotMeasurements.upsert({
          where: { shotId: message.shotId },
          create: { shotId: message.shotId, data: value },
          update: { data: value },
        });
      }
      // Each tablet keeping a copy of it as a Recipe's Reference Shot is sent it as it is now.
      await announceReferenceShots(tx, Prisma.sql`s.id = ${message.shotId}`);
      // Each tablet at its Location is written the batch's weight there, less this Shot (ADR-0037).
      await announceWeights(tx, counted, await countedShot(tx, message.shotId));
      // A weight held back on its tablet's records may be this Shot's dose subtracted by DYE2, and is judged again.
      await announceShotToHeldWeights(tx, message.shotId);
    });
    return null;
  }

  /**
   * The indexed Shots the Machine's tablet should send: those not stored, or
   * stored without their full record (even if their edits have already
   * arrived) or at an older version, in the index's order. A Shot whose
   * delivery from this Machine was set aside counts as known, and one whose id
   * the server cannot store is never requested. Those stored without a
   * tablet take this one, which holds them, and are linked (`claimListed`).
   */
  async requested(index: ShotIndex, machineId: string, tabletId: string): Promise<string[]> {
    const offered = index.shots.filter((shot) => isRecordId(shot.id));
    if (offered.length === 0) return [];
    const ids = offered.map((shot) => shot.id);
    await this.prisma.$transaction((tx) => claimListed(tx, tabletId, ids));
    // Null in a reconnect's ids-only index.
    const versions = offered.map((shot) => shotVersion(shot));
    const missing = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT offered.id FROM unnest(${ids}::text[], ${versions}::timestamptz[]) WITH ORDINALITY AS offered(id, version_at, position)
      LEFT JOIN shots ON shots.id = offered.id
      WHERE (shots.id IS NULL OR NOT shots.has_full_record OR offered.version_at > shots.version_at)
        AND NOT EXISTS (
          SELECT 1 FROM set_aside_deliveries aside
          WHERE aside.machine_id = ${machineId}::uuid AND aside.record_id = offered.id AND aside.type IN ('shot', 'shotUpdated')
        )
      ORDER BY offered.position`;
    return [...new Set(missing.map((shot) => shot.id))];
  }

  async list(limit: number, offset: number, filters: ShotFilters = {}) {
    const where = Prisma.sql`${listed} AND ${shotFilterSql(filters)}`;
    // One snapshot, so the page's rows and the total agree.
    const { page, total } = await this.prisma.$transaction(
      async (tx) => {
        const [ids, [count]] = await Promise.all([
          tx.$queryRaw<{ id: string }[]>`
            SELECT s.id FROM shots s ${listedJoins} WHERE ${where}
            ORDER BY s.pulled_at DESC NULLS LAST, s.id ASC LIMIT ${limit} OFFSET ${offset}`,
          tx.$queryRaw<{ total: number }[]>`SELECT count(*)::int AS total FROM shots s ${listedJoins} WHERE ${where}`,
        ]);
        const rows = ids.length === 0
          ? []
          : await withLinks(tx, await tx.shot.findMany({ where: { id: { in: ids.map((row) => row.id) } }, omit: listOmitted, include: creditView }));
        const [details, specs] = await Promise.all([recordedDetailsOf(tx, rows.map((row) => row.id)), shotSpecs(tx, rows.map((row) => row.id))]);
        // Each row with what it recorded beyond its columns, and how it stands against the margins (#543).
        const byId = new Map(rows.map((row) => [row.id, { ...row, ...details.get(row.id)!, spec: specs.get(row.id)!.spec }]));
        return { page: ids.flatMap((row) => byId.get(row.id) ?? []), total: count!.total };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    return { shots: page.map(shownShot), total, limit, offset };
  }

  /**
   * The listed Shots of those ids, each as `list` shows one, in the order of
   * the ids, leaving out any that is not listed: as a Draft's Trial Shots
   * are shown (ticket #581).
   */
  async listed(ids: readonly string[]) {
    if (ids.length === 0) return [];
    const page = await this.prisma.$transaction(
      async (tx) => {
        const found = await tx.$queryRaw<{ id: string }[]>`SELECT s.id FROM shots s ${listedJoins} WHERE ${listed} AND s.id = ANY(${[...ids]}::text[])`;
        if (found.length === 0) return [];
        const rows = await withLinks(tx, await tx.shot.findMany({ where: { id: { in: found.map((row) => row.id) } }, omit: listOmitted, include: creditView }));
        const [details, specs] = await Promise.all([recordedDetailsOf(tx, rows.map((row) => row.id)), shotSpecs(tx, rows.map((row) => row.id))]);
        const byId = new Map(rows.map((row) => [row.id, { ...row, ...details.get(row.id)!, spec: specs.get(row.id)!.spec }]));
        return ids.flatMap((id) => byId.get(id) ?? []);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    return page.map(shownShot);
  }

  /**
   * The Shot Summary of the Shots `list` lists for the same filters, grouped
   * by `groupBy`, with the `numbers` named: a page of its groups, each, with
   * a `bucket`, as its days' or weeks' buckets (summary.ts).
   */
  summary(
    filters: ShotFilters = {},
    groupBy: readonly Grouping[] = [],
    page = { limit: 20, offset: 0 },
    numbers: readonly NumberName[] = DEFAULT_NUMBERS,
    bucket?: Bucket,
  ): Promise<ShotSummary<SummaryGroup | BucketedGroup>> {
    return summarise(this.prisma, listedFrom, shotFilterSql(filters), groupBy, page, numbers, bucket);
  }

  /**
   * The Beans, Baristas and profiles listed Shots recorded, for choosing
   * filters, each as recorded and sorted ignoring case, and the Bean
   * Batches, Grinders, Recipes and Baskets they are linked to. A Barista is
   * given once, whatever the case of the name or the blanks around it, by
   * its most recent spelling (`baristaNamesSql`), as the Barista filter
   * finds every spelling. Null stands for the Shots that recorded none, or
   * are linked to none: a Bean names neither roaster nor name, and a
   * Barista's name may be blank. Each linked item says whether it is
   * Archived (#739), a Bean Batch also where its Bean is: Shots are history,
   * so it stays a choice, and the filters list it apart.
   */
  async filterOptions() {
    return this.prisma.$transaction(
      async (tx) => {
        const [beans, baristas, profiles, batchIds, grinderIds, recipeIds, basketIds] = await Promise.all([
          tx.$queryRaw<{ coffeeRoaster: string | null; coffeeName: string | null }[]>`
            SELECT nullif(s.coffee_roaster, '') AS "coffeeRoaster", nullif(s.coffee_name, '') AS "coffeeName"
            FROM shots s ${listedJoins} WHERE ${listed} GROUP BY 1, 2
            ORDER BY lower(nullif(s.coffee_roaster, '')) NULLS LAST, lower(nullif(s.coffee_name, '')) NULLS LAST, 1, 2`,
          tx.$queryRaw<{ name: string | null }[]>(baristaNamesSql(listedFrom)),
          distinct(tx, Prisma.raw("nullif(s.profile_title, '')")),
          distinct(tx, Prisma.raw("s.library_batch_id::text")),
          distinct(tx, Prisma.raw("s.library_grinder_id::text")),
          distinct(tx, Prisma.sql`(${shotRecipeSql("s")})::text`),
          distinct(tx, Prisma.raw("s.library_basket_id::text")),
        ]);
        const linked = (rows: { value: string | null }[]) => rows.flatMap((row) => (row.value === null ? [] : [row.value]));
        const unlinked = (rows: { value: string | null }[]) => (rows.some((row) => row.value === null) ? [null] : []);
        const [batches, grinders, recipes, baskets] = await Promise.all([
          tx.beanBatch.findMany({ where: { id: { in: linked(batchIds) } }, select: { ...batchLink, archived: true, bean: { select: { ...batchLink.bean.select, archived: true } } } }),
          tx.grinder.findMany({ where: { id: { in: linked(grinderIds) } }, select: { ...grinderLink, archived: true, location: true } }),
          tx.recipe.findMany({ where: { id: { in: linked(recipeIds) } }, select: { ...recipeLink, archived: true, location: true } }),
          tx.basket.findMany({ where: { id: { in: linked(basketIds) } }, select: { ...basketLink, archived: true } }),
        ]);
        return {
          beans,
          baristas: baristas.map((row) => row.name),
          profiles: profiles.map((row) => row.value),
          beanBatches: [...batches.map((batch) => ({ ...viewBatchLink(batch), archived: batch.archived || batch.bean.archived })).sort(byBatchName), ...unlinked(batchIds)],
          grinders: [
            ...grinders
              .map((grinder) => ({ ...viewGrinderLink(grinder), archived: grinder.archived, location: grinder.location ? viewLocation(grinder.location) : null }))
              .sort((a, b) => compareText(a.model, b.model) || compareText(a.location?.name ?? null, b.location?.name ?? null) || a.id.localeCompare(b.id)),
            ...unlinked(grinderIds),
          ],
          recipes: [
            ...recipes
              .map((recipe) => ({ ...viewRecipeLink(recipe), archived: recipe.archived, location: recipe.location ? viewLocation(recipe.location) : null }))
              .sort((a, b) => compareText(a.name, b.name) || compareText(a.location?.name ?? null, b.location?.name ?? null) || a.id.localeCompare(b.id)),
            ...unlinked(recipeIds),
          ],
          baskets: [...baskets.map((basket) => ({ ...viewBasketLink(basket), archived: basket.archived })).sort((a, b) => compareText(a.name, b.name) || a.id.localeCompare(b.id)), ...unlinked(basketIds)],
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /**
   * The Shot pulled on the same Machine, or held by the same Pending
   * Machine, just before this one, as the list orders them; none when its
   * time is unknown.
   */
  private async previous(shot: { id: string; pulledAt: Date | null; machineId: string | null; pendingMachineId: string | null }) {
    if (shot.pulledAt === null) return null;
    const credit = shot.machineId !== null
      ? Prisma.sql`s.machine_id = ${shot.machineId}::uuid`
      : Prisma.sql`s.pending_machine_id = ${shot.pendingMachineId}::uuid`;
    // Ordered as the indexes on pulled_at are, NULLS LAST, and bounded above, so an index scan starts at this Shot.
    const [previous] = await this.prisma.$queryRaw<{ id: string; pulledAt: Date }[]>`
      SELECT s.id, s.pulled_at AS "pulledAt" FROM shots s ${listedJoins}
      WHERE ${listed} AND ${credit} AND s.pulled_at <= ${shot.pulledAt}::timestamptz
        AND (s.pulled_at < ${shot.pulledAt}::timestamptz OR s.id > ${shot.id})
      ORDER BY s.pulled_at DESC NULLS LAST, s.id ASC LIMIT 1`;
    return previous ?? null;
  }

  /**
   * A Shot as `GET /api/shots/:id` shows it (`read`), with the edits of its
   * rating and note made through the server (ADR-0031), newest first, as
   * the asking account's Scope sees who made each (`edits`), and where
   * they stand with the tablet that holds it (`editStanding`).
   */
  async get(id: string, scope: Scope) {
    const { shot } = await this.read(id);
    const { edits } = await this.edits(id, scope);
    return { ...shot, editStanding: editStanding(edits, shot.record), edits };
  }

  /** The edits of a Shot's rating and note made through the server, as its read lists them, and how many there are in all (`listShotEdits`). */
  edits(id: string, scope: Scope): Promise<{ edits: ShotEditView[]; total: number }> {
    return listShotEdits(this.prisma, id, scope);
  }

  /**
   * A Shot as `GET /api/shots/:id` shows it, with what its record and its
   * samples show beyond its columns (`recordedDetails`, `measuredDetails`),
   * and those samples (`shotSamples`), from one read of its measurements,
   * which get_shot also draws its curves from. Its steps, the one it ended
   * in and the scale's last weight are read from those samples, so a Shot
   * has them before its stored values are worked out (`measuredValues`);
   * its time to first drip and its flow at the stop are the stored ones,
   * null until then. `spec` is how it stands against the margins (#543,
   * `shotSpecs`), as a row of the list gives it.
   */
  async read(id: string) {
    const found = await this.prisma.shot.findFirst({ where: { id, ...visible }, omit: readOmitted, include: creditView });
    if (!found) throw shotNotFound();
    const [shot] = await withLinks(this.prisma, [found]);
    const [measurements, previousShot, specs] = await Promise.all([
      this.prisma.shotMeasurements.findUnique({ where: { shotId: id }, select: { data: true } }),
      this.previous(shot!),
      shotSpecs(this.prisma, [id]),
    ]);
    const samples = shotSamples(measurements?.data ?? null, profileOf(object(object(found.record).workflow).profile));
    return { shot: { ...shownShot(shot!), ...recordedDetails(found.record), ...measuredDetails(samples), spec: specs.get(id)!.spec, previousShot }, samples };
  }

  async measurements(id: string) {
    // The same visibility applies to all three endpoints.
    if (!(await this.prisma.shot.count({ where: { id, ...visible } }))) throw shotNotFound();
    return (await this.prisma.shotMeasurements.findUnique({ where: { shotId: id } }))?.data ?? null;
  }

  /**
   * A Shot's record, without its measurements, and its measurements, each as
   * stored, null where it has none: for get_shot_samples (#607), which gives
   * every sample. The same Shots are visible as through `read`.
   */
  async recorded(id: string): Promise<{ record: unknown; measurements: unknown }> {
    const found = await this.prisma.shot.findFirst({ where: { id, ...visible }, select: { record: true } });
    if (!found) throw shotNotFound();
    const measurements = await this.prisma.shotMeasurements.findUnique({ where: { shotId: id }, select: { data: true } });
    return { record: found.record, measurements: measurements?.data ?? null };
  }

  /**
   * What the simulation of a profile on a Shot's puck reads of a Shot (#577):
   * its samples (`shotSamples`), its own profile, its Workflow's, null where
   * Decaid would not read it, the coffee it used, as weighed or else as set,
   * null where it recorded neither, what stopped it, as Decaid recorded it,
   * and the model of the Machine it recorded, a DE1 for any DE1 model and
   * where it recorded none (`machineModelOf`).
   */
  async forSimulation(id: string): Promise<SimulationShot> {
    if (!isRecordId(id)) throw shotNotFound();
    const found = await this.prisma.shot.findFirst({ where: { id, ...visible }, select: { record: true } });
    if (!found) throw shotNotFound();
    const measurements = await this.prisma.shotMeasurements.findUnique({ where: { shotId: id }, select: { data: true } });
    return simulationShotOf(found.record, measurements?.data ?? null);
  }

  /** Credited by the hardware it recorded, otherwise, as inferred, to whoever reported it. */
  private async credit(tx: Prisma.TransactionClient, record: unknown, reporter: Reporter) {
    const recordedHardware = shotHardware(record);
    const credit = recordedHardware ? await creditHardware(tx, recordedHardware) : await creditReporter(tx, reporter);
    return { ...credit, machineInferred: recordedHardware === null };
  }
}

/**
 * What a full record's curves store on its Shot (`extractCurves`), at the
 * current revision: its Preheat and peaks, what its samples show of how it
 * went (`measuredValues`), and the whole recording as its duration
 * (`recordingSeconds`); and its pull time, from its first full record alone.
 */
function storedCurves({ pulledAt, ...curves }: ReturnType<typeof extractCurves>, first: boolean) {
  return { ...(first && { pulledAt }), ...curves, duration: recordingSeconds(curves), curvesRevision: CURVES_REVISION };
}

const visible: Prisma.ShotWhereInput = {
  hasFullRecord: true,
  OR: [{ machineId: { not: null } }, { pendingMachine: { dismissedAt: null } }],
};
/** `visible` in SQL, for `shots` aliased `s` with `listedJoins`, which also joins its Location as `l` for filters; `shotListedSql` (links.ts) without the joins. */
const listed = Prisma.sql`s.has_full_record AND (s.machine_id IS NOT NULL OR (p.id IS NOT NULL AND p.dismissed_at IS NULL))`;
const listedJoins = Prisma.sql`LEFT JOIN pending_machines p ON p.id = s.pending_machine_id LEFT JOIN locations l ON l.id = s.location_id`;
/** The rest of a query of every listed Shot, from its `FROM` on, to narrow with `AND`. */
const listedFrom = Prisma.sql`FROM shots s ${listedJoins} WHERE ${listed}`;
const grinderLink = { id: true, content: true } as const satisfies Prisma.GrinderSelect;
const basketLink = { id: true, content: true } as const satisfies Prisma.BasketSelect;
const recipeLink = { id: true, content: true } as const satisfies Prisma.RecipeSelect;
const creditView = {
  machine: { select: { id: true, name: true } },
  pendingMachine: { select: { id: true, model: true, serial: true } },
  location: { select: { id: true, name: true, timeZone: true } },
  libraryBatch: { select: batchLink },
  libraryGrinder: { select: grinderLink },
  libraryBasket: { select: basketLink },
} as const;
/** The columns behind a Shot's links, which it shows as the items they link to. */
const linkColumns = { tabletId: true, libraryBatchId: true, libraryGrinderId: true, libraryBasketId: true, libraryToolIds: true, recipeId: true } as const;
/**
 * What no read gives of a Shot. Of what its samples show (`measuredValues`),
 * whether it poured is kept for Shot Summaries to count Unfinished Shots by
 * (`UNFINISHED` in summary.ts), and the scale's last weight is read from its
 * samples where it is given (`ShotsService.read`).
 */
const readOmitted = { versionAt: true, hasFullRecord: true, curvesRevision: true, poured: true, lastWeight: true, lastWeightSeconds: true, heldRating: true, heldNote: true, heldVersionAt: true, ...linkColumns } as const;
/** A list leaves out the record too, and the flow at the stop. */
const listOmitted = { ...readOmitted, record: true, flowAtStop: true } as const;

/** A Library Bean Batch a Shot is linked to: its Bean, roast date and Batch Code (batch-links.ts). */
export type { BatchLink };

/** A Library Grinder a Shot is linked to, by its model. */
export interface GrinderLink {
  id: string;
  model: string | null;
}

/**
 * The Library Profile a Shot was pulled with: the Profile Version whose
 * steps it ran (ADR-0038), by Decaid's id and that version's title, with
 * the Profile it belongs to, by the Profile's own id, and its number among
 * that Profile's versions, each null until the server has placed it.
 */
export interface ProfileLink {
  id: string;
  title: string | null;
  profileId: string | null;
  version: number | null;
}

/** The Library Recipe a Shot was pulled with, or a Basket it used, by its name. */
export interface NamedLink {
  id: string;
  name: string | null;
}

/** A Recipe a Shot is the Reference Shot of (ADR-0029), by its name, and the Location it belongs to, if that still exists. */
export interface ReferenceOf extends NamedLink {
  location: { id: string; name: string; timeZone: string } | null;
}

function viewGrinderLink(grinder: Prisma.GrinderGetPayload<{ select: typeof grinderLink }>): GrinderLink {
  return { id: grinder.id, model: string(object(grinder.content).model) };
}

function viewBasketLink(basket: Prisma.BasketGetPayload<{ select: typeof basketLink }>): NamedLink {
  return { id: basket.id, name: string(object(basket.content).name) };
}

function viewRecipeLink(recipe: Prisma.RecipeGetPayload<{ select: typeof recipeLink }>): NamedLink {
  return { id: recipe.id, name: string(object(recipe.content).name) };
}

/**
 * The Shots with the Library items they are linked to (links.ts): their
 * Bean Batch, Grinder and Basket, stored, and the Profile and Recipe they
 * were pulled with; and, only where there are any, the Recipes each is the
 * Reference Shot of (ADR-0029), Archived or not, by name, ignoring case.
 */
async function withLinks<
  T extends {
    id: string;
    libraryBatch: Prisma.BeanBatchGetPayload<{ select: typeof batchLink }> | null;
    libraryGrinder: Prisma.GrinderGetPayload<{ select: typeof grinderLink }> | null;
    libraryBasket: Prisma.BasketGetPayload<{ select: typeof basketLink }> | null;
  },
>(
  db: Prisma.TransactionClient,
  shots: T[],
): Promise<
  (Omit<T, "libraryBatch" | "libraryGrinder" | "libraryBasket"> & {
    beanBatch: BatchLink | null;
    grinder: GrinderLink | null;
    basket: NamedLink | null;
    profile: ProfileLink | null;
    recipe: NamedLink | null;
    referenceOf?: ReferenceOf[];
  })[]
> {
  const ids = shots.map((shot) => shot.id);
  const [profiles, recipes, references] = await Promise.all([
    db.$queryRaw<{ shotId: string; id: string; title: string | null; profileId: string | null; version: number | null }[]>`
      SELECT s.id AS "shotId", p.id, p.content -> 'profile' ->> 'title' AS title, p.library_profile_id::text AS "profileId", p.version_number AS version
      FROM shots AS s JOIN profiles AS p ON p.id = ${shotProfileSql("s")} WHERE s.id = ANY(${ids}::text[])`,
    db.$queryRaw<{ shotId: string; id: string; name: string | null }[]>`
      SELECT s.id AS "shotId", r.id::text AS id, r.content ->> 'name' AS name
      FROM shots AS s JOIN recipes AS r ON r.id = ${shotRecipeSql("s")} WHERE s.id = ANY(${ids}::text[])`,
    db.$queryRaw<{ shotId: string; id: string; name: string | null; locationId: string | null; locationName: string | null; timeZone: string | null }[]>`
      SELECT r.reference_shot_id AS "shotId", r.id::text AS id, r.content ->> 'name' AS name,
        l.id::text AS "locationId", l.name AS "locationName", l.time_zone AS "timeZone"
      FROM recipes AS r LEFT JOIN locations AS l ON l.id = r.location_id
      WHERE r.reference_shot_id = ANY(${ids}::text[])
      ORDER BY lower(r.content ->> 'name') NULLS LAST, r.id`,
  ]);
  const profileOf = new Map(profiles.map(({ shotId, ...profile }) => [shotId, profile]));
  const recipeOf = new Map(recipes.map(({ shotId, ...recipe }) => [shotId, recipe]));
  const referencesOf = new Map<string, ReferenceOf[]>();
  for (const { shotId, id, name, locationId, locationName, timeZone } of references) {
    const location = locationId === null ? null : { id: locationId, name: locationName!, timeZone: timeZone! };
    referencesOf.set(shotId, [...(referencesOf.get(shotId) ?? []), { id, name, location }]);
  }
  return shots.map(({ libraryBatch, libraryGrinder, libraryBasket, ...shot }) => ({
    ...shot,
    beanBatch: libraryBatch ? viewBatchLink(libraryBatch) : null,
    grinder: libraryGrinder ? viewGrinderLink(libraryGrinder) : null,
    basket: libraryBasket ? viewBasketLink(libraryBasket) : null,
    profile: profileOf.get(shot.id) ?? null,
    recipe: recipeOf.get(shot.id) ?? null,
    ...(referencesOf.has(shot.id) && { referenceOf: referencesOf.get(shot.id) }),
  }));
}

/**
 * What each Shot recorded beyond its columns (`recordedDetails`), by its id,
 * read from only the parts of its record that hold it.
 */
async function recordedDetailsOf(db: Prisma.TransactionClient, ids: string[]): Promise<Map<string, ReturnType<typeof recordedDetails>>> {
  if (ids.length === 0) return new Map();
  const parts = await db.$queryRaw<{ id: string; stopReason: unknown; context: unknown; annotations: unknown }[]>`
    SELECT id, record -> 'stopReason' AS "stopReason", record #> '{workflow,context}' AS context, record -> 'annotations' AS annotations
    FROM shots WHERE id = ANY(${ids}::text[])`;
  return new Map(parts.map(({ id, stopReason, context, annotations }) => [id, recordedDetails({ stopReason, annotations, workflow: { context } })]));
}

/** The distinct values listed Shots have of an expression on `shots` aliased `s`, empty text as null, sorted ignoring case. */
function distinct(tx: Prisma.TransactionClient, value: Prisma.Sql) {
  return tx.$queryRaw<{ value: string | null }[]>`
    SELECT ${value} AS value FROM shots s ${listedJoins} WHERE ${listed}
    GROUP BY 1 ORDER BY lower(${value}) NULLS LAST, 1`;
}

/** By Bean name, then roaster, ignoring case, then the latest roast date first, as the Bean Batches list orders them. */
function byBatchName(a: BatchLink, b: BatchLink): number {
  return (
    compareText(a.bean.name, b.bean.name) ||
    compareText(a.bean.roaster, b.bean.roaster) ||
    (a.roastDate === null || b.roastDate === null ? Number(a.roastDate === null) - Number(b.roastDate === null) : b.roastDate.localeCompare(a.roastDate)) ||
    a.id.localeCompare(b.id)
  );
}

/** Text compared ignoring case, with none last. */
function compareText(a: string | null, b: string | null): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  return a.localeCompare(b, undefined, { sensitivity: "base" });
}

/**
 * A Shot as it is shown. A Location credited through an inferred Machine is
 * inferred too; an unknown Location is not. Its duration leaves its Preheat
 * out (`shownDuration`). The step it ended in, as stored, is one value, null
 * where it ended in none or until it is worked out.
 */
function shownShot<
  T extends { machineInferred: boolean; locationId: string | null; duration: number | null; preheat: number | null; lastStepFrame: number | null; lastStepName: string | null },
>(shot: T): Omit<T, "preheat" | "lastStepFrame" | "lastStepName"> & { locationInferred: boolean; lastStep: { frame: number; name: string } | null } {
  const { preheat, lastStepFrame, lastStepName, ...shown } = shot;
  return {
    ...shown,
    duration: shownDuration(shot.duration, preheat),
    locationInferred: shot.machineInferred && shot.locationId !== null,
    lastStep: lastStepFrame !== null && lastStepName !== null ? { frame: lastStepFrame, name: lastStepName } : null,
  };
}

export function shotNotFound() { return new NotFoundException("Shot not found"); }
