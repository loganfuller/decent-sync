import { ConflictException, ForbiddenException } from "@nestjs/common";
import { PROFILE_TEXT_FIELDS, type ProfileTextField, profileTextOf } from "@decent-sync/protocol";
import { type Scope, includesLocation } from "../accounts/scope.js";
import { Prisma } from "../generated/prisma/client.js";
import { notify } from "../notifications.js";
import { editContent, lockItems } from "./content-edits.js";
import { type EditSource, recordVersion } from "./history.js";
import { lockLocation, showAt } from "./location-state.js";
import { refuseUnrunnableAt } from "./profile-reach.js";

// Making a version a Profile's current version (ADR-0038, #736): the one
// operation behind publishing a Draft as a new version, returning to an
// earlier version, attaching a Profile by hand, and a Save or a return a
// tablet reports (profiles.ts, #737). In the caller's
// transaction it checks every Location showing the Profile for a Machine
// that can't run the version, shows the version wherever the current one is
// shown and hides that one there, moves every Recipe on the Profile to it,
// Archived ones too, as a follow that makes no entry in a Recipe's history,
// sets it as the Profile's current version, keeps the change in the
// Profile's history, and notifies each Location. Tablets are then written as
// for any change of what a Location shows and of a Recipe's Profile: the new
// version created or made visible, the old one hidden, each Recipe's record
// naming the new one, and a Loaded Recipe's Workflow taking its steps.
//
// The Profile's history is kept with its versions' own (history.ts): each
// change of the current version is a version of the `profiles` row made
// current, setting the field `current` (CURRENT_FIELD) to how it became so.
// So it goes where the row goes, as when a Profile is attached to another,
// and is removed with it.
//
// Locks, taken by the caller in this order (`lockForCurrent`): after the
// Draft's row, PROFILE_JOINING_LOCK, under which no other publish, return,
// attach or placing changes any Profile's current version; then every
// Location's, in id order, so that nothing is shown, hidden or named by a
// Recipe anywhere meanwhile, as showing a Profile and editing a Recipe take
// their Location's lock first; then the Profile's own row, and the rows of
// the versions and Recipes it changes, in id order.

/** The field of a Profile Version's history that says it became its Profile's current version, and how (`CurrentChange`). */
export const CURRENT_FIELD = "current";

/** How a version became current: published or saved on a tablet as a new version, returned to, or attached from another Profile. */
export type CurrentAs = "version" | "return" | "attached";

/** What a history entry keeps of a change of the current version, as the value of CURRENT_FIELD. */
export interface CurrentChange {
  as: CurrentAs;
  /** Decaid's id of the version it took the place of. */
  replaced: string;
  /** For a new version published from a Draft, the version the Draft was started from. */
  madeFrom?: string;
  /** For an attach, the Profile that was attached, which is gone: its id, and its title then. */
  attachedFrom?: { profileId: string; title: string | null };
  /**
   * For an attach, Decaid's ids of the versions that joined the Profile, so
   * their history before it is told from the Profile's own, as what a Draft
   * begun before it changed is worked out (`textWhenStarted` in
   * drafts.service.ts).
   */
  joined?: string[];
}

/** A Location, as a change of the current version names it. */
export interface PlaceRef {
  id: string;
  name: string;
}

/** A Recipe, as a change of the current version names it: its name, null where it has none, and its Location. */
export interface RecipeRef {
  id: string;
  name: string | null;
  location: PlaceRef;
}

/** What making a version current did. */
export interface MadeCurrent {
  /** The version it took the place of. */
  replaced: { id: string; title: string | null };
  /** The Locations showing the Profile, so the version now. */
  shownAt: PlaceRef[];
  /** Those of them where the version it replaced was hidden. */
  hiddenAt: PlaceRef[];
  /** The Recipes that followed to it, not Archived, by Location and name. */
  moved: RecipeRef[];
}

/** A lasting Profile's row, read under its lock. */
export interface LockedProfile {
  id: string;
  currentVersionId: string;
  lastVersionNumber: number;
}

