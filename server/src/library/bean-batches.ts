import { BATCH_CODE_FIELD, GLOBAL_ID_KEY, globalIdOf, isRecordId, sameValue } from "@decent-sync/protocol";
import { Prisma } from "../generated/prisma/client.js";
import { linkWorkflowChanges } from "../machine-events/workflow-links.js";
import { notify } from "../notifications.js";
import type { PrismaService } from "../prisma.service.js";
import { linkShots } from "../shots/links.js";
import {
  type HeldBackWeight,
  type LocationEdit,
  type ReportedBatch,
  SUBTRACTED_SHOTS_READ,
  SUBTRACTED_WITHIN_MS,
  WEIGHT_HELD_BACK_MS,
  WRITTEN_WEIGHTS_KEPT,
  type WeighedRecord,
  type WeightJudged,
  type WrittenWeight,
  batchContent,
  batchRecordValues,
  editsInAnswer,
  heldBatchCode,
  judgeWeight,
  planBatchIntake,
  subtractedFrom,
  readHeldBackWeight,
  readReportedBatches,
  readWrittenWeights,
  weightOf,
  writtenWeightHeld,
} from "./batch-intake.js";
import { type EditOutcome, editContent, heldIn, holdsWrittenContent, lockItems, recordJoined } from "./content-edits.js";
import { type EditSource, tabletSource } from "./history.js";
import {
  type AnswerRecorded,
  type AnsweringTablet,
  INTAKE_TRANSACTION,
  type ReportingTablet,
  type SeenDecision,
  keepContentSeenSql,
  keepSeenSql,
  lockHeldMachine,
  lockTablet,
  seenAtSql,
  sharingLocation,
} from "./intake.js";
import { setAsideDeleted } from "./hard-deletes.js";
import { standing } from "./join-plan.js";
import { currentEntry, takenIn } from "./joining.js";
import { leaveOut, leftOutIds, offersAny, screenLeftOut } from "./left-out.js";
import { listedIds } from "./listed.js";
import { addBatchAt, deletedAt, enterRemainingWeight, finishBatchAt, lockLocation, transactionTime } from "./location-state.js";
import { changedFields } from "./merge.js";

// The Library's Bean Batches and the tablets that hold them (ADR-0006,
// ADR-0008, ADR-0018, ADR-0019). A tablet at a Location reports its batches
// as a collection, after its beans; a new one joins the Library as a batch of
// the Bean its tablet's record of its bean is, at that Location, but for
// those the Library leaves out as the tablet joins the Location, and the
// batches of a bean it leaves out (left-out.ts). On a
// tablet, a batch's `archived` says it is not at the tablet's Location and
// its `weightRemaining` is the remaining weight there: un-archiving one adds
// it there, archiving or deleting it finishes it there, and a new
// `weightRemaining` is the remaining weight there (location-state.ts), but
// one the server wrote it, which is the Remaining Weight worked out as it was
// written and no entry (`noteWeightWritten`, ADR-0037), and one DYE2 left
// as it subtracted a Shot's dose, which is none either (`weighChange`). The
// server keeps, per tablet, each batch's local id there and the record as
// the tablet last had it, as for Beans (beans.ts), under the same locks. An
// edit of a batch's content is merged per field, as a Bean's is.

/**
 * Takes a tablet's report of its bean batches into the Library, as
 * `takeInBeans` takes its beans, in the transaction storing the report.
 * Returns where the report was taken in (`standing`), or null if nowhere.
 */
