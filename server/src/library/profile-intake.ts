import { isRecordId, profileTextOf } from "@decent-sync/protocol";
import { isObject } from "./listed.js";
import { changedFields } from "./merge.js";

// How a tablet's report of its profiles is taken into the Library (ADR-0006,
// ADR-0018), and what each change means at the tablet's Location (ADR-0008,
// ADR-0019): the mapping from tablet records to per-Location state. A
// Profile keeps Decaid's id, a hash of what the machine executes, so a
// record's id is its Profile's on every tablet. Decided from the report, the
// tablet's map, the Library Profiles the report may name, whether the
// Location shows them and when the tablet joined it. Pure, so module tests
// can drive it; profiles.ts reads what it needs and carries the plan out.
//
// A report also says what a barista did to a Profile's versions (ADR-0038,
// Reading a tablet), which the plan reads from the records and how each
// stands in its Profile (`Standings`): a Save is a new version, current
// everywhere; a Save As New, a Duplicate once edited and a save over a
// bundled Profile are each a separate Profile; an earlier version made
// visible while the current one is hidden or deleted is a return to it; and
// the current version hidden or deleted alone hides the Profile at the
// tablet's Location. A tablet says nothing of why, so each is read from the
// records' own times and visibility, and whatever is unclear is a separate
// Profile, which a person can attach by hand.

/**
 * How long after Streamline creates the record of a Save it may hide the
 * record it was saved from, for the two to be one Save: "a few seconds"
 * (ADR-0038). Streamline makes the two calls one after the other, and
 * Decaid v0.9.3 timed the two records 20 and 21 ms apart with Streamline
 * v0.2.31 and 19 and 33 ms with v0.2.34 (`save` and `saveAgain` in
 * server/test/fixtures/decaid/streamline-profiles-*), on a laptop: the
 * window leaves a slow tablet over a hundred times that. Nothing in Streamline
 * hides a Profile within seconds of a Save As New of it, which takes leaving
 * the editor and a long press in the list, so the window errs toward none.
 */
export const PROFILE_SAVE_WINDOW_MS = 5_000;

/** A profile as a tablet reported it, one Decent Sync can take in. */
export interface ReportedProfile {
  /** Decaid's id for it: its Profile's, the same on every tablet. */
  id: string;
  /** Whether it is visible on the tablet, neither hidden nor deleted: shown at the tablet's Location (ADR-0008). */
  visible: boolean;
  /** Whether Decaid's delete marked it deleted, as it does a user's Profile. */
  deleted: boolean;
  /** Whether it is one of Decaid's bundled Profiles (`isDefault`). */
  bundled: boolean;
  /** Its `updatedAt`, placed in UTC by the plugin: the time of its edits. */
  updatedAt: Date;
  /** The record, as Decaid sent it. */
  record: Record<string, unknown>;
}

/** A Library Profile the tablet's map holds a record of: the record as the tablet last had it. */
export interface MappedProfile {
  profileId: string;
  /** When the record known was updated, by the tablet's clock; null if its time could not be read. */
  updatedAt: Date | null;
  /** Whether the record known is visible. */
  visible: boolean;
  /** Whether the record known is marked deleted. */
  deleted: boolean;
  /** The record known, as the tablet reported it or Decaid returned the plugin's write of it. */
  record: Record<string, unknown>;
}

/** Whether the Location shows a Profile it has decided, and the time of the edit that decided it last. */
export interface LocationProfile {
  shown: boolean;
  changedAt: Date;
  /** Whether the reporting tablet's own edit decided it last: what the tablet reports of it now, it changed after that. */
  byTablet: boolean;
}

/** How a Library version a report names stands in its Profile (ADR-0038), read under the locks a change of a current version holds. */
export interface VersionStanding {
  /** The Profile it belongs to, by the server's id. */
  profileId: string;
  /** Whether its first history entry came from the reporting tablet: it joined the Library from there. */
  joinedHere: boolean;
}

/** A Profile a report's records are versions of. */
export interface ProfileStanding {
  /** Decaid's id of its current version. */
  currentVersionId: string;
  /** When that version became current, by the edit that made it so; null where it was never made so, as a Profile's first version. */
  currentSince: Date | null;
  /** Whether it is one of Decaid's bundled Profiles, which has no versions. */
  bundled: boolean;
  /** Whether it is Archived. */
  archived: boolean;
  /** How many versions it has. */
  versions: number;
  /** The Profile it was started from, if any. */
  startedFromId: string | null;
}

