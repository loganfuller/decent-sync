import { PROFILE_TEXT_FIELDS, type ProfileStep, type ProfileTextField, profileOf } from "@decent-sync/protocol";
import type { Prisma } from "../generated/prisma/client.js";
import { notify } from "../notifications.js";
import type { PrismaService } from "../prisma.service.js";
import { type EditOutcome, editContent, heldIn, holdsWrittenContent, lockItems, recordJoined, recordLinked } from "./content-edits.js";
import { CURRENT_FIELD, type CurrentChange, type PlaceRef, lockEveryLocation, lockProfileOf, makeCurrent } from "./current-version.js";
import { type EditSource, recordLostEdit, tabletSource } from "./history.js";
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
import { leaveOut, offersAny, screenLeftOut } from "./left-out.js";
import { listedIds } from "./listed.js";
import { decideProfileAt, deletedAt, lockLocation, showAt, showProfileAt, transactionTime } from "./location-state.js";
import { changedFields } from "./merge.js";
import { placeProfiles } from "./profile-placing.js";
import {
  NO_STANDINGS,
  type ProfileIntakeStep,
  type ProfileStanding,
  type ReportedProfile,
  type Standings,
  type VersionStanding,
  planProfileIntake,
  profileContent,
  profileText,
  readReportedProfiles,
  visibilityInAnswer,
} from "./profile-intake.js";

// The Library's Profiles and the tablets that hold them (ADR-0003, ADR-0006,
// ADR-0008, ADR-0018, ADR-0019). A Profile keeps Decaid's id, a hash of what
// the machine executes, which is the same on every tablet: an identical
// Profile created on two tablets is one Profile, and one whose steps change
// is a new Profile under a new id. A tablet at a Location reports its
// profiles, hidden and deleted ones included, as a collection; new ones join
// the Library, shown at that Location only, but for those the Library leaves
// out as the tablet joins the Location (left-out.ts). Hiding, deleting or replacing
// one on the tablet hides it at that Location, and making it visible shows it
// there (location-state.ts). Decaid's bundled Profiles join the Library as
// any other, so whether each is shown is per Location too, but are never
// written to a tablet, which has them already. A Profile's title, author and
// notes are outside its id (ADR-0006): changing them on a tablet edits the
// Profile, merged per field (content-edits.ts, ADR-0020), and the change is
// written to every tablet that holds it. The server keeps, per tablet, the
// record as the tablet last had it, under the locks beans.ts takes.
//
// A Profile is the lasting thing above its versions (ADR-0038), and a report
// is read for what a barista did to it (#737, `readings` in
// profile-intake.ts): a Save is a new version, current everywhere, credited
// to the Machine; a Save As New, a Duplicate once edited and a save over a
// bundled Profile are each a separate Profile; an earlier version made
// visible while the current one is hidden or deleted is a return. A report
// that may hold one takes the locks a change of a current version holds
// (current-version.ts) in place of its own Location's alone:
// PROFILE_JOINING_LOCK, then every Location's in id order.

// Every report with profiles new to the tablet's map takes this advisory lock before it reads the Library's.
export const PROFILE_JOINING_LOCK = 4_000_008;

/**
 * Takes a tablet's report of its profiles into the Library, as `takeInBeans`
 * takes its beans, in the transaction storing the report. A report with
 * profiles new to the tablet's map holds one advisory lock while it reads and
 * adds to the Library's, so two tablets reporting the same new Profile at
 * once make one, at whichever Location first. A report that may change a
 * Profile's current version (`mayRead`) holds that lock too, with every
 * Location's, and is read by how its records' versions stand in their
 * Profiles (`readStandings`), but as the tablet joins its Location, when
 * nothing is read of what it did before. Returns where the report was
 * taken in (`standing`), or null if nowhere.
 */