export async function takeInBatches(
  tx: Prisma.TransactionClient,
  tablet: ReportingTablet,
  value: unknown,
  updatedAt: readonly (string | null)[] | undefined,
): Promise<string | null> {
  const entry = await currentEntry(tx, tablet.machineId);
  if (entry === null) return null;
  const { locationId } = entry;
  /** Where it is taken in, which its writer compares with where the Machine takes part as it looks. */
  const takenInAt = standing(entry);
  const read = readReportedBatches(value, updatedAt);
  await lockTablet(tx, tablet.tabletId);
  /** Whether the report is part of the tablet joining the Location, so takes nothing of the tablet's into the Library (left-out.ts). */
  const joining = await takenIn(tx, tablet.tabletId, "beanBatches", entry);
  const mapped = await tx.$queryRaw<
    {
      batchId: string;
      localId: string;
      updatedAt: Date | null;
      globalId: string | null;
      archived: boolean;
      weightRemaining: number | null;
      record: Record<string, unknown>;
      seenAt: Date | null;
      contentSeenAt: Date | null;
      written: unknown;
      weightCount: string | null;
      heldBack: unknown;
    }[]
  >`
    SELECT batch_id AS "batchId", local_id AS "localId", record_updated_at AS "updatedAt", ${seenAtSql(locationId)} AS "seenAt", record,
      content_seen_at AS "contentSeenAt", written_weights AS written, weight_count_version_id::text AS "weightCount", weight_held_back AS "heldBack",
      lower(record -> 'extras' ->> ${GLOBAL_ID_KEY}::text) AS "globalId", (record ->> 'archived') = 'true' AS archived,
      CASE WHEN jsonb_typeof(record -> 'weightRemaining') = 'number' THEN (record ->> 'weightRemaining')::double precision END AS "weightRemaining"
    FROM tablet_bean_batches WHERE tablet_id = ${tablet.tabletId}::uuid`;
  /** The Location's latest decision of each batch that the tablet's record the map holds has seen there: one decided by then, the tablet had seen. */
  const seenAt = new Map(mapped.map((batch) => [batch.batchId, batch.seenAt]));
  /** The tablet's last known record of each batch, which its edit is worked out from. */
  const knownRecords = new Map(mapped.map((batch) => [batch.batchId, { ...batch, writtenWeights: readWrittenWeights(batch.written), heldBack: readHeldBackWeight(batch.heldBack) }]));
  /** The latest edit of its content that each record the map holds has seen. */
  const contentSeenAt = new Map(mapped.map((batch) => [batch.batchId, batch.contentSeenAt]));
  // The Library Beans the tablet's records of its beans are, by their ids there.
  const beans = await tx.tabletBean.findMany({ where: { tabletId: tablet.tabletId }, select: { localId: true, beanId: true } });
  const mappedIds = new Set(mapped.map((batch) => batch.localId));
  // Records of items an Admin hard-deleted are deleted on the tablet rather than taken in.
  const screened = await setAsideDeleted(tx, tablet.tabletId, "beanBatch", read, listedIds(value), mappedIds);
  /** Whether the report joins a Location that offers no batch yet, so brings the tablet's own, decided under the Location's lock. */
  let bringing = false;
  if (joining) {
    await lockLocation(tx, locationId);
    bringing = !(await offersAny(tx, locationId, "beanBatch"));
  }
  const reportedNew = screened.kept.filter((batch) => !mappedIds.has(batch.localId));
  const left = await screenLeftOut(tx, tablet.tabletId, "beanBatch", reportedNew, leftOutRecord, listedIds(value), mappedIds, joining);
  const kept = new Set(left.kept);
  // A batch of a bean the Library leaves out is left out with it as the tablet joins; otherwise it waits for its bean.
  const beansLeftOut = joining ? await leftOutIds(tx, tablet.tabletId, "bean") : new Set<string>();
  let leftOutDue = left.due;
  for (const batch of left.kept) {
    if (!beansLeftOut.has(batch.beanLocalId)) continue;
    kept.delete(batch);
    leftOutDue = (await leaveOut(tx, tablet.tabletId, "beanBatch", leftOutRecord(batch))) || leftOutDue;
  }
  const reported = screened.kept.filter((batch) => mappedIds.has(batch.localId) || kept.has(batch));
  const named = reported.flatMap((batch) => (batch.globalId !== null && !mappedIds.has(batch.localId) ? [batch.globalId] : []));
  const library = named.length === 0 ? [] : await tx.beanBatch.findMany({ where: { id: { in: named } }, select: { id: true } });
  const steps = planBatchIntake(reported, [...knownRecords.values()], new Map(beans.map((bean) => [bean.localId, bean.beanId])), library, listedIds(value));
  if (steps.length === 0) {
    if (screened.due || leftOutDue) await notify(tx, "library_changes", locationId);
    return takenInAt;
  }
  await lockLocation(tx, locationId);
  await lockItems(
    tx,
    "beanBatch",
    steps.flatMap((step) => (step.kind === "update" && !joining && Object.keys(step.content).length > 0 ? [step.batchId] : [])),
  );
  const source = tabletSource(tablet);

  /** Whether the Location's tablets, this one included, may have something to be written. */
  let writesDue = screened.due || leftOutDue;
  for (const step of steps) {
    if (step.kind === "delete") {
      // A weight held back on the record goes with its row: it is judged now, for the last time, where the Location's lock is held.
      const gone = knownRecords.get(step.batchId);
      if (gone?.heldBack && gone.heldBack.locationId === locationId) await settleHeldWeight(tx, tablet.tabletId, step.batchId, gone.localId, gone, gone.heldBack, true);
      await tx.$executeRaw`DELETE FROM tablet_bean_batches WHERE tablet_id = ${tablet.tabletId}::uuid AND batch_id = ${step.batchId}::uuid`;
      // Deleted before the tablet joined, it is written again if the Location offers it.
      if (!joining) {
        const at = deletedAt(await transactionTime(tx), step.updatedAt);
        await applyEdits(tx, step.batchId, locationId, step.edits, at, seenAt.get(step.batchId) ?? null, source);
      }
      writesDue = true;
      continue;
    }
    const { batch } = step;
    // A joining tablet brings only what it offers itself: one it archived stays out, to be taken up if un-archived.
    if (step.kind === "add" && joining && (!bringing || batch.archived)) {
      writesDue = (await leaveOut(tx, tablet.tabletId, "beanBatch", leftOutRecord(batch))) || writesDue;
      continue;
    }
    let batchId: string;
    if (step.kind === "add") {
      const created = await tx.beanBatch.create({
        data: { beanId: step.beanId, content: batchContent(batch.record) as Prisma.InputJsonObject, createdLocationId: locationId },
        select: { id: true },
      });
      batchId = created.id;
      await recordJoined(tx, { kind: "beanBatch", id: batchId }, batchContent(batch.record), batch.updatedAt, source);
    } else {
      batchId = step.batchId;
    }
    // What a joining tablet changed before it joined is written over.
    if (step.kind === "add" || step.kind === "map" || joining) writesDue = true;
    if (step.kind === "update" && !joining) {
      const known = knownRecords.get(batchId);
      const edit = { values: step.content, at: batch.updatedAt, seenAt: contentSeenAt.get(batchId) ?? null, ...(known ? { held: heldIn(batchContent(known.record), step.content) } : {}) };
      writesDue = (await editContent(tx, { kind: "beanBatch", id: batchId }, edit, source)).writesDue || writesDue;
      // A Batch Code changed on the tablet is no edit (ADR-0036): the batch's is written over it.
      if (known && !sameValue(heldBatchCode(known.record), heldBatchCode(batch.record))) writesDue = true;
    }
    const known = step.kind === "update" ? knownRecords.get(batchId) : undefined;
    // A weight changed on a record the map holds may be DYE2's subtraction of a Shot's dose, which is no weight entered (ADR-0037).
    const weighed = step.kind === "update" && known && !joining ? await weighChange(tx, tablet, locationId, batch.localId, known, step.edits, batch.updatedAt, batch.weightRemaining) : null;
    const applied =
      step.kind === "map" || (step.kind === "update" && joining)
        ? null
        : await applyEdits(tx, batchId, locationId, weighed?.edits ?? step.edits, batch.updatedAt, seenAt.get(batchId) ?? null, source, heldThere(known));
    // A weight DYE2 left is written over where the Location's differs, and one no longer held back may be.
    if (applied?.changed || weighed?.judged === "subtracted" || weighed?.subtracted || (known?.heldBack && !joining && weighed?.judged !== "heldBack")) writesDue = true;
    // A report shows nothing of what the tablet saw of others' decisions, only of the one its own edit made.
    const decided = applied?.decidedAt ?? null;
    await saveRecord(tx, tablet.tabletId, batchId, batch.localId, batch.record, batch.updatedAt, decided === null ? null : { at: decided, locationId }, null);
    await saveWeightHeld(tx, tablet.tabletId, batchId, weightHeld(known, batch.weightRemaining, applied?.count ?? null, weighed?.judged === "subtracted" || weighed?.subtracted ? { count: weighed.count } : undefined));
    // A weight held back at the Location the tablet has left stays held back, to be entered there: joining judges nothing.
    if (!joining && (known?.heldBack || weighed?.heldBack)) await saveHeldBack(tx, tablet.tabletId, batchId, weighed?.heldBack ?? null);
    // A record whose global id is lost has it written back.
    if (batch.globalId !== batchId) writesDue = true;
  }
  if (writesDue) await notify(tx, "library_changes", locationId);
  return takenInAt;
}