/**
 * How the versions a report names stand: each Library version among its
 * records, the records its map holds and the records those were saved from,
 * and each of their Profiles. A row not yet placed in a Profile is in
 * neither, and nothing is read of it.
 */
export interface Standings {
  versions: ReadonlyMap<string, VersionStanding>;
  profiles: ReadonlyMap<string, ProfileStanding>;
}

/** No standings: nothing is read of a Profile's versions, as while a tablet joins its Location. */
export const NO_STANDINGS: Standings = { versions: new Map(), profiles: new Map() };

/**
 * One thing a report changes. A `shown` is an edit the tablet made to whether
 * the Profile is shown at its Location, timed by its record: it wins over the
 * Location's state unless that was decided later, by an edit the tablet had
 * not seen (ADR-0020). A `decide` is whether it is shown there where the
 * Location has decided nothing of it yet, as checked again when it is
 * carried out.
 */
export type ProfileIntakeStep =
  /**
   * The tablet's record of a Profile the map holds is newer than the one
   * known, which it replaces. With `shown`, the tablet made it visible since
   * (true), so it is shown at its Location, or hid or deleted it (false), so it
   * is hidden there, deleting one it had hidden included. `content` holds
   * its title, author and notes where the tablet changed them since, each
   * with its value: its edit (ADR-0020). Decaid refuses to change a bundled
   * Profile's, so a bundled Profile has none.
   */
  | { kind: "update"; profileId: string; profile: ReportedProfile; shown?: boolean; content: Record<string, unknown> }
  /**
   * The tablet holds a Library Profile the map did not know it held. Where
   * the Location has decided nothing of it yet, the record's visibility
   * decides it (`decide`). Otherwise the Location's state stands, and is
   * written to the tablet, unless the tablet made the record visible after
   * both that state was decided and the tablet joined the Location, as a
   * barista re-creating a Profile hidden there does (`shown`). Shown there
   * already, that is the field's latest edit still.
   */
  | { kind: "map"; profileId: string; profile: ReportedProfile; decide?: boolean; shown?: true }
  /**
   * A Profile new to the Library, which joins it, created at the tablet's
   * Location, shown there if visible on the tablet. `separate` says it was
   * saved from a Library version and is a Profile of its own whatever that
   * one is (a Save As New, a Duplicate once edited). `versionOf` says it is
   * instead the record of a Save, which joins that Profile as a version and
   * decides nothing at the Location itself (`save`, below).
   */
  | { kind: "add"; profile: ReportedProfile; decide: boolean; separate?: true; versionOf?: string }
  /**
   * One of Decaid's bundled Profiles the map holds, which the tablet's
   * Location has decided nothing of, as when its Machine moved there: the
   * record decides it, as it would have on the tablet's first report there.
   */
  | { kind: "decide"; profileId: string; shown: boolean; at: Date }
  /**
   * A record the map holds is gone from the tablet's list, as when Decaid
   * replaced it with one of new steps under another id, or purged it: the
   * tablet holds it no more, and it is hidden at its Location (ADR-0019),
   * whether the record known was visible or not.
   */
  | { kind: "delete"; profileId: string; updatedAt: Date | null; shown: false; returned?: true }
  /**
   * A Save (ADR-0038): `version` was saved from `from`, a version of the
   * Profile `profileId`, which the tablet hid within the window, at `at`,
   * the time the record was created. `current` says it becomes the
   * Profile's current version everywhere, credited to the tablet's Machine;
   * false, it was saved before the current version became current, by a
   * tablet that had not seen that one, so joins the history as a version
   * that was never current, and the tablet is written the current one.
   * `fold` names the separate Profile the version was first taken as, when
   * the hide came in a later report: that Profile is folded into this one,
   * as attaching it by hand does.
   */
  | { kind: "save"; profileId: string; version: string; from: string; at: Date; current: boolean; fold?: string }
  /**
   * A return (ADR-0038): the tablet made `version`, an earlier version of
   * the Profile `profileId`, visible while it holds the current one hidden
   * or deleted, at `at`. It becomes current everywhere, and the Profile is
   * shown at the tablet's Location.
   */
  | { kind: "return"; profileId: string; version: string; at: Date };

/**
 * A Profile's title, author and notes, from its record or its content: the
 * fields of its `profile` that are its content's edits, outside its id
 * (ADR-0006), each read as Decaid reads it (`profileTextOf`), empty where it
 * has none, as Decaid holds none.
 */
export function profileText(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return { ...profileTextOf(record.profile) };
}