export async function takeInProfiles(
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
  const read = readReportedProfiles(value, updatedAt);
  await lockTablet(tx, tablet.tabletId);
  /** Whether the report is part of the tablet joining the Location, so takes nothing of the tablet's into the Library (left-out.ts). */
  const joining = await takenIn(tx, tablet.tabletId, "profiles", entry);
  // A record of a Profile an Admin hard-deleted is deleted on the tablet rather than taken in again, while the Library lacks
  // it: once the Profile joins the Library again, as when a barista saves the same profile, the record is that Profile's.
  await tx.$executeRaw`
    DELETE FROM tablet_deletions AS due
    WHERE due.tablet_id = ${tablet.tabletId}::uuid AND due.kind = 'profile' AND EXISTS (SELECT 1 FROM profiles WHERE profiles.id = due.local_id)`;
  const screened = await setAsideDeleted(
    tx,
    tablet.tabletId,
    "profile",
    read.map((profile) => ({ localId: profile.id, globalId: null, profile })),
    listedIds(value),
    new Set(),
  );
  const screenedProfiles = screened.kept.map((record) => record.profile);
  const mapped = await tx.$queryRaw<
    {
      profileId: string;
      updatedAt: Date | null;
      visible: boolean;
      deleted: boolean;
      record: Record<string, unknown>;
      seenAt: Date | null;
      contentSeenAt: Date | null;
    }[]
  >`
    SELECT profile_id AS "profileId", record_updated_at AS "updatedAt", (record ->> 'visibility') = 'visible' AS visible,
      (record ->> 'visibility') = 'deleted' AS deleted, ${seenAtSql(locationId)} AS "seenAt", content_seen_at AS "contentSeenAt",
      jsonb_build_object('profile', jsonb_build_object('title', record -> 'profile' -> 'title', 'author', record -> 'profile' -> 'author',
        'notes', record -> 'profile' -> 'notes')) AS record
    FROM tablet_profiles WHERE tablet_id = ${tablet.tabletId}::uuid`;
  /** The latest edit of its title, author and notes that each record the map holds has seen. */
  const contentSeenAt = new Map(mapped.map((profile) => [profile.profileId, profile.contentSeenAt]));
  /** The tablet's last known record of each Profile, which its edit is worked out from. */
  const knownRecords = new Map(mapped.map((profile) => [profile.profileId, profile]));
  /** The Location's latest decision of each Profile that the tablet's record the map holds has seen there: one decided by then, the tablet had seen. */
  const seenAt = new Map(mapped.map((profile) => [profile.profileId, profile.seenAt]));
  const mappedIds = new Set(mapped.map((profile) => profile.profileId));
  const reportedNew = screenedProfiles.filter((profile) => !mappedIds.has(profile.id));
  /** Whether the report may hold a Save or a return, so is read under the locks a change of a current version holds. */
  const reading = !joining && mayRead(screenedProfiles, mapped, listedIds(value));
  if (reportedNew.length > 0 || reading) await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PROFILE_JOINING_LOCK}::bigint)`;
  if (screenedProfiles.length === 0 && mapped.length === 0) return takenInAt;
  // Whether the Location shows each Profile reported that it has decided, when and by whose edit that was decided, read under its
  // lock: its own alone, or every Location's, by name, where the report is read for a change of a current version.
  let places: PlaceRef[] | null = null;
  if (reading) {
    places = await lockEveryLocation(tx);
    // Every row the Library has is in its Profile before the report is read by them.
    await placeProfiles(tx);
  } else await lockLocation(tx, locationId);
  /** Whether the report joins a Location that shows no user's Profile yet, so brings the tablet's own. */
  const bringing = joining && !(await offersAny(tx, locationId, "profile"));
  const left = await screenLeftOut(tx, tablet.tabletId, "profile", reportedNew, leftOutRecord, listedIds(value), mappedIds, joining);
  const kept = new Set(left.kept);
  const reported = screenedProfiles.filter((profile) => mappedIds.has(profile.id) || kept.has(profile));
  const unmapped = reported.flatMap((profile) => (mappedIds.has(profile.id) ? [] : [profile.id]));
  // The Library Profiles the new records are.
  const library =
    unmapped.length === 0 ? [] : await tx.$queryRaw<{ id: string; bundled: boolean }[]>`SELECT id, bundled FROM profiles WHERE id = ANY(${unmapped}::text[])`;
  const bundled = new Set(library.flatMap((profile) => (profile.bundled ? [profile.id] : [])));
  const located = await tx.$queryRaw<{ profileId: string; shown: boolean; changedAt: Date; decidedAt: Date; byTablet: boolean }[]>`
    SELECT profile_id AS "profileId", shown, changed_at AS "changedAt", decided_at AS "decidedAt",
      COALESCE(decided_by_tablet_id = ${tablet.tabletId}::uuid, false) AS "byTablet"
    FROM profile_locations
    WHERE location_id = ${locationId}::uuid AND profile_id = ANY(${reported.map((profile) => profile.id)}::text[])`;
  /** The Location's decision of each Profile that this tablet's own edit made last, which it has seen whatever its map holds. */
  const ownDecision = new Map(located.flatMap((row) => (row.byTablet ? [[row.profileId, row.decidedAt] as const] : [])));
  const steps = planProfileIntake(
    reported,
    mapped,
    new Set(library.map((profile) => profile.id)),
    new Map(located.map(({ profileId, shown, changedAt, byTablet }) => [profileId, { shown, changedAt, byTablet }])),
    unmapped.length === 0 ? null : await joinedAt(tx, tablet),
    listedIds(value),
    reading ? await readStandings(tx, tablet.tabletId, [...reported.map((profile) => profile.id), ...mapped.map((profile) => profile.profileId), ...reported.flatMap(savedFromOf)]) : NO_STANDINGS,
  );
  if (steps.length === 0) {
    if (left.due) await notify(tx, "library_changes", locationId);
    return takenInAt;
  }
  /**
   * Whether a record the map did not hold is of a user's Profile the Library has: linked to it, it takes its title, author
   * and notes, each it held otherwise kept as a Lost Edit, but as the tablet joins the Location, whose state wins.
   */
  const linking = (step: ProfileIntakeStep): step is Extract<ProfileIntakeStep, { kind: "map" }> =>
    step.kind === "map" && !joining && !step.profile.bundled && !bundled.has(step.profileId);
  await lockItems(
    tx,
    "profile",
    steps.flatMap((step) => ((step.kind === "update" && !joining && Object.keys(step.content).length > 0) || linking(step) ? [step.profileId] : [])),
  );
  const source = tabletSource(tablet);

  /** Whether the Location's tablets, this one included, may have something to be written. */
  let writesDue = left.due;
  for (const step of steps) {
    // Carried out below, once every record is taken in.
    if (step.kind === "save" || step.kind === "return") continue;
    if (step.kind === "delete") {
      await tx.$executeRaw`DELETE FROM tablet_profiles WHERE tablet_id = ${tablet.tabletId}::uuid AND profile_id = ${step.profileId}`;
      // Deleted before the tablet joined, it is written again if the Location shows it. Deleted as part of a return, the Profile stays shown.
      if (!joining && !step.returned) {
        const at = deletedAt(await transactionTime(tx), step.updatedAt);
        await showProfileAt(tx, step.profileId, locationId, source, false, at, seenAt.get(step.profileId) ?? null, knownRecords.get(step.profileId)?.visible);
      }
      writesDue = true;
      continue;
    }
    if (step.kind === "decide") {
      const decided = await decideProfileAt(tx, step.profileId, locationId, source, step.shown, step.at);
      if (decided !== null) {
        writesDue = true;
        // The tablet's record decided it, so it has seen that.
        await tx.$executeRaw`
          UPDATE tablet_profiles SET
            seen_at = CASE WHEN seen_location_id = ${locationId}::uuid THEN GREATEST(seen_at, ${decided}::timestamptz) ELSE ${decided}::timestamptz END,
            seen_location_id = ${locationId}::uuid
          WHERE tablet_id = ${tablet.tabletId}::uuid AND profile_id = ${step.profileId}`;
      }
      continue;
    }
    const { profile } = step;
    // Decaid's bundled Profiles, which every tablet has, are never left out. A joining tablet brings only what it shows
    // itself: one it hid or deleted stays out, to be taken up if shown.
    if (step.kind === "add" && joining && (!bringing || !profile.visible) && !profile.bundled) {
      writesDue = (await leaveOut(tx, tablet.tabletId, "profile", leftOutRecord(profile))) || writesDue;
      continue;
    }
    if (step.kind === "add") {
      const added = await tx.$executeRaw`
        INSERT INTO profiles (id, content, bundled, created_location_id)
        VALUES (${profile.id}, ${JSON.stringify(profileContent(profile.record))}::jsonb, ${profile.bundled}, ${locationId}::uuid)
        ON CONFLICT (id) DO NOTHING`;
      if (added > 0) await recordJoined(tx, { kind: "profile", id: profile.id }, profileText(profile.record), profile.updatedAt, source);
    }
    // A user's Profile the Library has takes its title, author and notes: each the record held otherwise is kept as a Lost Edit (ADR-0018).
    if (linking(step)) await recordLinked(tx, { kind: "profile", id: profile.id }, profileText(profile.record), profile.updatedAt, source);
    /** When the record's own edit decided the Profile's state at the Location, which it has seen then; null if it did not. */
    let decided: Date | null = null;
    if (step.kind === "update" && joining) {
      // What it changed before it joined is written over.
      writesDue = true;
    } else if (step.kind === "update") {
      const known = knownRecords.get(profile.id);
      if (step.shown !== undefined) decided = await showProfileAt(tx, profile.id, locationId, source, step.shown, profile.updatedAt, seenAt.get(profile.id) ?? null, known?.visible);
      writesDue = decided !== null || writesDue;
      const edit = { values: step.content, at: profile.updatedAt, seenAt: contentSeenAt.get(profile.id) ?? null, ...(known ? { held: heldIn(profileText(known.record), step.content) } : {}) };
      writesDue = (await editContent(tx, { kind: "profile", id: profile.id }, edit, source)).writesDue || writesDue;
    } else {
      // The tablet holds it as the Location has it, or is written so; the Location's other tablets may lack it. A user's
      // Profile a joining tablet holds is not shown at a Location that shows others already, unless it brings its own.
      const deciding = !joining || bringing || profile.bundled || bundled.has(profile.id);
      // The record of a Save decides nothing itself: it is shown wherever the version it replaces is.
      const saved = step.kind === "add" && step.versionOf !== undefined;
      if (step.decide !== undefined && deciding && !saved) decided = await decideProfileAt(tx, profile.id, locationId, source, step.decide, profile.updatedAt);
      // The map did not hold it, so only its time tells whether the tablet saw the Location's state, unless its own edit decided that.
      if (step.kind === "map" && step.shown) {
        decided = (await showProfileAt(tx, profile.id, locationId, source, true, profile.updatedAt, ownDecision.get(profile.id) ?? null)) ?? decided;
      }
      writesDue = true;
    }
    // A report shows nothing of what the tablet saw of others' decisions, only of the one its own edit made.
    await saveRecord(tx, tablet.tabletId, profile.id, profile.record, profile.updatedAt, decided === null ? null : { at: decided, locationId }, null);
  }
  // What the report says a barista did to a Profile's versions (ADR-0038), under every Location's lock.
  if (places !== null) {
    const recordOf = new Map(reported.map((profile) => [profile.id, profile.record]));
    for (const step of steps) {
      if (step.kind === "save") {
        /** The title, author and notes the save changed, by the tablet's own record of the version it was saved from. */
        const before = knownRecords.get(step.from)?.record ?? recordOf.get(step.from);
        const record = recordOf.get(step.version);
        const changed = before && record ? Object.keys(changedFields(profileText(before), profileText(record))) : [];
        const kept = PROFILE_TEXT_FIELDS.filter((field: ProfileTextField) => changed.includes(field));
        writesDue = (await takeSave(tx, step, kept, locationId, places, source)) || writesDue;
      } else if (step.kind === "return") {
        writesDue = (await takeReturn(tx, step, locationId, places, source)) || writesDue;
      }
    }
  }
  // The rows it added are placed in Profiles (ADR-0038) as it stands now, under the lock they were added under: one saved
  // from a Library version that is no Save is a Profile of its own, whatever that version is.
  if (reportedNew.length > 0) await placeProfiles(tx, { separate: steps.flatMap((step) => (step.kind === "add" && step.separate ? [step.profile.id] : [])) });
  if (writesDue) await notify(tx, "library_changes", locationId);
  return takenInAt;
}

/** The record a reported profile says it was saved from, by Decaid's `parentId`, if any. */
function savedFromOf(profile: ReportedProfile): string[] {
  const { parentId } = profile.record;
  return typeof parentId === "string" && parentId !== profile.id ? [parentId] : [];
}

/**
 * Whether a report may hold a Save or a return (ADR-0038), judged before
 * any lock but the tablet's: a user's profile new to the tablet's map that
 * was saved from another, one the map holds whose visibility changed, or
 * one the map holds that the list no longer does. Any other report changes
 * no Profile's current version, and takes its own Location's lock alone.
 */
function mayRead(
  reported: readonly ReportedProfile[],
  mapped: readonly { profileId: string; visible: boolean; deleted: boolean }[],
  listed: ReadonlySet<string>,
): boolean {
  const known = new Map(mapped.map((profile) => [profile.profileId, profile]));
  return (
    mapped.some((profile) => !listed.has(profile.profileId)) ||
    reported.some((profile) => {
      if (profile.bundled) return false;
      const mine = known.get(profile.id);
      return mine ? mine.visible !== profile.visible || mine.deleted !== profile.deleted : savedFromOf(profile).length > 0;
    })
  );
}

/**
 * How the Library versions among `ids` stand in their Profiles (`Standings`
 * in profile-intake.ts), read under PROFILE_JOINING_LOCK and every
 * Location's lock, so no current version changes meanwhile. A row not yet
 * placed in a Profile, or in one whose current version is not its own, is
 * left out.
 */
async function readStandings(tx: Prisma.TransactionClient, tabletId: string, ids: readonly string[]): Promise<Standings> {
  const rows = await tx.$queryRaw<(VersionStanding & ProfileStanding & { id: string })[]>`
    SELECT p.id, l.id::text AS "profileId", l.current_version_id AS "currentVersionId", l.started_from_id::text AS "startedFromId",
      holding.bundled, holding.archived,
      (SELECT count(*)::int FROM profiles v WHERE v.library_profile_id = l.id) AS versions,
      (SELECT made.edited_at FROM item_versions made JOIN profiles v ON v.id = made.item_id
        WHERE made.kind = 'profile' AND v.library_profile_id = l.id AND made.location_id IS NULL AND jsonb_exists(made.fields, ${CURRENT_FIELD})
        ORDER BY made.seq DESC LIMIT 1) AS "currentSince",
      COALESCE((SELECT first.tablet_id = ${tabletId}::uuid FROM item_versions first
        WHERE first.kind = 'profile' AND first.item_id = p.id ORDER BY first.received_at, first.seq LIMIT 1), false) AS "joinedHere"
    FROM profiles p
    JOIN library_profiles l ON l.id = p.library_profile_id
    JOIN profiles holding ON holding.id = l.current_version_id AND holding.library_profile_id = l.id
    WHERE p.id = ANY(${[...new Set(ids)]}::text[])`;
  const versions = new Map<string, VersionStanding>();
  const profiles = new Map<string, ProfileStanding>();
  for (const { id, profileId, joinedHere, ...profile } of rows) {
    versions.set(id, { profileId, joinedHere });
    profiles.set(profileId, profile);
  }
  return { versions, profiles };
}

/**
 * Carries out a Save a tablet reported (ADR-0038): the version joins the
 * Profile it was saved over, with the next number, and becomes its current
 * version everywhere (`makeCurrent`), credited to the tablet's Machine at
 * the time the record was created, whatever Machine elsewhere can't run it.
 * The Profile is then shown at the tablet's Location, where the tablet
 * shows the version, as when the Location had hidden the Profile it was
 * saved over. The version takes the Profile's title, author and notes, but
 * for those the save itself changed (`kept`), which are the Profile's from
 * then on, as the version holds them.
 *
 * Where the record was first taken as a separate Profile (`fold`), that
 * Profile is folded into this one as attaching it by hand does
 * (`PublishingService.attach`): its version joins this Profile's, a Profile
 * started from it is started from this one, the Recipes of both follow, and
 * its row is gone.
 *
 * A save that was never current, made before the current version became
 * current, joins the Profile's history as a Lost Edit of its current
 * version (ADR-0033), lost to the edit that made the current one so, and is
 * shown nowhere, so the tablet is written the current one in its place.
 *
 * Under PROFILE_JOINING_LOCK and every Location's lock, which the caller
 * holds. Says whether anything changed; nothing does where the Profile is
 * no longer as the report was read.
 */
async function takeSave(
  tx: Prisma.TransactionClient,
  step: Extract<ProfileIntakeStep, { kind: "save" }>,
  kept: readonly ProfileTextField[],
  locationId: string,
  places: readonly PlaceRef[],
  source: EditSource,
): Promise<boolean> {
  const held = await lockProfileOf(tx, step.from);
  if (!held || held.id !== step.profileId) return false;
  const change: Omit<CurrentChange, "replaced"> = { as: "version", madeFrom: step.from };
  if (step.fold !== undefined) {
    const folded = await lockProfileOf(tx, step.version);
    if (!folded || folded.id !== step.fold) return false;
    const joining = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM profiles WHERE library_profile_id = ${folded.id}::uuid ORDER BY version_number NULLS LAST, id FOR UPDATE`;
    let number = held.lastVersionNumber;
    for (const row of joining) await tx.$executeRaw`UPDATE profiles SET library_profile_id = ${held.id}::uuid, version_number = ${++number} WHERE id = ${row.id}`;
    await tx.$executeRaw`UPDATE library_profiles SET last_version_number = ${number} WHERE id = ${held.id}::uuid`;
    await tx.$executeRaw`UPDATE library_profiles SET started_from_id = ${held.id}::uuid WHERE started_from_id = ${folded.id}::uuid AND id <> ${held.id}::uuid`;
    await makeCurrent(tx, held, step.version, { ...change, joined: joining.map((row) => row.id) }, places, source, step.at, { both: true, refusing: false, keeping: kept });
    await tx.$executeRaw`DELETE FROM library_profiles WHERE id = ${folded.id}::uuid`;
  } else {
    const number = held.lastVersionNumber + 1;
    const joined = await tx.$executeRaw`
      UPDATE profiles SET library_profile_id = ${held.id}::uuid, version_number = ${number} WHERE id = ${step.version} AND library_profile_id IS NULL`;
    if (joined === 0) return false;
    await tx.$executeRaw`UPDATE library_profiles SET last_version_number = ${number} WHERE id = ${held.id}::uuid`;
    if (!step.current) {
      const [made] = await tx.$queryRaw<{ id: string }[]>`
        SELECT made.id::text AS id FROM item_versions made JOIN profiles v ON v.id = made.item_id
        WHERE made.kind = 'profile' AND v.library_profile_id = ${held.id}::uuid AND made.location_id IS NULL AND jsonb_exists(made.fields, ${CURRENT_FIELD})
        ORDER BY made.seq DESC LIMIT 1`;
      const lost: CurrentChange = { ...change, replaced: held.currentVersionId };
      await recordLostEdit(tx, { kind: "profile", id: step.version }, null, CURRENT_FIELD, lost, source, step.at, made?.id ?? null);
      return true;
    }
    await makeCurrent(tx, { ...held, lastVersionNumber: number }, step.version, change, places, source, step.at, { refusing: false, keeping: kept });
    await showHere(tx, step.version, locationId, source, step.at);
  }
  return true;
}