/** Whether a tablet's record of a batch (`known`) had it at its Location, as one not archived is; undefined without one. */
function heldThere(known: { archived: boolean } | undefined): boolean | undefined {
  return known === undefined ? undefined : !known.archived;
}

/** What a tablet's record of a batch was known as, as a change of its weight is judged (`weighChange`). */
type WeighedKnown = WeighedRecord & { updatedAt?: Date | null; weightCount?: string | null; seenAt: Date | null; archived: boolean };

/**
 * The doses of the tablet's latest Shots of the batch its record `localId`
 * is of, oldest first, that DYE2 may have subtracted from the record's
 * weight since the record known was last changed (`after`, null where its
 * time is not known) and by `until`, the time of the record now, both by
 * the tablet's clock, as a Shot's is: those pulled since
 * SUBTRACTED_WITHIN_MS before the one, as DYE2 subtracts a Shot once Decaid
 * has stored it, and no later than the other. Each by its measured dose,
 * else the dose its Workflow was set to, as DYE2 reads it, and none of a
 * Shot with neither, which DYE2 subtracts nothing for. By the tablet's own
 * id for the batch, which a Shot names, so one not yet linked to the
 * Library's batch counts too.
 */
async function subtractedDoses(tx: Prisma.TransactionClient, tabletId: string, localId: string, after: Date | null, until: Date): Promise<number[]> {
  const rows = await tx.$queryRaw<{ dose: number }[]>`
    SELECT latest.dose FROM (
      SELECT COALESCE(actual_dose, target_dose)::double precision AS dose, pulled_at
      FROM shots
      WHERE tablet_id = ${tabletId}::uuid AND bean_batch_id = ${localId} AND pulled_at <= ${until}::timestamptz
        AND (${after}::timestamptz IS NULL OR pulled_at > ${after}::timestamptz - ${SUBTRACTED_WITHIN_MS / 1000} * interval '1 second')
        AND COALESCE(actual_dose, target_dose) > 0
      ORDER BY pulled_at DESC LIMIT ${SUBTRACTED_SHOTS_READ}
    ) AS latest ORDER BY latest.pulled_at`;
  return rows.map((row) => row.dose);
}

/** What `weighChange` made of a record's changes: those left to apply, how its weight was judged, what is now held back, and the count a weight DYE2 left is of. */
interface Weighed {
  edits: LocationEdit[];
  judged: WeightJudged | null;
  heldBack: HeldBackWeight | null;
  count: string | null;
  /** Whether the weight the record now holds is DYE2's subtraction though another stays held back: it is kept as a weight the record held. */
  subtracted?: boolean;
}

/**
 * Judges the weight among a tablet's changes to a record of a batch (`edits`,
 * from `editsSince`), the record now timed `at` (ADR-0037, `judgeWeight`):
 * one DYE2 left as it subtracted its tablet's Shots' doses is no change, and
 * is kept as a weight the record held, of the count the weight before it
 * was of (`count`); one that may be such, of a Shot yet to be stored, is no
 * change yet, and is held back (`heldBack`), every instance being told, so
 * that one judges it again once a Shot of the tablet is stored or
 * WEIGHT_HELD_BACK_MS pass (`HeldWeights`). One held back already stays held
 * back since it first was. One changed together with whether the batch is
 * archived is entered, as DYE2 writes the weight alone, but one held back
 * already and unchanged is judged as it was, whatever else changed since. Null judgement where
 * the weight did not change.
 */