/**
 * The profiles of a reported `profiles` list that Decent Sync can take in,
 * each with its time in UTC as the plugin placed it beside the list. A record
 * without what every supported Decaid sends (its id, its profile, its
 * visibility and an `updatedAt` the plugin could place) is left out.
 */
export function readReportedProfiles(value: unknown, updatedAt: readonly (string | null)[] | undefined): ReportedProfile[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((record: unknown, index) => {
    const time = updatedAt?.[index];
    if (!isObject(record) || !isRecordId(record.id) || !isObject(record.profile) || typeof record.visibility !== "string" || !time) return [];
    const { visibility } = record;
    return [{ id: record.id, visible: visibility === "visible", deleted: visibility === "deleted", bundled: record.isDefault === true, updatedAt: new Date(time), record }];
  });
}

/**
 * A Profile's content, from a tablet's record of it: Decaid's fields, those
 * this server does not know included, but its id, times and visibility, which
 * belong to that tablet's record or to each Location (ADR-0008).
 */
export function profileContent(record: Record<string, unknown>): Record<string, unknown> {
  const { id, createdAt, updatedAt, visibility, ...content } = record;
  return content;
}

/**
 * What a report changes. A record the tablet's map holds replaces the one
 * known when it is newer, or as old but of another visibility, changed within
 * the millisecond the plugin reads times to. One made visible since is shown
 * at the tablet's Location; one hidden or deleted since is hidden there
 * (ADR-0019), one the tablet had hidden and deleted since too, or had
 * deleted and hidden since, as another tablet may have shown it there
 * meanwhile. Only a Profile the tablet held
 * can be hidden this way. Each is an edit timed by its record, which loses to
 * a later one the tablet had not seen (ADR-0020), and so is a change of its
 * title, author or notes, which are outside its id, so the Profile is the
 * same (ADR-0006).
 *
 * Every other record is one the map does not hold yet: one the tablet
 * created, or held before it joined its Location, or was written by a write
 * whose answer was lost. A Profile is never matched otherwise, since its id
 * is the same on every tablet (ADR-0018). One the Library holds (`library`)
 * is that Profile, and one it does not joins it, created at the tablet's
 * Location. Where the Location has decided nothing of the Profile yet
 * (`located`), the record's visibility decides it, so an identical Profile
 * created at two Locations is shown at both. Otherwise the Location's state
 * wins (ADR-0008), and the tablet is written it, so a new tablet's bundled
 * Profiles do not show those its Location hid; but a record of a user's
 * Profile made visible after both that state was decided and the tablet
 * joined the Location (`joinedAt`, null if it is not known) is an edit made
 * there, and shows it, as when a barista re-creates a Profile, under its old
 * steps, that the Location hid when they changed it; shown there already, it
 * is the field's latest edit still (ADR-0020).
 *
 * Where the Location has decided nothing of a bundled Profile the map holds,
 * as after the tablet's Machine moved there, its record decides it as on a
 * first report there, so a moved tablet keeps Decaid's bundled Profiles as it
 * had them at a Location that has none of its own. A user's Profile the map
 * holds stays as the Location has it: hidden there until someone shows it
 * there, as it belonged to the Location the tablet held it at (ADR-0008).
 *
 * Last, each record the map holds whose id the list no longer holds
 * (`listed`, every id the reported list holds, read or not) is gone from the
 * tablet, and hidden at its Location, as deleting it there does. A new or
 * reset tablet's map holds nothing, so it hides nothing (ADR-0019).
 *
 * With `standings`, the report is then read as ADR-0038 has it (`readings`):
 * a `shown` or `decide` above is the Profile's only where its record is the
 * Profile's current version and nothing below reads it otherwise.
 */
