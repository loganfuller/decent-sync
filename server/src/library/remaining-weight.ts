import type { Prisma } from "../generated/prisma/client.js";
import { notify } from "../notifications.js";

// A Bean Batch's Remaining Weight at a Location, worked out as it is read
// (ADR-0037): the weight its count there starts from, less the dose of each
// Shot linked to the batch that was pulled there since, plus what Batch Moves
// have brought there since, less what they have taken away, and never below
// zero. Nothing here is kept: the count's start is a row of
// `batch_locations`, the Shots are the Shots, and the moves are the rows of
// `batch_moves`. Every read of a weight, and a move deciding what a Location
// has, works it out through here and nowhere else.

/**
 * A Location's count of a batch: when it started, which is when Shots count
 * from, and the version that started it (`remaining_weight_version_id`),
 * which is what moves count by, null where none is known.
 */
export interface Count {
  batchId: string;
  locationId: string;
  at: Date;
  versionId: string | null;
}

/** The Shots that count against a count, and the coffee they used, unrounded, so that only what is shown is rounded. */
export interface Used {
  shots: number;
  weight: number;
}

/** What Batch Moves have done to a count since it started, in grams, unrounded. */
export interface Moved {
  /** The amounts moved to the Location, in all and from each Location they left, null for one deleted since. */
  in: number;
  from: { locationId: string | null; weight: number }[];
  /** The amounts moved away from it, in all and to each Location they joined. */
  away: number;
  to: { locationId: string | null; weight: number }[];
  /** For a count that started with a move, the Location it arrived from, null within it for one deleted since; null for a count that a weight entered started. */
  startedBy: { fromLocationId: string | null } | null;
}

/** No move since a count started, which a weight entered started. */
export const NOT_MOVED: Moved = { in: 0, from: [], away: 0, to: [], startedBy: null };

export function countKey(batchId: string, locationId: string): string {
  return `${batchId} ${locationId}`;
}

/**
 * What the Shots pulled at each Location since its count of the batch
 * started used, by `countKey`, for the counts given, each with the time it
 * started as the batch's row was read (ADR-0037). The time is taken from
 * that read, not looked up again, so a weight entered in between is never
 * paired with the Shots of another. Every Shot linked to the batch whose
 * Location is that one and that was pulled after the count started,
 * Unfinished Shots and Trial Shots among them, each by its measured dose,
 * else the dose its Workflow was set to, else nothing. A Shot with no
 * Location, or pulled where the batch has no weight, is in none. Nothing is
 * kept: a Shot edited, linked to another batch, deleted or arriving late
 * changes the answer the next time it is read.
 */
export async function usedSince(db: Pick<Prisma.TransactionClient, "$queryRaw">, counts: readonly Count[]): Promise<Map<string, Used>> {
  if (counts.length === 0) return new Map();
  const rows = await db.$queryRaw<{ batchId: string; locationId: string; shots: number; weight: number }[]>`
    SELECT here.batch_id::text AS "batchId", here.location_id::text AS "locationId", count(*)::integer AS shots,
      COALESCE(sum(COALESCE(shot.actual_dose, shot.target_dose, 0)), 0)::double precision AS weight
    FROM unnest(${counts.map((count) => count.batchId)}::uuid[], ${counts.map((count) => count.locationId)}::uuid[], ${counts.map((count) => count.at)}::timestamptz[])
      AS here(batch_id, location_id, entered_at)
    JOIN shots AS shot ON shot.library_batch_id = here.batch_id AND shot.location_id = here.location_id AND shot.pulled_at > here.entered_at
    GROUP BY here.batch_id, here.location_id`;
  return new Map(rows.map((row) => [countKey(row.batchId, row.locationId), { shots: row.shots, weight: row.weight }]));
}

/**
 * What Batch Moves have brought to each Location and taken from it since its
 * count of the batch started, by `countKey`, for the counts given, in one
 * query however many there are. A move counts at a Location while the count
 * it found there (`from_count_version_id`, `to_count_version_id`) is still
 * that Location's: a weight entered since, through this release or the
 * previous one, is a new version and so a new count, which no earlier move
 * bears on, except that an entry timed before moves it is received after
 * takes them on (`enterRemainingWeight`). The move a count started with is what the count starts from, not a move
 * since. A move of a batch with no weight moved none, and is in none.
 */