async function weighChange(
  tx: Prisma.TransactionClient,
  tablet: ReportingTablet,
  locationId: string,
  localId: string,
  known: WeighedKnown,
  edits: readonly LocationEdit[],
  at: Date,
  weight: number | null,
): Promise<Weighed> {
  const edit = edits.find((change) => change.field === "remainingWeight");
  if (!edit || edit.field !== "remainingWeight") {
    // No change of weight to judge: the record holds the one known, or one it held or was written. A weight held back
    // stays so, unless the record has gone back to the weight it replaced, which leaves nothing to enter.
    const kept = known.heldBack && weight !== known.heldBack.had ? known.heldBack : null;
    return { edits: [...edits], judged: kept ? "heldBack" : null, heldBack: kept, count: null };
  }
  const count = edit.hadCount ?? null;
  /** Whether the record still holds the weight held back: it has not changed, whatever else has. */
  const stillHeld = known.heldBack?.weight === edit.value;
  const rest = edits.filter((change) => change !== edit);
  // A weight held back at a Location the tablet has left stays as it is, to be entered there. One changed since, at the
  // Location it is at now, is judged against the record written there, and at once, as one weight is held back at a time.
  if (known.heldBack && !stillHeld && known.heldBack.locationId !== locationId) {
    if (edit.value === known.weightRemaining) return { edits: rest, judged: "heldBack", heldBack: known.heldBack, count };
    const here = { ...known, heldBack: null };
    const fresh = judgeWeight(here, edit.value, await subtractedDoses(tx, tablet.tabletId, localId, known.updatedAt ?? null, at), true);
    const hereCount = known.weightCount ?? null;
    if (fresh === "subtracted") return { edits: rest, judged: "heldBack", heldBack: known.heldBack, count: hereCount, subtracted: true };
    const entered: LocationEdit = { field: "remainingWeight", value: edit.value, had: known.weightRemaining, ...(hereCount ? { hadCount: hereCount } : {}) };
    return { edits: [...rest, entered], judged: "heldBack", heldBack: known.heldBack, count: hereCount };
  }
  // DYE2 writes the weight alone: one changed with whether the batch is archived is a barista's. Not one held back
  // already, which was changed before that and is judged as it was, at its own time.
  if (!stillHeld && edits.some((change) => change.field === "at")) return { edits: [...edits], judged: "entered", heldBack: null, count };
  const after = known.heldBack ? (known.heldBack.after === null ? null : new Date(known.heldBack.after)) : (known.updatedAt ?? null);
  const until = known.heldBack && stillHeld ? new Date(known.heldBack.at) : at;
  const judged = judgeWeight(known, edit.value, await subtractedDoses(tx, tablet.tabletId, localId, after, until));
  // One cleared is entered, as is any other `judgeWeight` takes so.
  if (edit.value === null) return { edits: [...edits], judged: "entered", heldBack: null, count };
  // DYE2 subtracting from the weight held back, which may be a barista's: that weight stays held back as it was, to be
  // judged at its own time, and the Shots pulled since then count against it. Before any other reading of the record's
  // weight, so a second Shot subtracted from it leaves it held back too.
  if (known.heldBack && !stillHeld && edit.value < known.heldBack.weight) {
    const since = await subtractedDoses(tx, tablet.tabletId, localId, new Date(known.heldBack.at), at);
    if (subtractedFrom([known.heldBack.weight], since, edit.value)) return { edits: rest, judged: "heldBack", heldBack: known.heldBack, count, subtracted: true };
  }
  if (judged === "subtracted") return { edits: rest, judged, heldBack: null, count };
  if (judged === "entered") return { edits: [...edits], judged, heldBack: null, count };
  // One still held is kept as it was first held back, with its time and its Location: a write of another field since has
  // changed the record's time, not the weight's, and its Machine may have moved.
  const heldBack: HeldBackWeight =
    known.heldBack && stillHeld
      ? known.heldBack
      : {
          weight: edit.value,
          had: edit.had,
          hadCount: count,
          at: at.toISOString(),
          after: after === null ? null : after.toISOString(),
          locationId: known.heldBack?.locationId ?? locationId,
          machineId: known.heldBack?.machineId ?? tablet.machineId,
          seenAt: known.heldBack ? known.heldBack.seenAt : (known.seenAt?.toISOString() ?? null),
          there: known.heldBack ? known.heldBack.there : !known.archived,
          since: known.heldBack?.since ?? (await transactionTime(tx)).toISOString(),
        };
  await notify(tx, "held_weights", tablet.tabletId);
  return { edits: rest, judged, heldBack, count };
}

async function saveHeldBack(tx: Prisma.TransactionClient, tabletId: string, batchId: string, heldBack: HeldBackWeight | null): Promise<void> {
  await tx.$executeRaw`
    UPDATE tablet_bean_batches SET weight_held_back = ${heldBack === null ? null : JSON.stringify(heldBack)}::jsonb
    WHERE tablet_id = ${tabletId}::uuid AND batch_id = ${batchId}::uuid`;
}

/**
 * Judges a weight held back on a tablet's record of a batch (ADR-0037),
 * for the last time where `final`: one the tablet's Shots explain as DYE2's
 * subtraction enters nothing; one they do not is, once `final`, the weight a
 * barista entered, at the Location and from the Machine it was first held
 * back at, timed by the record as it first held it and judged by what the
 * record it replaced had seen, as the report that brought it would have
 * been taken. The caller holds the tablet's lock, and that Location's where
 * `final`, or takes it here (`lock`). Says how it was judged; unless still
 * held back, the row holds it no more, and the Location's tablets are told.
 */