/**
 * Carries out a return a tablet reported (ADR-0038): the earlier version it
 * made visible becomes its Profile's current version everywhere
 * (`makeCurrent`), credited to the tablet's Machine at the time of that
 * edit, and the Profile is shown at the tablet's Location, where the tablet
 * shows it. Under the locks `takeSave` is. Says whether anything changed.
 */
async function takeReturn(
  tx: Prisma.TransactionClient,
  step: Extract<ProfileIntakeStep, { kind: "return" }>,
  locationId: string,
  places: readonly PlaceRef[],
  source: EditSource,
): Promise<boolean> {
  const held = await lockProfileOf(tx, step.version);
  if (!held || held.id !== step.profileId || held.currentVersionId === step.version) return false;
  await makeCurrent(tx, held, step.version, { as: "return" }, places, source, step.at, { refusing: false });
  await showHere(tx, step.version, locationId, source, step.at);
  return true;
}

/**
 * Shows a version just made current at the tablet's Location, unless it is
 * shown there already: the tablet shows it, and so its Location shows the
 * Profile, whatever had hidden it there. Under the Location's lock, as an
 * edit that has seen everything, as `makeCurrent` shows a version.
 */
async function showHere(tx: Prisma.TransactionClient, versionId: string, locationId: string, source: EditSource, at: Date): Promise<void> {
  const [shown] = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM profile_locations WHERE profile_id = ${versionId} AND location_id = ${locationId}::uuid AND shown`;
  if (shown) return;
  const [{ seenAt }] = await tx.$queryRaw<[{ seenAt: Date }]>`SELECT clock_timestamp() AS "seenAt"`;
  await showAt(tx, "profile", versionId, locationId, source, true, at, seenAt);
}

/** A reported profile as what the Library leaves out is judged: set aside when hidden or deleted on the tablet. */
function leftOutRecord(profile: ReportedProfile): { localId: string; setAside: boolean } {
  return { localId: profile.id, setAside: !profile.visible };
}

/**
 * Records a Profile's record as Decaid returned the plugin's write of it, as
 * `recordBeanWritten` does a Bean's: the tablet's record of that Profile from
 * now on, whatever the time of the record known. Its visibility, and its
 * title, author or notes, where the write did not set them (`written`) and
 * they differ from the record known, were changed on the tablet since its
 * last report, and are taken in as a report's edits would be: showing or
 * hiding it at the tablet's Location, judged by what the record had seen of
 * the Location's decisions, under the Location's lock (`visibilityInAnswer`),
 * and its content merged per field (ADR-0020). The record has seen the latest edit of them the write carried
 * (`contentSeen`), if it holds them (`holdsWrittenContent`). Recorded only
 * while the answering connection holds its Machine,
 * under the Machine's and the tablet's locks, in the order a report takes
 * them. The record has seen the Location's decision of the Profile that the
 * write carried (`seen`), if its Machine is still at that Location; null
 * says nothing new, as for an answer to a write no longer awaited. Nothing
 * is recorded
 * when the record is another Profile's, as one a Decaid hashing profiles
 * otherwise would make, nor when the Library no longer has the Profile: an
 * Admin hard-deleted it since, so the record is due to be deleted there too
 * (hard-deletes.ts), which it answers with `deleted`.
 */
export async function recordProfileWritten(
  prisma: PrismaService,
  tablet: AnsweringTablet,
  profileId: string,
  written: ReadonlySet<string>,
  record: Record<string, unknown>,
  updatedAt: string | null,
  seen: SeenDecision | null,
  contentSeen: Date | null,
): Promise<AnswerRecorded> {
  if (record.id !== profileId) return "notTheItem";
  return prisma.$transaction(async (tx): Promise<AnswerRecorded> => {
    if (!(await lockHeldMachine(tx, tablet))) return "released";
    await lockTablet(tx, tablet.tabletId);
    const library = await tx.profile.findUnique({ where: { id: profileId }, select: { bundled: true } });
    if (!library) {
      // Hard-deleted since it was written: the record it made is due to be deleted too, as one the tablet held would be.
      await tx.$executeRaw`
        INSERT INTO tablet_deletions (tablet_id, kind, local_id, item_id, profile_steps)
        VALUES (${tablet.tabletId}::uuid, 'profile', ${profileId}, ${profileId}, ${JSON.stringify(stepsOf(record))}::jsonb)
        ON CONFLICT DO NOTHING`;
      return "deleted";
    }
    const here = await sharingLocation(tx, tablet.machineId);
    const at = updatedAt === null ? null : new Date(updatedAt);
    const [known] = await tx.$queryRaw<{ record: Record<string, unknown>; contentSeenAt: Date | null; seenAt: Date | null }[]>`
      SELECT record, content_seen_at AS "contentSeenAt", ${seenAtSql(here)} AS "seenAt"
      FROM tablet_profiles WHERE tablet_id = ${tablet.tabletId}::uuid AND profile_id = ${profileId}`;
    const source = tabletSource(tablet);
    const knownVisibility = known ? { visible: known.record.visibility === "visible", deleted: known.record.visibility === "deleted" } : null;
    const shown = visibilityInAnswer(knownVisibility, record, written);
    /** The decision of whether the Location shows it that the tablet's own change made, which its record has seen. */
    let decided: SeenDecision | null = null;
    if (here !== null && shown !== undefined) {
      await lockLocation(tx, here);
      // Shown or hidden on the tablet before Decaid answered: judged by what the record had seen before.
      const decidedAt = await showProfileAt(tx, profileId, here, source, shown, at ?? (await transactionTime(tx)), known?.seenAt ?? null, knownVisibility?.visible);
      // Lost or not, the Location's state is to be written to the tablet.
      await notify(tx, "library_changes", here);
      if (decidedAt !== null) decided = { at: decidedAt, locationId: here };
    }
    let edited: EditOutcome | null = null;
    if (known && !library.bundled) {
      // Edited on the tablet before Decaid answered: judged by what the record had seen before.
      const values = Object.fromEntries(Object.entries(changedFields(profileText(known.record), profileText(record))).filter(([field]) => !written.has(field)));
      const edit = { values, at: at ?? (await transactionTime(tx)), seenAt: known.contentSeenAt, held: heldIn(profileText(known.record), values) };
      edited = await editContent(tx, { kind: "profile", id: profileId }, edit, source);
      if (edited.writesDue && here !== null) await notify(tx, "library_changes", here);
    }
    // A bundled Profile's title, author and notes are never edited.
    const holds = contentSeen !== null && (library.bundled || (await holdsWrittenContent(tx, { kind: "profile", id: profileId }, profileText(record), edited, contentSeen)));
    await saveRecord(tx, tablet.tabletId, profileId, record, at, decided ?? (seen?.locationId === here ? seen : null), holds ? contentSeen : null);
    return "recorded";
  }, INTAKE_TRANSACTION);
}

/** A profile record's steps, or null where Decaid would not read its profile. */
function stepsOf(record: Record<string, unknown>): ProfileStep[] | null {
  return profileOf(record.profile)?.steps ?? null;
}

/**
 * When the tablet joined its Machine's Location: the latest of when the
 * Machine arrived there, by its Location History, when its sharing was last
 * turned back on, and when the tablet first connected as that Machine. What
 * the tablet changed after that it changed there; what it holds from before,
 * it held as it joined.
 */
async function joinedAt(tx: Prisma.TransactionClient, tablet: ReportingTablet): Promise<Date | null> {
  const [row] = await tx.$queryRaw<{ joinedAt: Date | null }[]>`
    SELECT GREATEST(
      (SELECT first_seen_at FROM machine_tablets WHERE tablet_id = ${tablet.tabletId}::uuid AND machine_id = ${tablet.machineId}::uuid),
      (SELECT effective_from FROM location_assignments WHERE machine_id = ${tablet.machineId}::uuid ORDER BY effective_from DESC LIMIT 1),
      (SELECT sharing_since FROM machines WHERE id = ${tablet.machineId}::uuid)
    ) AS "joinedAt"`;
  return row?.joinedAt ?? null;
}

/**
 * Saves the tablet's record of a Profile as the one it holds, as `saveRecord`
 * in beans.ts does a Bean's, with a decision of the Profile at its Location
 * it has now seen (`seen`): one the server's write carried, or one its own
 * edit made. It keeps the latest it has seen at one Location (`keepSeenSql`);
 * null keeps the one known. So does it keep the latest edit of the Profile's
 * title, author and notes it has seen (`contentSeen`).
 */
async function saveRecord(
  tx: Prisma.TransactionClient,
  tabletId: string,
  profileId: string,
  record: Record<string, unknown>,
  updatedAt: Date | null,
  seen: SeenDecision | null,
  contentSeen: Date | null,
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO tablet_profiles (tablet_id, profile_id, record, record_updated_at, seen_at, seen_location_id, content_seen_at)
    VALUES (${tabletId}::uuid, ${profileId}, ${JSON.stringify(record)}::jsonb, ${updatedAt}::timestamptz, ${seen?.at ?? null}::timestamptz,
      ${seen?.locationId ?? null}::uuid, ${contentSeen}::timestamptz)
    ON CONFLICT (tablet_id, profile_id) DO UPDATE SET
      record = EXCLUDED.record, record_updated_at = EXCLUDED.record_updated_at, ${keepSeenSql("tablet_profiles")}, ${keepContentSeenSql("tablet_profiles")}`;
}