export function planProfileIntake(
  reported: readonly ReportedProfile[],
  mapped: readonly MappedProfile[],
  library: ReadonlySet<string>,
  located: ReadonlyMap<string, LocationProfile>,
  joinedAt: Date | null,
  listed: ReadonlySet<string> = new Set(reported.map((profile) => profile.id)),
  standings: Standings = NO_STANDINGS,
): ProfileIntakeStep[] {
  const byId = new Map(mapped.map((profile) => [profile.profileId, profile]));
  const seen = new Set<string>();
  const steps: ProfileIntakeStep[] = [];
  for (const profile of reported) {
    if (seen.has(profile.id)) continue;
    seen.add(profile.id);
    const mine = byId.get(profile.id);
    const decided = located.get(profile.id);
    if (mine) {
      const content = profile.bundled ? {} : changedFields(profileText(mine.record), profileText(profile.record));
      const newer = mine.updatedAt === null || profile.updatedAt.getTime() > mine.updatedAt.getTime();
      // Times are read to the millisecond, so one as old that was changed since was changed within it.
      const sameTime =
        mine.updatedAt !== null &&
        profile.updatedAt.getTime() === mine.updatedAt.getTime() &&
        (profile.visible !== mine.visible || profile.deleted !== mine.deleted || Object.keys(content).length > 0);
      if (newer || sameTime) {
        // Deleted since it was hidden, or hidden again since it was deleted, is hidden still, as an edit: another tablet may have shown it meanwhile.
        const shown = profile.visible !== mine.visible ? profile.visible : profile.deleted !== mine.deleted ? false : undefined;
        steps.push({ kind: "update", profileId: profile.id, profile, ...(shown === undefined ? {} : { shown }), content });
      }
      if (!decided && profile.bundled) steps.push({ kind: "decide", profileId: profile.id, shown: profile.visible, at: profile.updatedAt });
      continue;
    }
    if (!library.has(profile.id)) steps.push({ kind: "add", profile, decide: profile.visible });
    else if (!decided) steps.push({ kind: "map", profileId: profile.id, profile, decide: profile.visible });
    else if (profile.visible && !profile.bundled && madeThere(profile, decided, joinedAt)) steps.push({ kind: "map", profileId: profile.id, profile, shown: true });
    else steps.push({ kind: "map", profileId: profile.id, profile });
  }
  for (const profile of mapped) {
    if (!listed.has(profile.profileId)) {
      steps.push({ kind: "delete", profileId: profile.profileId, updatedAt: profile.updatedAt, shown: false });
    }
  }
  return readings(steps, reported, mapped, listed, joinedAt, standings);
}

/** A time Decaid wrote without an offset, as it writes a record's `createdAt` and `updatedAt`, in ms, read as if UTC: only for the time between two of one tablet's. */
function localMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(value) ? value : `${value}Z`);
  return Number.isNaN(ms) ? null : ms;
}

/** When the record was created, in UTC: as long before its `updatedAt`, which the plugin placed in UTC, as its own two times say. */
function createdAt(profile: ReportedProfile): Date | null {
  const [created, updated] = [localMs(profile.record.createdAt), localMs(profile.record.updatedAt)];
  return created === null || updated === null ? null : new Date(profile.updatedAt.getTime() - (updated - created));
}

/** The Library version a record says it was saved from, by Decaid's `parentId`. */
function savedFrom(record: Readonly<Record<string, unknown>>): string | null {
  return isRecordId(record.parentId) && record.parentId !== record.id ? record.parentId : null;
}

/**
 * Reads the plan's steps as ADR-0038 reads a tablet (Reading a tablet), by
 * how each record's version stands in its Profile:
 *
 * - **A Save.** A visible record new to the Library, saved from a version of
 *   a Profile that the tablet holds hidden, hidden within
 *   PROFILE_SAVE_WINDOW_MS of the new record's creation by the two records'
 *   own times, is a new version of that Profile (`save`), and the hide is
 *   no edit of whether the Profile is shown. Saved from the current
 *   version, or after it became current, it is current everywhere; saved
 *   from an earlier one before the current one became current, it was never
 *   current. A report after two Saves or more holds each record but the last
 *   hidden, by the Save over it: each is a version of the Profile in turn,
 *   current or never current by its own time. Where the hide arrives in a
 *   later report, the record was taken
 *   as a separate Profile first: a Profile of that one version, which
 *   joined the Library from this tablet and was started from the Profile it
 *   was saved from, is folded into it (`fold`).
 * - **A separate Profile.** Any other record new to the Library that was
 *   saved from a Library version is a Profile of its own (`separate`): a
 *   Save As New, a Duplicate once edited, a save over a bundled Profile.
 * - **A return.** An earlier version the tablet holds visible, while it
 *   holds the Profile's current version hidden, deleted or no more, where
 *   the report changed either, is a return to it (`return`): the latest
 *   changed of them, if several. A record the map did not hold counts only
 *   if changed since the tablet joined its Location.
 * - **An earlier version otherwise made visible** is not shown: it is no
 *   edit, and the tablet is written the Location's state, which hides it.
 * - **The current version hidden or deleted alone** hides the Profile at
 *   the tablet's Location, as the step has it already.
 *
 * Nothing is read of a bundled or Archived Profile, nor of a row not placed
 * in a Profile.
 */