/** Every Location, by name, each locked in id order (`lockLocation`), so nothing changes what any shows or which Recipe names what until the transaction ends. */
export async function lockEveryLocation(tx: Prisma.TransactionClient): Promise<PlaceRef[]> {
  const places = await tx.location.findMany({ select: { id: true, name: true }, orderBy: { id: "asc" } });
  for (const place of places) await lockLocation(tx, place.id);
  return places.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** The Profile a version belongs to, under its row lock; undefined where the version is in none yet, or the Library has no such version. */
export async function lockProfileOf(tx: Prisma.TransactionClient, versionId: string): Promise<LockedProfile | undefined> {
  const [row] = await tx.$queryRaw<LockedProfile[]>`
    SELECT l.id::text AS id, l.current_version_id AS "currentVersionId", l.last_version_number AS "lastVersionNumber"
    FROM library_profiles l WHERE l.id = (SELECT library_profile_id FROM profiles WHERE id = ${versionId})
    FOR UPDATE OF l`;
  return row;
}

/** The Locations showing a version, of `places`. */
export async function showing(tx: Prisma.TransactionClient, versionIds: readonly string[], places: readonly PlaceRef[]): Promise<PlaceRef[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT location_id::text AS id FROM profile_locations WHERE profile_id = ANY(${[...versionIds]}::text[]) AND shown`;
  const ids = new Set(rows.map((row) => row.id));
  return places.filter((place) => ids.has(place.id));
}

/**
 * 403 unless the account may change the current version of a Profile shown
 * at these Locations: an Admin always, Staff only where they work at every
 * one of them, naming those they don't, and a Viewer never.
 */
export function refuseUnlessAtEvery(scope: Scope, shownAt: readonly PlaceRef[], what: string): void {
  if (scope.kind === "everything") return;
  if (scope.kind === "nothing") throw new ForbiddenException(`A Viewer can't ${what}`);
  const elsewhere = shownAt.filter((place) => !includesLocation(scope, place.id));
  if (elsewhere.length === 0) return;
  throw new ForbiddenException({
    statusCode: 403,
    error: "Forbidden",
    message: `Staff ${what} only when they work at every Location showing the Profile, and you don't work at ${listed(elsewhere.map((place) => place.name))}: ask an Admin`,
    locations: elsewhere,
  });
}

/** Names joined for a person: "A", "A and B", "A, B and C". */
function listed(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Makes the version `to`, one of the Profile's own, its current version, in
 * place of the one it has, at `at`, by `source`:
 *
 * - refused, 409, while the Profile is Archived, and naming the Location and
 *   the Machine where a Machine at a Location showing the Profile can't run
 *   the version (`refuseUnrunnableAt`), unless `refusing` is false, as for
 *   a tablet's save, which can't be refused: the version becomes current,
 *   and such a Machine is written nothing of it, the refusal on its page
 *   (`markUnrunnable` in profile-reach.ts);
 * - the version is written the Profile's title, author and notes, which the
 *   one it replaces keeps as it had them, as an edit of them by `source`,
 *   but for those in `keeping`, which the version holds as the Profile's now,
 *   as a tablet's save that changed them does;
 * - it is shown at every Location showing the Profile, or either of the two
 *   where `both` is set, as for an attach, and the one it replaces hidden
 *   there; one Archived until now is hidden at any other Location it was
 *   still shown at;
 * - every Recipe naming any of the Profile's versions names it, Archived
 *   ones too, with no entry in the Recipe's history;
 * - the Profile's history gains the entry `change`.
 *
 * The caller holds the locks (see above), passes every Location as
 * `places`, and has checked that the account may (`refuseUnlessAtEvery`).
 */
export async function makeCurrent(
  tx: Prisma.TransactionClient,
  profile: LockedProfile,
  to: string,
  change: Omit<CurrentChange, "replaced">,
  places: readonly PlaceRef[],
  source: EditSource,
  at: Date,
  { both = false, refusing = true, keeping = [] }: { both?: boolean; refusing?: boolean; keeping?: readonly ProfileTextField[] } = {},
): Promise<MadeCurrent> {
  const from = profile.currentVersionId;
  await lockItems(tx, "profile", [from, to]);
  const rows = await tx.$queryRaw<{ id: string; content: unknown; archived: boolean }[]>`SELECT id, content, archived FROM profiles WHERE id = ANY(${[from, to]}::text[])`;
  const text = (id: string) => profileTextOf((rows.find((row) => row.id === id)?.content as { profile?: unknown } | null | undefined)?.profile);
  const was = text(from);
  if (rows.find((row) => row.id === from)?.archived) throw new ConflictException(`"${was.title.trim() || from}" is Archived: restore it before changing its current version`);

  const shownAt = await showing(tx, both ? [from, to] : [from], places);
  // A version reaches only the Machines that can run it (#588): refused before anything changes.
  if (refusing) for (const place of shownAt) await refuseUnrunnableAt(tx, to, place.id);

  // An earlier version Archived before it was one of a Profile's, which is not Archived, is current as the Profile is.
  const toArchived = rows.find((row) => row.id === to)?.archived === true;
  if (toArchived) {
    await tx.$executeRaw`UPDATE profiles SET archived = false WHERE id = ${to}`;
    await recordVersion(tx, { kind: "profile", id: to }, null, { archived: false }, source, at);
  }
  // The title, author and notes are the Profile's: the version made current takes them.
  const now = text(to);
  const carried = PROFILE_TEXT_FIELDS.filter((field: ProfileTextField) => now[field] !== was[field] && !keeping.includes(field));
  if (carried.length > 0) {
    await editContent(tx, { kind: "profile", id: to }, { values: Object.fromEntries(carried.map((field) => [field, was[field]])), at, seenAt: "everything" }, source);
  }

  const [{ seenAt }] = await tx.$queryRaw<[{ seenAt: Date }]>`SELECT clock_timestamp() AS "seenAt"`;
  const shown = async (id: string, locationId: string) =>
    (await tx.$queryRaw<unknown[]>`SELECT 1 FROM profile_locations WHERE profile_id = ${id} AND location_id = ${locationId}::uuid AND shown`).length > 0;
  const hiddenAt: PlaceRef[] = [];
  for (const place of shownAt) {
    if (!(await shown(to, place.id))) await showAt(tx, "profile", to, place.id, source, true, at, seenAt);
    if (await shown(from, place.id)) {
      await showAt(tx, "profile", from, place.id, source, false, at, seenAt);
      hiddenAt.push(place);
    }
  }
  // An earlier version Archived while shown kept where it was shown, which restoring it above would show again: it is hidden where the Profile is not
  // shown, which nothing checked. One not Archived and shown elsewhere, as the release before keeps one a Recipe there names, stays so.
  const stale = toArchived ? (await showing(tx, [to], places)).filter((place) => !shownAt.some((each) => each.id === place.id)) : [];
  for (const place of stale) await showAt(tx, "profile", to, place.id, source, false, at, seenAt);

  // Every Recipe on the Profile follows, in id order under its row lock, as an edit of one takes its row after its Location's.
  const recipes = await tx.$queryRaw<{ id: string; name: string | null; locationId: string | null; archived: boolean }[]>`
    SELECT r.id::text AS id, r.content ->> 'name' AS name, r.location_id::text AS "locationId", r.archived
    FROM recipes r JOIN profiles named ON named.id = r.content ->> 'profileId'
    WHERE named.library_profile_id = ${profile.id}::uuid AND named.id <> ${to}
    ORDER BY r.id FOR NO KEY UPDATE OF r`;
  if (recipes.length > 0) {
    await tx.$executeRaw`
      UPDATE recipes SET content = jsonb_set(content, '{profileId}', to_jsonb(${to}::text)) WHERE id = ANY(${recipes.map((recipe) => recipe.id)}::uuid[])`;
  }

  await tx.$executeRaw`UPDATE library_profiles SET current_version_id = ${to} WHERE id = ${profile.id}::uuid`;
  const kept: CurrentChange = { ...change, replaced: from };
  await recordVersion(tx, { kind: "profile", id: to }, null, { [CURRENT_FIELD]: kept }, source, at);

  const placeOf = new Map(places.map((place) => [place.id, place]));
  const told = new Set([...shownAt.map((place) => place.id), ...stale.map((place) => place.id), ...recipes.flatMap((recipe) => (recipe.locationId === null ? [] : [recipe.locationId]))]);
  for (const locationId of [...told].sort()) await notify(tx, "library_changes", locationId);
  // Where it is shown nowhere and no Recipe names it, the Profile's readers still hear of the change.
  if (told.size === 0) await notify(tx, "library_changes", to);

  const moved = recipes
    .flatMap((recipe) => {
      const location = recipe.locationId === null ? undefined : placeOf.get(recipe.locationId);
      return recipe.archived || !location ? [] : [{ id: recipe.id, name: recipe.name, location }];
    })
    .sort((a, b) => a.location.name.localeCompare(b.location.name) || (a.name ?? "").localeCompare(b.name ?? "") || a.id.localeCompare(b.id));
  return { replaced: { id: from, title: was.title.trim() || null }, shownAt, hiddenAt, moved };
}