export async function movedSince(db: Pick<Prisma.TransactionClient, "$queryRaw">, counts: readonly Count[]): Promise<Map<string, Moved>> {
  if (counts.length === 0) return new Map();
  const rows = await db.$queryRaw<{ batchId: string; locationId: string; fromLocationId: string | null; toLocationId: string | null; starts: boolean; weight: number }[]>`
    SELECT here.batch_id::text AS "batchId", here.location_id::text AS "locationId",
      move.from_location_id::text AS "fromLocationId", move.to_location_id::text AS "toLocationId",
      (move.to_location_id = here.location_id AND move.version_id IS NOT NULL AND move.version_id = here.count_version_id) AS starts,
      sum(move.amount)::double precision AS weight
    FROM unnest(${counts.map((count) => count.batchId)}::uuid[], ${counts.map((count) => count.locationId)}::uuid[], ${counts.map((count) => count.versionId)}::uuid[])
      AS here(batch_id, location_id, count_version_id)
    JOIN batch_moves AS move ON move.batch_id = here.batch_id AND move.amount IS NOT NULL
      AND (
        (move.to_location_id = here.location_id AND move.to_count_version_id IS NOT DISTINCT FROM here.count_version_id)
        OR (move.from_location_id = here.location_id AND move.from_count_version_id IS NOT DISTINCT FROM here.count_version_id)
      )
    GROUP BY 1, 2, 3, 4, 5
    ORDER BY 1, 2, 3, 4`;
  const moved = new Map<string, Moved>();
  for (const row of rows) {
    const key = countKey(row.batchId, row.locationId);
    const at = moved.get(key) ?? { in: 0, from: [], away: 0, to: [], startedBy: null };
    if (row.starts) at.startedBy = { fromLocationId: row.fromLocationId };
    else if (row.toLocationId === row.locationId) {
      at.in += row.weight;
      at.from.push({ locationId: row.fromLocationId, weight: row.weight });
    } else {
      at.away += row.weight;
      at.to.push({ locationId: row.toLocationId, weight: row.weight });
    }
    moved.set(key, at);
  }
  return moved;
}

/**
 * What each Location's bar on a batch's page is measured against (#763), by
 * `countKey`, unrounded, for the counts given: the initial amount of the
 * batch's current stay at the Location, plus what Batch Moves have brought
 * there since, less what they have taken away since. Worked out as it is
 * read, from the batch's history and its moves, in one query for each
 * however many counts there are, and never kept (ADR-0037).
 *
 * A stay runs from the batch's last leaving the Location, by a finish there
 * or a move of all of it away, in the order the server took the edits
 * (`seq`). Its initial amount is the first weight a count started from
 * since: a weight entered, the roasted weight a new batch starts with, or
 * the amount a move brought where it had none, each a version setting
 * `remainingWeight` at the Location once a version has added the batch
 * there: a weight typed on a tablet's record of a batch archived there, kept
 * alone while it is not there, is no stay's initial amount, whether the
 * record was finished there or never added. A weight cleared since starts it over,
 * as nothing is known of the batch while it was untracked. The moves since
 * are those that count against the stay's counts from that one on, as
 * `movedSince` counts them against the current one, so a move re-tagged to a
 * weight entered late (`enterRemainingWeight`) is counted as that weight
 * counts it. A move a later count started with, where Shots had overdrawn
 * the one before, is a move in.
 *
 * None for a count whose stay's initial amount the history does not give:
 * one the stay took over from an earlier stay, as a batch added again where
 * it was finished keeps its count until a weight is entered, or one no
 * version names, or one no version has added the batch at the Location
 * before. Its bar is measured against the count itself.
 */
export async function measuredAgainst(db: Pick<Prisma.TransactionClient, "$queryRaw">, counts: readonly Count[]): Promise<Map<string, number>> {
  if (counts.length === 0) return new Map();
  const batchIds = [...new Set(counts.map((count) => count.batchId.toLowerCase()))];
  const versions = await db.$queryRaw<{ id: string; batchId: string; locationId: string | null; fields: unknown }[]>`
    SELECT id::text AS id, item_id AS "batchId", location_id::text AS "locationId", fields
    FROM item_versions
    WHERE kind = 'beanBatch' AND item_id = ANY(${batchIds}::text[]) AND (fields ? 'atLocation' OR fields ? 'remainingWeight')
    ORDER BY seq`;
  const moves = await db.$queryRaw<{ batchId: string; fromLocationId: string | null; toLocationId: string | null; amount: number; versionId: string | null; fromCountVersionId: string | null; toCountVersionId: string | null }[]>`
    SELECT batch_id::text AS "batchId", from_location_id::text AS "fromLocationId", to_location_id::text AS "toLocationId", amount,
      version_id::text AS "versionId", from_count_version_id::text AS "fromCountVersionId", to_count_version_id::text AS "toCountVersionId"
    FROM batch_moves WHERE batch_id = ANY(${batchIds}::uuid[]) AND amount IS NOT NULL`;

  /** A stay as far as the history has been read: the version its initial amount came with, and every count started since. */
  interface Stay {
    initial: { versionId: string; weight: number };
    counts: Set<string>;
  }
  const stays = new Map<string, Stay>();
  // Where a version has added the batch, as every add, move in, scan and creation there records, and none has taken it away since. A weight
  // kept alone at a Location it is not at, as one typed on a tablet's record of it archived there, before or after it was there, starts no stay.
  const present = new Set<string>();
  const leave = (key: string) => {
    stays.delete(key);
    present.delete(key);
  };
  for (const version of versions) {
    const fields = typeof version.fields === "object" && version.fields !== null ? (version.fields as Record<string, unknown>) : {};
    // A move of all of it, kept at the Location joined, ends the stay at the Location left.
    if (typeof fields.movedFrom === "string" && fields.movedAll === true) leave(countKey(version.batchId, fields.movedFrom.toLowerCase()));
    if (version.locationId === null) continue;
    const key = countKey(version.batchId, version.locationId);
    if (fields.atLocation === false) leave(key);
    else if (fields.atLocation === true) present.add(key);
    if (!present.has(key)) continue;
    if (Object.prototype.hasOwnProperty.call(fields, "remainingWeight")) {
      const weight = fields.remainingWeight;
      if (typeof weight !== "number") stays.delete(key);
      else {
        const stay = stays.get(key) ?? { initial: { versionId: version.id, weight }, counts: new Set<string>() };
        stay.counts.add(version.id);
        stays.set(key, stay);
      }
    }
  }

  const against = new Map<string, number>();
  for (const count of counts) {
    const key = countKey(count.batchId.toLowerCase(), count.locationId.toLowerCase());
    const stay = stays.get(key);
    if (!stay || count.versionId === null || !stay.counts.has(count.versionId.toLowerCase())) continue;
    let full = stay.initial.weight;
    for (const move of moves) {
      if (move.batchId !== count.batchId.toLowerCase()) continue;
      if (move.toLocationId === count.locationId.toLowerCase() && move.toCountVersionId !== null && stay.counts.has(move.toCountVersionId) && move.versionId !== stay.initial.versionId) full += move.amount;
      if (move.fromLocationId === count.locationId.toLowerCase() && move.fromCountVersionId !== null && stay.counts.has(move.fromCountVersionId)) full -= move.amount;
    }
    against.set(countKey(count.batchId, count.locationId), full);
  }
  return against;
}