function readings(
  steps: ProfileIntakeStep[],
  reported: readonly ReportedProfile[],
  mapped: readonly MappedProfile[],
  listed: ReadonlySet<string>,
  joinedAt: Date | null,
  standings: Standings,
): ProfileIntakeStep[] {
  if (standings.versions.size === 0) return steps;
  const byId = new Map<string, ReportedProfile>();
  for (const profile of reported) if (!byId.has(profile.id)) byId.set(profile.id, profile);
  const held = new Set(mapped.map((profile) => profile.profileId));
  /** The Profile a version belongs to, where versions are read of it. */
  const profileOf = (id: string): (ProfileStanding & { id: string }) | null => {
    const version = standings.versions.get(id);
    const profile = version && standings.profiles.get(version.profileId);
    return !version || !profile || profile.bundled || profile.archived ? null : { ...profile, id: version.profileId };
  };
  /** The step of each record, by its id. */
  const stepOf = new Map<string, ProfileIntakeStep>();
  for (const step of steps) stepOf.set(step.kind === "add" ? step.profile.id : (step as { profileId: string }).profileId, step);
  /** Hides that are part of a Save or a return, so no edit of whether the Profile is shown. */
  const taken = new Set<string>();
  const read: ProfileIntakeStep[] = [];
  /**
   * Whether the tablet hid `from`, which `profile` was saved from, within
   * PROFILE_SAVE_WINDOW_MS of `profile`'s creation, by the two records' own
   * times. The hide must be one this report brings, as a change of a record
   * the map holds, or a record new to the Library, as the first of two Saves
   * is: one the map holds already may be the server's own write, as when
   * another version replaced `from`.
   */
  const hidOnSave = (profile: ReportedProfile, from: string): boolean => {
    const parent = byId.get(from);
    const hide = stepOf.get(from);
    const reportedHide = (hide?.kind === "update" && hide.shown === false) || hide?.kind === "add";
    const created = localMs(profile.record.createdAt);
    const hidden = parent && reportedHide && !parent.visible && !parent.deleted ? localMs(parent.record.updatedAt) : null;
    return created !== null && hidden !== null && createdAt(profile) !== null && Math.abs(hidden - created) <= PROFILE_SAVE_WINDOW_MS;
  };
  /** The records new to the Library saved from another new to it, by the one each was saved from. */
  const savedOver = new Map<string, ReportedProfile[]>();
  for (const profile of byId.values()) {
    const from = profile.bundled ? null : savedFrom(profile.record);
    if (from !== null && stepOf.get(profile.id)?.kind === "add" && stepOf.get(from)?.kind === "add") savedOver.set(from, [...(savedOver.get(from) ?? []), profile]);
  }
  /**
   * The Saves a record new to the Library begins, in the order they were
   * made: itself, where visible, or else itself and the Saves begun by one
   * saved over it, as a report after two Saves holds them; null where none
   * ends in a visible record.
   */
  const savesFrom = (profile: ReportedProfile, depth = 0): ReportedProfile[] | null => {
    if (profile.visible) return [profile];
    if (depth >= byId.size) return null;
    for (const next of savedOver.get(profile.id) ?? []) {
      const rest = hidOnSave(next, profile.id) ? savesFrom(next, depth + 1) : null;
      if (rest) return [profile, ...rest];
    }
    return null;
  };

  // A Save, or several one over another, and every other record saved from a Library version.
  for (const profile of byId.values()) {
    const step = stepOf.get(profile.id);
    const from = profile.bundled ? null : savedFrom(profile.record);
    if (from === null || !standings.versions.has(from)) continue;
    const adding = step?.kind === "add";
    const own = standings.versions.get(profile.id);
    if (!adding && !own) continue;
    const target = profileOf(from);
    const at = createdAt(profile);
    const saves = target !== null && hidOnSave(profile, from) ? (adding ? savesFrom(profile) : profile.visible ? [profile] : null) : null;
    if (target === null || at === null || saves === null) {
      if (adding) step.separate = true;
      continue;
    }
    /** Whether a save made at `when` becomes current: saved from the current version, or after it became current. */
    const currentAt = (when: Date) => from === target.currentVersionId || target.currentSince === null || when.getTime() > target.currentSince.getTime();
    if (adding) {
      // A Save over one of these is judged by its own time, so one made after a newer version became current is current.
      let over = from;
      for (const save of saves) {
        (stepOf.get(save.id) as Extract<ProfileIntakeStep, { kind: "add" }>).versionOf = target.id;
        const when = createdAt(save)!;
        read.push({ kind: "save", profileId: target.id, version: save.id, from: over, at: when, current: currentAt(when) });
        over = save.id;
      }
    } else {
      // Taken as a separate Profile by an earlier report: folded only where that Profile is this save's own and nothing else's.
      const theirs = own ? standings.profiles.get(own.profileId) : undefined;
      const folding =
        own !== undefined && theirs !== undefined && own.profileId !== target.id && own.joinedHere && held.has(profile.id) && from === target.currentVersionId &&
        theirs.currentVersionId === profile.id && theirs.versions === 1 && theirs.startedFromId === target.id && !theirs.archived && !theirs.bundled;
      if (!folding) continue;
      read.push({ kind: "save", profileId: target.id, version: profile.id, from, at, current: true, fold: own.profileId });
    }
    taken.add(from);
  }

  // A return, and each earlier version made visible otherwise.
  /** The earlier versions the report made visible, by Profile, and those it holds visible. */
  const candidates = new Map<string, { profile: ReportedProfile; changed: boolean }[]>();
  for (const profile of byId.values()) {
    const target = profile.bundled || !profile.visible ? null : profileOf(profile.id);
    if (target === null || target.currentVersionId === profile.id) continue;
    const step = stepOf.get(profile.id);
    const since = joinedAt !== null && profile.updatedAt.getTime() > joinedAt.getTime();
    const changed = (step?.kind === "update" && step.shown === true) || (step?.kind === "map" && since && (step.shown === true || step.decide === true));
    candidates.set(target.id, [...(candidates.get(target.id) ?? []), { profile, changed }]);
    // Never shown as an edit of its own: a return shows it, and anything else is written the Location's state.
    if (step?.kind === "update") delete step.shown;
    if (step?.kind === "map") {
      delete step.shown;
      delete step.decide;
    }
  }
  for (const [profileId, visible] of candidates) {
    const current = standings.profiles.get(profileId)!.currentVersionId;
    const record = byId.get(current);
    const step = stepOf.get(current);
    const gone = step?.kind === "delete";
    // The tablet holds the current version, and not visible.
    if (!(record ? !record.visible : gone && !listed.has(current))) continue;
    const hiddenNow = gone || (step?.kind === "update" && step.shown === false);
    if (!hiddenNow && !visible.some((each) => each.changed)) continue;
    if (taken.has(current)) continue;
    const latest = [...visible].sort((a, b) => b.profile.updatedAt.getTime() - a.profile.updatedAt.getTime())[0]!;
    read.push({ kind: "return", profileId, version: latest.profile.id, at: latest.profile.updatedAt });
    taken.add(current);
  }

  for (const id of taken) {
    const step = stepOf.get(id);
    if (step?.kind === "update") delete step.shown;
    if (step?.kind === "delete") step.returned = true;
  }
  return [...steps, ...read];
}