async function settleHeldWeight(
  tx: Prisma.TransactionClient,
  tabletId: string,
  batchId: string,
  localId: string,
  known: WeighedRecord & { weightCount?: string | null },
  heldBack: HeldBackWeight,
  final: boolean,
  lock = false,
): Promise<WeightJudged> {
  const doses = await subtractedDoses(tx, tabletId, localId, heldBack.after === null ? null : new Date(heldBack.after), new Date(heldBack.at));
  const judged = judgeWeight({ ...known, heldBack }, heldBack.weight, doses, final);
  if (judged === "heldBack") return judged;
  let entered: string | null = null;
  if (judged === "entered") {
    if (lock) await lockLocation(tx, heldBack.locationId);
    const edit: LocationEdit = { field: "remainingWeight", value: heldBack.weight, had: heldBack.had, ...(heldBack.hadCount ? { hadCount: heldBack.hadCount } : {}) };
    const source = tabletSource({ machineId: heldBack.machineId, tabletId });
    const seenAt = heldBack.seenAt === null ? null : new Date(heldBack.seenAt);
    entered = (await applyEdits(tx, batchId, heldBack.locationId, [edit], new Date(heldBack.at), seenAt, source, heldBack.there)).count;
  }
  // Kept as a weight the record held only while it still holds it: DYE2, or the previous release's write (ADR-0025), may have set another since.
  if (known.weightRemaining === heldBack.weight) {
    const kept = { weightRemaining: known.weightRemaining, writtenWeights: known.writtenWeights ?? [], weightCount: known.weightCount ?? null };
    await saveWeightHeld(tx, tabletId, batchId, weightHeld(kept, heldBack.weight, entered, judged === "subtracted" ? { count: heldBack.hadCount } : undefined));
  } else if (entered !== null && (known.weightCount ?? null) === heldBack.hadCount) {
    // The record holds what DYE2 left of the weight just entered: a weight of the count that entry started, and the only
    // one. Not where its weight is of another count since, as one changed at a Location its Machine moved to.
    await saveWeightHeld(tx, tabletId, batchId, { count: entered, written: [{ weight: known.weightRemaining, count: entered }] });
  }
  await saveHeldBack(tx, tabletId, batchId, null);
  await notify(tx, "library_changes", heldBack.locationId);
  return judged;
}

/**
 * Judges again each weight held back on the tablet's records (ADR-0037), as
 * a Shot of the tablet is stored, as WEIGHT_HELD_BACK_MS pass, and as an
 * instance starts (`settleHeldWeight`), one held back that long, by
 * PostgreSQL's clock, for the last time. A transaction for each Location
 * its weights were held back at, as its Machine may have moved since: each
 * takes the tablet's lock, as its intake does, and then that one Location's,
 * so no two Locations' locks are held together, and several instances
 * judging at once decide each weight once. Says how long until the next is
 * due, in milliseconds, or null where none is held back any more.
 */
export async function judgeHeldWeights(prisma: PrismaService, tabletId: string): Promise<number | null> {
  // One that names no Location was not written by this release, and is dropped.
  await prisma.$executeRaw`
    UPDATE tablet_bean_batches SET weight_held_back = NULL
    WHERE tablet_id = ${tabletId}::uuid AND weight_held_back IS NOT NULL AND jsonb_typeof(weight_held_back -> 'locationId') IS DISTINCT FROM 'string'`;
  const locations = await prisma.$queryRaw<{ locationId: string }[]>`
    SELECT DISTINCT weight_held_back ->> 'locationId' AS "locationId" FROM tablet_bean_batches
    WHERE tablet_id = ${tabletId}::uuid AND weight_held_back IS NOT NULL ORDER BY 1`;
  let next: number | null = null;
  for (const { locationId } of locations) {
    const wait = await prisma.$transaction(async (tx): Promise<number | null> => {
      await lockTablet(tx, tabletId);
      const rows = await tx.$queryRaw<
        { batchId: string; localId: string; record: Record<string, unknown>; weightRemaining: number | null; written: unknown; weightCount: string | null; heldBack: unknown; waitMs: number | null }[]
      >`
        SELECT batch_id::text AS "batchId", local_id AS "localId", record,
          written_weights AS written, weight_count_version_id::text AS "weightCount", weight_held_back AS "heldBack",
          CASE WHEN jsonb_typeof(record -> 'weightRemaining') = 'number' THEN (record ->> 'weightRemaining')::double precision END AS "weightRemaining",
          (EXTRACT(EPOCH FROM (weight_held_back ->> 'since')::timestamptz - statement_timestamp()) * 1000 + ${WEIGHT_HELD_BACK_MS})::double precision AS "waitMs"
        FROM tablet_bean_batches
        WHERE tablet_id = ${tabletId}::uuid AND weight_held_back ->> 'locationId' = ${locationId} ORDER BY batch_id`;
      let soonest: number | null = null;
      for (const row of rows) {
        const heldBack = readHeldBackWeight(row.heldBack);
        if (heldBack === null) {
          await saveHeldBack(tx, tabletId, row.batchId, null);
          continue;
        }
        const waitMs = row.waitMs ?? 0;
        const known = { ...row, writtenWeights: readWrittenWeights(row.written), heldBack };
        if ((await settleHeldWeight(tx, tabletId, row.batchId, row.localId, known, heldBack, waitMs <= 0, true)) === "heldBack") {
          soonest = soonest === null ? waitMs : Math.min(soonest, waitMs);
        }
      }
      return soonest;
    }, INTAKE_TRANSACTION);
    if (wait !== null) next = next === null ? wait : Math.min(next, wait);
  }
  return next;
}

/** Every tablet with a weight held back, as an instance reads them when it starts and after it listens anew. */
export async function tabletsHoldingWeights(prisma: PrismaService): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ tabletId: string }[]>`SELECT DISTINCT tablet_id::text AS "tabletId" FROM tablet_bean_batches WHERE weight_held_back IS NOT NULL`;
  return rows.map((row) => row.tabletId);
}