/**
 * What a count holds, unrounded and below zero where Shots have used more
 * than it had: the weight it starts from, less what Shots have used since,
 * plus what was moved to it, less what was moved away.
 */
export function heldAfter(start: number, used: number, moved: Pick<Moved, "in" | "away"> = NOT_MOVED): number {
  return start - used + moved.in - moved.away;
}

/** A Remaining Weight: what a count holds, never below zero: a weight entered too low reads zero, and finishes nothing. */
export function remainingAfter(start: number, used: number, moved: Pick<Moved, "in" | "away"> = NOT_MOVED): number {
  return Math.max(0, grams(heldAfter(start, used, moved)));
}

/** A weight to the tenth of a gram, as doses are measured, so a sum of them shows no floating-point remainder. */
export function grams(weight: number): number {
  return Math.round(weight * 10) / 10;
}

/** What a Shot counts as against a batch's weight: its batch, where and when it was pulled, and its dose, as `usedSince` reads them. */
export interface CountedShot {
  batchId: string | null;
  locationId: string | null;
  pulledAt: Date | null;
  dose: number;
}

/** What the Shot counts as now, or null if it is not stored. */
export async function countedShot(tx: Pick<Prisma.TransactionClient, "$queryRaw">, shotId: string): Promise<CountedShot | null> {
  const [shot] = await tx.$queryRaw<CountedShot[]>`
    SELECT library_batch_id::text AS "batchId", location_id::text AS "locationId", pulled_at AS "pulledAt",
      COALESCE(actual_dose, target_dose, 0)::double precision AS dose
    FROM shots WHERE id = ${shotId}`;
  return shot ?? null;
}

/**
 * Has each tablet written its Location's new weight of a batch once a Shot
 * was stored or changed (ADR-0037), given what it counted as before and what
 * it counts as now: a notification of `library_changes` for each Location
 * whose count of its batch the Shot counts against, or did, in the
 * transaction storing it. Nothing is kept of the weight: each tablet's
 * writer works it out as it looks (`remainingAt` in kinds.ts), so Shots
 * stored together, as a tablet catches up, may be written as one change.
 * None for a Shot that changes no weight: one unchanged in what it counts
 * as, with no batch or Location, at a Location its batch is untracked at, or
 * pulled before the count there started, as most of a new tablet's Shots
 * were.
 */
export async function announceWeights(tx: Prisma.TransactionClient, before: CountedShot | null, after: CountedShot | null): Promise<void> {
  const same =
    before !== null &&
    after !== null &&
    before.batchId === after.batchId &&
    before.locationId === after.locationId &&
    before.pulledAt?.getTime() === after.pulledAt?.getTime() &&
    before.dose === after.dose;
  if (same) return;
  const told = new Set<string>();
  for (const shot of [before, after]) {
    if (!shot || shot.batchId === null || shot.locationId === null || shot.pulledAt === null || told.has(shot.locationId)) continue;
    const counted = await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM batch_locations
      WHERE batch_id = ${shot.batchId}::uuid AND location_id = ${shot.locationId}::uuid
        AND remaining_weight IS NOT NULL AND remaining_weight_at < ${shot.pulledAt}::timestamptz`;
    if (counted.length === 0) continue;
    told.add(shot.locationId);
    await notify(tx, "library_changes", shot.locationId);
  }
}