/**
 * Whether a record was changed at the tablet's Location after both it joined
 * there and the Location's state was decided: by their times, or, where the
 * tablet's own edit decided it, as when it deleted the Profile there, by
 * construction, as a tablet reports in order, so a clock behind PostgreSQL's,
 * which timed that delete, does not matter.
 */
function madeThere(profile: ReportedProfile, decided: LocationProfile, joinedAt: Date | null): boolean {
  if (decided.byTablet) return true;
  const at = profile.updatedAt.getTime();
  return joinedAt !== null && at > joinedAt.getTime() && at >= decided.changedAt.getTime();
}

/**
 * Whether the record Decaid returned for one of the server's writes shows
 * the tablet showed the Profile since its last report (true), or hid or
 * deleted it (false), as a report would (`planProfileIntake`): undefined if
 * the write set its visibility itself, the record known agrees, or none is
 * known. A write of a Profile's title, author or notes alone, or one whose
 * visibility the plugin left as the tablet had changed it, keeps the
 * tablet's, and the next report holds the record as answered.
 */
export function visibilityInAnswer(
  known: Pick<MappedProfile, "visible" | "deleted"> | null,
  record: Record<string, unknown>,
  written: ReadonlySet<string>,
): boolean | undefined {
  if (known === null || written.has("visibility")) return undefined;
  const visible = record.visibility === "visible";
  const deleted = record.visibility === "deleted";
  return visible !== known.visible ? visible : deleted !== known.deleted ? false : undefined;
}