/**
 * Has each instance judge again the weights held back on the records of the
 * tablet that reported the Shot, once the Shot is stored (ADR-0037): it may
 * be the one DYE2 subtracted. In the transaction storing it, which takes no
 * lock for it. Nothing where the tablet has none held back, as a rule.
 */
export async function announceShotToHeldWeights(tx: Prisma.TransactionClient, shotId: string): Promise<void> {
  const rows = await tx.$queryRaw<{ tabletId: string }[]>`
    SELECT shot.tablet_id::text AS "tabletId" FROM shots AS shot
    WHERE shot.id = ${shotId} AND EXISTS (SELECT 1 FROM tablet_bean_batches AS held WHERE held.tablet_id = shot.tablet_id AND held.weight_held_back IS NOT NULL)`;
  for (const row of rows) await notify(tx, "held_weights", row.tabletId);
}

/** A reported batch as what the Library leaves out is judged: set aside when archived on the tablet. */
function leftOutRecord(batch: ReportedBatch): { localId: string; setAside: boolean } {
  return { localId: batch.localId, setAside: batch.archived };
}

/**
 * Makes a tablet's changes to a batch at its Location, timed by the edit,
 * from a tablet whose record of the batch had seen the Location's decision of
 * its presence there at `seenAt`, or none, each kept as a version, or, if it
 * lost, as a Lost Edit (location-state.ts). `held` is whether the tablet's
 * last known record of the batch had it at the Location, absent where the
 * server holds no such record. Says whether any changed the
 * Location's state, when the edit decided the batch's presence there,
 * which the tablet's record has seen then, null if it did not, and the count
 * a weight it entered started (`count`), null if it entered none.
 */
async function applyEdits(
  tx: Prisma.TransactionClient,
  batchId: string,
  locationId: string,
  edits: readonly LocationEdit[],
  at: Date,
  seenAt: Date | null,
  source: EditSource,
  held?: boolean,
): Promise<{ changed: boolean; decidedAt: Date | null; count: string | null }> {
  let changed = false;
  let decidedAt: Date | null = null;
  let count: string | null = null;
  for (const edit of edits) {
    if (edit.field === "at") {
      decidedAt = edit.value ? await addBatchAt(tx, batchId, locationId, at, seenAt, source, held) : await finishBatchAt(tx, batchId, locationId, at, seenAt, source, held);
      changed = decidedAt !== null || changed;
    } else {
      // A weight of zero a barista enters finishes the batch there (ADR-0037), unless the same change added or finished it:
      // a record created or un-archived holding zero is added, as its tablet has it. The tablet's record has not seen that
      // finish, which is written to it as to the Location's other tablets, so it is no decision of its own.
      const finishing = edits.some((other) => other.field === "at") ? undefined : { seenAt, ...(held === undefined ? {} : { held }) };
      const entry = await enterRemainingWeight(tx, batchId, locationId, edit, at, source, finishing);
      changed = entry.entered || changed;
      count = entry.versionId ?? count;
    }
  }
  return { changed, decidedAt, count };
}

/** What a tablet's row of a batch is to hold of the weights its record has held: the count the record's weight is of, and the weights kept (`written_weights`). */
interface WeightHeld {
  count: string | null;
  written: readonly WrittenWeight[];
}

/**
 * What the row is to hold once the tablet's record is known to hold `weight`
 * (ADR-0037), or null where nothing changes. The weights kept are those the
 * record has held or been written under the count its weight is of, its own
 * entry and each write of the server's, and every write noted after the one
 * it holds, still in flight: a report going back to one of them, as a form
 * opened on the tablet before a Shot and saved after it does, is no weight a
 * barista entered. The record's weight is
 *
 * - one its barista entered that started the Location's count (`entered`,
 *   the count), which has seen that count, and is the only weight of it;
 * - one the server's write set (`written`, with the count it was worked out
 *   from where the write was awaited), which has seen that write's count;
 * - one that is otherwise a weight kept, as when the answer to its write
 *   was lost, which has seen the count kept with it.
 *
 * A weight of another count goes once the record holds one of a new count: a
 * write planned before a barista's entry sets no weight over it, as it
 * expects the weight before it (`LibraryWrite.expected`).
 */
function weightHeld(
  known: { weightRemaining: number | null; writtenWeights: readonly WrittenWeight[]; weightCount: string | null } | undefined,
  weight: number | null,
  entered: string | null,
  written?: { count: string | null | undefined },
): WeightHeld | null {
  const kept = known?.writtenWeights ?? [];
  let count: string | null;
  let index = kept.length;
  if (entered !== null) count = entered;
  else {
    const shown = written !== undefined || weight !== known?.weightRemaining ? writtenWeightHeld(kept, weight) : null;
    if (written === undefined && shown === null) return null;
    count = written !== undefined && written.count !== undefined ? written.count : (shown?.count ?? known?.weightCount ?? null);
    if (shown) index = kept.lastIndexOf(shown);
  }
  // One weight of a count is kept once, as the record goes back to it, so the latest of the count fit in the few kept.
  const before = entered !== null ? [] : kept.slice(0, index).filter((other) => other.count === count && other.weight !== weight);
  return { count, written: [...before, { weight, count }, ...kept.slice(index + 1)].slice(-WRITTEN_WEIGHTS_KEPT) };
}

async function saveWeightHeld(tx: Prisma.TransactionClient, tabletId: string, batchId: string, held: WeightHeld | null): Promise<void> {
  if (held === null) return;
  await tx.$executeRaw`
    UPDATE tablet_bean_batches SET weight_count_version_id = ${held.count}::uuid, written_weights = ${JSON.stringify(held.written)}::jsonb
    WHERE tablet_id = ${tabletId}::uuid AND batch_id = ${batchId}::uuid`;
}

/**
 * Keeps that the server is about to write the weight to the tablet's record
 * of the batch, worked out from the count given, before the write is sent
 * (ADR-0037): should its answer be lost, as with the connection, the
 * tablet's next report shows the weight, which is then known for the
 * server's own and no weight a barista entered. In PostgreSQL, as the report
 * may reach another instance, under the tablet's lock, as its intake
 * rewrites what is kept. The latest few are kept (WRITTEN_WEIGHTS_KEPT),
 * until the record holds a weight of another count (`weightHeld`).
 */
export async function noteWeightWritten(prisma: PrismaService, tabletId: string, batchId: string, weight: number | null, count: string | null): Promise<void> {
  const entry: WrittenWeight = { weight, count };
  // One statement, which waits for the tablet's lock, as intake holds it, before it reads what is kept: so it adds to
  // what an intake kept, and no transaction of its own waits for a connection or times out.
  await prisma.$executeRaw`
    WITH tablet AS (SELECT id FROM tablets WHERE id = ${tabletId}::uuid FOR NO KEY UPDATE)
    UPDATE tablet_bean_batches SET written_weights = (
      SELECT COALESCE(jsonb_agg(kept.entry ORDER BY kept.position), '[]'::jsonb)
      FROM (
        SELECT listed.entry, listed.position
        FROM jsonb_array_elements(written_weights || ${JSON.stringify([entry])}::jsonb) WITH ORDINALITY AS listed(entry, position)
        ORDER BY listed.position DESC LIMIT ${WRITTEN_WEIGHTS_KEPT}
      ) AS kept
    )
    WHERE tablet_id = ${tabletId}::uuid AND batch_id = ${batchId}::uuid AND EXISTS (SELECT 1 FROM tablet)`;
}

/**
 * Records a batch's record as Decaid returned the plugin's write of it (whose
 * fields were `written`), as `recordBeanWritten` does a Bean's: a change the
 * tablet made at its Location since its last report, which the write kept,
 * such as archiving the batch just before the server wrote its global id, is
 * taken in as a report would take it (`editsInAnswer`). The record has seen
 * the Location's decision of the batch's presence that the write carried
 * (`seen`), as Decaid answered after it, if its Machine is still at that
 * Location, or, deciding it itself, its own, and the latest edit of the
 * batch's content the write carried (`contentSeen`), if it holds that content
 * (`holdsWrittenContent`); null says nothing new,
 * as for an answer to a write no longer awaited. A field of its content the
 * write did not set that differs from the record known was edited on the
 * tablet since, and is merged as a report's edit would be (ADR-0020). A
 * weight the write carried was worked out from the count `weightCount`,
 * which the record has then seen, and `weightSent` is that weight; both are
 * undefined for a write that carried none, or one no longer awaited. A write
 * that carried a weight and set none, as the tablet's barista changed it
 * first, holds no weight of the server's: a change of it to the weight the
 * write carried is the barista's entry.
 */
export async function recordBatchWritten(
  prisma: PrismaService,
  tablet: AnsweringTablet,
  batchId: string,
  written: ReadonlySet<string>,
  record: Record<string, unknown>,
  updatedAt: string | null,
  seen: SeenDecision | null,
  contentSeen: Date | null,
  weightCount?: string | null,
  weightSent?: number | null,
): Promise<AnswerRecorded> {
  if (!isRecordId(record.id) || globalIdOf(record) !== batchId.toLowerCase()) return "notTheItem";
  const localId = record.id;
  return prisma.$transaction(async (tx): Promise<AnswerRecorded> => {
    if (!(await lockHeldMachine(tx, tablet))) return "released";
    await lockTablet(tx, tablet.tabletId);
    if ((await tx.beanBatch.count({ where: { id: batchId } })) === 0) return "notTheItem";
    const other = await tx.tabletBeanBatch.findUnique({ where: { tabletId_localId: { tabletId: tablet.tabletId, localId } }, select: { batchId: true } });
    if (other && other.batchId !== batchId) return "notTheItem";
    const locationId = await sharingLocation(tx, tablet.machineId);
    const [row] = await tx.$queryRaw<
      {
        archived: boolean;
        weightRemaining: number | null;
        seenAt: Date | null;
        record: Record<string, unknown>;
        contentSeenAt: Date | null;
        written: unknown;
        weightCount: string | null;
        heldBack: unknown;
        updatedAt: Date | null;
      }[]
    >`
      SELECT (record ->> 'archived') = 'true' AS archived, ${seenAtSql(locationId)} AS "seenAt", record, content_seen_at AS "contentSeenAt",
        written_weights AS written, weight_count_version_id::text AS "weightCount", weight_held_back AS "heldBack", record_updated_at AS "updatedAt",
        CASE WHEN jsonb_typeof(record -> 'weightRemaining') = 'number' THEN (record ->> 'weightRemaining')::double precision END AS "weightRemaining"
      FROM tablet_bean_batches WHERE tablet_id = ${tablet.tabletId}::uuid AND batch_id = ${batchId}::uuid`;
    // The weight this write carried was kept as it was sent (`noteWeightWritten`), the latest of its weight and count;
    // an answer setting none shows it never landed. A report taken in since may have kept others after it.
    const pending = row ? readWrittenWeights(row.written) : [];
    let noted = -1;
    if (weightCount !== undefined && !written.has("weightRemaining")) {
      for (let index = pending.length - 1; index >= 0 && noted < 0; index--) if (pending[index]!.weight === (weightSent ?? null) && pending[index]!.count === weightCount) noted = index;
    }
    const unwritten = noted >= 0;
    const known = row ? { ...row, writtenWeights: unwritten ? pending.filter((_kept, index) => index !== noted) : pending, heldBack: readHeldBackWeight(row.heldBack) } : undefined;
    const at = updatedAt === null ? null : new Date(updatedAt);
    // A weight the write found changed may be DYE2's subtraction of the Shot the write was planned for (ADR-0037).
    const weighed =
      known && locationId !== null ? await weighChange(tx, tablet, locationId, localId, known, editsInAnswer(known, record, written), at ?? (await transactionTime(tx)), weightOf(record)) : null;
    const edits = weighed?.edits ?? editsInAnswer(known ?? null, record, written);
    const source = tabletSource(tablet);
    let decided: SeenDecision | null = null;
    let changed = false;
    let entered: string | null = null;
    if (locationId !== null && edits.length > 0) {
      await lockLocation(tx, locationId);
      const applied = await applyEdits(tx, batchId, locationId, edits, at ?? (await transactionTime(tx)), known?.seenAt ?? null, source, heldThere(known));
      changed = applied.changed;
      entered = applied.count;
      decided = applied.decidedAt === null ? null : { at: applied.decidedAt, locationId };
    }
    let edited: EditOutcome | null = null;
    if (known) {
      // Edited on the tablet before Decaid answered: judged by what the record had seen before.
      const values = Object.fromEntries(Object.entries(changedFields(batchContent(known.record), batchContent(record))).filter(([field]) => !written.has(field)));
      const edit = { values, at: at ?? (await transactionTime(tx)), seenAt: known.contentSeenAt, held: heldIn(batchContent(known.record), values) };
      edited = await editContent(tx, { kind: "beanBatch", id: batchId }, edit, source);
      changed = edited.writesDue || changed;
      // A Batch Code changed on the tablet before Decaid answered, which the write left as it was, is written over (ADR-0036).
      if (!written.has(BATCH_CODE_FIELD) && !sameValue(heldBatchCode(known.record), heldBatchCode(record))) changed = true;
    }
    // A weight DYE2 left is written over where the Location's differs, and one no longer held back may be.
    if (weighed && (weighed.judged === "subtracted" || weighed.subtracted || (known?.heldBack && weighed.judged !== "heldBack"))) changed = true;
    if (changed && locationId !== null) await notify(tx, "library_changes", locationId);
    const holds = contentSeen !== null && (await holdsWrittenContent(tx, { kind: "beanBatch", id: batchId }, batchRecordValues(record), edited, contentSeen));
    await saveRecord(tx, tablet.tabletId, batchId, localId, record, at, decided ?? (seen?.locationId === locationId ? seen : null), holds ? contentSeen : null);
    const set = written.has("weightRemaining") ? { count: weightCount } : weighed?.judged === "subtracted" || weighed?.subtracted ? { count: weighed.count } : undefined;
    const held = weightHeld(known, weightOf(record), entered, set);
    await saveWeightHeld(tx, tablet.tabletId, batchId, held ?? (known && unwritten ? { count: known.weightCount, written: known.writtenWeights } : null));
    // Judged only where the Machine takes part at a Location: one that has left its Location keeps a weight held back there, to be entered there.
    if (weighed && (known?.heldBack || weighed.heldBack)) await saveHeldBack(tx, tablet.tabletId, batchId, weighed.heldBack);
    return "recorded";
  }, INTAKE_TRANSACTION);
}

/**
 * Saves the tablet's record of a batch as the one it holds, under its local
 * id, as `saveRecord` in beans.ts does a Bean's, with a decision of the
 * batch's presence at its Location it has now seen (`seen`): one the
 * server's write carried, or one its own edit made. It keeps the latest it
 * has seen at one Location (`keepSeenSql`): a write planned before the
 * tablet's own later decision, such as one of a remaining weight answered
 * after a report that archived the batch, shows that decision no less. Null
 * keeps the one known. So does it keep the latest edit of the batch's
 * content it has seen (`contentSeen`).
 */
async function saveRecord(
  tx: Prisma.TransactionClient,
  tabletId: string,
  batchId: string,
  localId: string,
  record: Record<string, unknown>,
  updatedAt: Date | null,
  seen: SeenDecision | null,
  contentSeen: Date | null,
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO tablet_bean_batches (tablet_id, batch_id, local_id, record, record_updated_at, seen_at, seen_location_id, content_seen_at)
    VALUES (${tabletId}::uuid, ${batchId}::uuid, ${localId}, ${JSON.stringify(record)}::jsonb, ${updatedAt}::timestamptz,
      ${seen?.at ?? null}::timestamptz, ${seen?.locationId ?? null}::uuid, ${contentSeen}::timestamptz)
    ON CONFLICT (tablet_id, batch_id) DO UPDATE SET
      local_id = EXCLUDED.local_id, record = EXCLUDED.record, record_updated_at = EXCLUDED.record_updated_at, ${keepSeenSql("tablet_bean_batches")},
      ${keepContentSeenSql("tablet_bean_batches")}`;
  // The Shots and Workflow changes that name the record by this id are linked to the item, if they were not yet
  // (shots/links.ts, machine-events/workflow-links.ts).
  // A Shot so linked counts against the batch's weight where it was pulled, which that Location's tablets are then written.
  if ((await linkShots(tx, "beanBatch", tabletId, batchId, localId)) > 0) await notify(tx, "library_changes", batchId);
  await linkWorkflowChanges(tx, "beanBatch", tabletId, batchId, localId);
}
