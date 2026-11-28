import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { type Profile, type ProfileCheck, type ProfileTextField, checkProfile, isGlobalId, isRecordId, profileId, profileTextOf, readProfile } from "@decent-sync/protocol";
import { type Scope, includesLocation } from "../accounts/scope.js";
import type { Prisma } from "../generated/prisma/client.js";
import { notify } from "../notifications.js";
import { PrismaService } from "../prisma.service.js";
import { recordJoined } from "./content-edits.js";
import { type CurrentAs, type LockedProfile, type MadeCurrent, type PlaceRef, type RecipeRef, lockEveryLocation, lockProfileOf, makeCurrent, refuseUnlessAtEvery, showing } from "./current-version.js";
import { type NewerVersion, VIEWER_SEES_NO_DRAFTS, draftOver, readDraftId, textChangesOf } from "./drafts.service.js";
import { type EditSource, type Editor, accountSource } from "./history.js";
import { INTAKE_TRANSACTION } from "./intake.js";
import { readContentEdit } from "./item-input.js";
import { LibraryEditsService, PROFILE_TITLE_LOCK, editTime, sameTitle, staffElsewhere } from "./library-edits.service.js";
import { lockLocation, showAt } from "./location-state.js";
import { profileText } from "./profile-intake.js";
import { placeProfiles } from "./profile-placing.js";
import { accountModels, refuseUnrunnableAt } from "./profile-reach.js";
import { PROFILE_JOINING_LOCK } from "./profiles.js";
import { ProfilesService } from "./profiles.service.js";
import { lockFollowingForDelete } from "./draft-following.js";

export type { PlaceRef, RecipeRef } from "./current-version.js";

// Publishing a Draft, returning to an earlier Profile Version, and attaching
// a Profile to another by hand (ADR-0032, ADR-0038, tickets #580 and #736).
//
// A Draft published as a new version becomes the next Profile Version of the
// Profile it was started from, under the id Decaid computes (`profileId`),
// saved from the version it was started from (Decaid's `parentId`), and that
// Profile's current version everywhere at once (`makeCurrent`): shown at
// every Location showing the Profile, the one it replaces hidden there, and
// every Recipe on the Profile following. It asks for no Locations and no
// Recipes. It keeps the Profile's title, author and notes, and those the
// Draft changed are edited as the Profile page edits them, in the same
// transaction (#667). A Draft that fell behind, started from a version that
// is no longer current, publishes on top all the same. One with the steps of
// an earlier version of its own Profile is a return to that version, one
// with the steps of the current version edits the title, author and notes
// alone, and one with the steps of another Profile's version is refused.
//
// A Draft published as a separate Profile, or started from none, becomes a
// Profile of its own, shown at the Locations chosen, as before.
//
// Returning makes an earlier version current again, creating nothing, and
// attaching makes one Profile's versions another's, its current version that
// one's current version. All three are refused where a Machine at a Location
// showing the Profile can't run the version, and Staff may do them only
// where they work at every Location showing the Profile.
//
// Locks (current-version.ts): first the Draft's row, which a save or discard
// of it alone takes; then PROFILE_JOINING_LOCK, as a tablet's report of new
// profiles takes it (profiles.ts); then, for a change of a current version,
// every Location's, in id order, and the Profile's row, the versions' and
// the Recipes'; and for a separate Profile each Location chosen, in order,
// then PROFILE_TITLE_LOCK, as a title edit takes it, then the row of the
// Profile it was started from FOR KEY SHARE.

/** What publishing a Draft, returning to an earlier version, or attaching a Profile did. */
export interface PublishedView {
  /** The version now current: the one published, returned to or attached, by Decaid's id; for a separate Profile, its one version. */
  profile: { id: string; title: string | null };
  /** The Profile's own id (ADR-0038), which stays as it gains versions; null for a separate Profile not yet placed in one. */
  profileId: string | null;
  /** The version's number among the Profile's, "Version n"; null where it has none yet. */
  version: number | null;
  /** How it became current: as a new version, by a return to it, or attached from another Profile; null for a separate Profile and for an edit of the title, author and notes alone. */
  as: CurrentAs | null;
  /** The version it took the place of; null for a separate Profile and for an edit of the title, author and notes alone. */
  replaced: { id: string; title: string | null } | null;
  /** The Locations showing it: every Location showing the Profile, or those chosen for a separate Profile. */
  shownAt: PlaceRef[];
  /** The Locations where the version it replaced was hidden. */
  hiddenAt: PlaceRef[];
  /** Always none: no Location keeps the version replaced (ADR-0038). Kept for the previous release's pages (ADR-0025). */
  keptAt: { location: PlaceRef; recipes: RecipeRef[] }[];
  /** The Recipes that followed to it, not Archived. */
  moved: RecipeRef[];
  /** Always none: a Draft that fell behind publishes on top, and nothing forks (ADR-0038). Kept for the previous release's pages (ADR-0025). */
  forked: NewerVersion[];
  /** Which of the Profile's title, author and notes the Draft changed, edited in the same transaction (#667); null for a return, an attach, and a separate Profile. */
  edited: ProfileTextField[] | null;
}

/**
 * The Locations and Recipes a request names (`readPublishAsk`): the Locations
 * a separate Profile is shown at. For a new version and a return both are
 * accepted and ignored for this release (ADR-0038, #736).
 */
export interface PublishAsk {
  locations: string[];
  recipes: string[];
}

/** Why a Draft that makes a Profile of its own names Locations to show it at. */
const NO_LOCATIONS = "locations must list the ids of the Locations to show it at, at least one";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class PublishingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly profiles: ProfilesService,
    private readonly edits: LibraryEditsService,
  ) {}

  /**
   * Publishes the Draft as it was at `saves`, its count of saves as the
   * person last read it: 409 where it was saved since, as they would publish
   * what they have not seen. As a new version of the Profile it was started
   * from (`publishVersion`), it takes no Locations or Recipes: any given are
   * ignored. As a separate Profile, or where the Library no longer has the
   * Profile it was started from, it becomes a Profile of its own under
   * Decaid's id, shown at the Locations, at least one (400), which Staff
   * choose among their own only (403). The Draft is discarded. Refused, 409,
   * with the reasons, for what its checks stop (`checkProfile`): among them
   * steps a Library Profile has already, naming it, and for a separate
   * Profile a title one shown at one of the Locations has; and at a Location
   * where a Machine can't run it (`refuseUnrunnableAt`). 404 for no such
   * Draft or Location; 403 for a Viewer.
   */
  async publish(id: string, ask: PublishAsk & { saves: number }, editor: Editor, scope: Scope): Promise<PublishedView> {
    if (scope.kind === "nothing") throw new ForbiddenException(VIEWER_SEES_NO_DRAFTS);
    const draftId = readDraftId(id);
    return this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ profile: unknown; startedFromId: string | null; publishesAs: string; saves: number; createdAt: Date; startedText: unknown }[]>`
        SELECT profile, started_from_id AS "startedFromId", publishes_as::text AS "publishesAs", saves, created_at AS "createdAt", started_text AS "startedText"
        FROM drafts WHERE id = ${draftId}::uuid FOR UPDATE`;
      if (!row) throw new NotFoundException("No such Draft");
      if (row.saves !== ask.saves)
        throw new ConflictException(`The Draft was saved since you read it, ${row.saves - ask.saves > 0 ? `${row.saves - ask.saves} more time${row.saves - ask.saves === 1 ? "" : "s"}` : "otherwise"}: read it again before publishing it`);
      const profile = readProfile(row.profile).profile;
      if (!profile) throw new ConflictException(`Draft ${draftId}'s profile can't be read as Decaid reads one`);
      const version = row.publishesAs === "VERSION";
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PROFILE_JOINING_LOCK}::bigint)`;
      const discard = async () => {
        await lockFollowingForDelete(tx, draftId);
        await tx.$executeRaw`DELETE FROM drafts WHERE id = ${draftId}::uuid`;
      };
      if (version && row.startedFromId !== null) {
        const done = await this.publishVersion(tx, { createdAt: row.createdAt, startedFromId: row.startedFromId, startedText: row.startedText }, profile, editor, scope);
        if (done) {
          await discard();
          return done;
        }
      }

      // A Profile of its own: a separate one, or a new version of a Profile the Library no longer has.
      if (ask.locations.some((locationId) => !includesLocation(scope, locationId))) throw staffElsewhere("publish a Profile");
      if (ask.locations.length === 0) throw new BadRequestException([NO_LOCATIONS]);
      const places = await lockLocations(tx, ask.locations);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PROFILE_TITLE_LOCK}::bigint)`;

      const id = profileId(profile);
      const [same] = await tx.$queryRaw<{ id: string; title: string | null }[]>`SELECT id, content -> 'profile' ->> 'title' AS title FROM profiles WHERE id = ${id}`;
      const shownThere = await tx.$queryRaw<{ title: string | null }[]>`
        SELECT DISTINCT p.id, p.content -> 'profile' ->> 'title' AS title
        FROM profiles p JOIN profile_locations here ON here.profile_id = p.id
        WHERE here.location_id = ANY(${ask.locations}::uuid[]) AND here.shown AND NOT p.archived`;
      const checks = checkProfile(profile, {
        models: await accountModels(tx),
        libraryProfiles: same ? [{ id: same.id, title: same.title?.trim() || same.id }] : [],
        titlesInUse: shownThere.flatMap((other) => (other.title === null ? [] : [other.title])),
      });
      if (checks.blocking.length > 0) throw refusal(checks.blocking);

      // Saved from the Profile it started from, as Streamline saves a Duplicate, while the Library has it.
      const [startedFrom] =
        row.startedFromId === null ? [] : await tx.$queryRaw<{ id: string }[]>`SELECT id FROM profiles WHERE id = ${row.startedFromId} FOR KEY SHARE`;
      // A record as Decaid creates one, but for its id, times and visibility, which are each tablet's (`profileContent`).
      const content = { profile, parentId: startedFrom?.id ?? null, isDefault: false, metadata: null };
      const added = await tx.$executeRaw`
        INSERT INTO profiles (id, content, bundled, created_location_id) VALUES (${id}, ${JSON.stringify(content)}::jsonb, false, NULL)
        ON CONFLICT (id) DO NOTHING`;
      if (added === 0) throw new ConflictException(`Its steps are those of a Profile the Library has: ${id}`);
      const at = await editTime(tx);
      const by = accountSource(editor);
      await recordJoined(tx, { kind: "profile", id }, profileText(content), at, by);
      await showNewAt(tx, id, places, by, at);
      // Placed in a Profile of its own (ADR-0038), which says which Profile it was started from.
      await placeProfiles(tx, { separate: [id] });
      await discard();
      const [placed] = await tx.$queryRaw<{ profileId: string | null; number: number | null }[]>`SELECT library_profile_id::text AS "profileId", version_number AS number FROM profiles WHERE id = ${id}`;
      return {
        profile: { id, title: profile.title.trim() || null },
        profileId: placed?.profileId ?? null,
        version: placed?.number ?? null,
        as: null,
        replaced: null,
        shownAt: places,
        hiddenAt: [],
        keptAt: [],
        moved: [],
        forked: [],
        edited: null,
      };
    }, INTAKE_TRANSACTION);
  }

  /**
   * Publishes a Draft as a new version of the Profile it was started from
   * (ADR-0038), under the Draft's row lock and PROFILE_JOINING_LOCK:
   *
   * - with the steps of the Profile's current version, it edits the
   *   Profile's title, author and notes, those the Draft changed since it
   *   began, as the Profile page edits them (#667), and nothing else; 409
   *   where it changed none, as it has nothing to publish;
   * - with the steps of an earlier version of the Profile, it is a return to
   *   that version;
   * - with the steps of another Profile's version, it is refused, 409,
   *   naming that Profile, as its checks say (`checkProfile`);
   * - otherwise it becomes the Profile's next version, saved from the
   *   version the Draft was started from, whether or not that is still the
   *   current one, with the Profile's title, author and notes.
   *
   * The version is then current everywhere (`makeCurrent`), which Staff may
   * do only where they work at every Location showing the Profile (403), and
   * the title, author and notes the Draft changed are edited in the same
   * transaction. Undefined where the Library no longer has the Profile.
   */
  private async publishVersion(
    tx: Prisma.TransactionClient,
    draft: { createdAt: Date; startedFromId: string; startedText: unknown },
    profile: Profile,
    editor: Editor,
    scope: Scope,
  ): Promise<PublishedView | undefined> {
    if ((await tx.$queryRaw<unknown[]>`SELECT 1 FROM profiles WHERE id = ${draft.startedFromId}`).length === 0) return undefined;
    const { places, held } = await lockForCurrent(tx, draft.startedFromId);
    const over = (await draftOver(tx, draft.startedFromId, draft.createdAt, draft.startedText))!;
    if (over.bundled) throw new ConflictException(`"${over.now.title.trim() || draft.startedFromId}" is one of Decaid's bundled Profiles, which a Draft can only publish as a separate Profile from`);
    const id = profileId(profile);
    const changed = textChangesOf(profile, over.baseline);
    const [same] = await tx.$queryRaw<{ id: string; profileId: string | null; title: string | null }[]>`
      SELECT p.id, p.library_profile_id::text AS "profileId", COALESCE(c.content, p.content) -> 'profile' ->> 'title' AS title
      FROM profiles p LEFT JOIN library_profiles l ON l.id = p.library_profile_id LEFT JOIN profiles c ON c.id = l.current_version_id
      WHERE p.id = ${id}`;
    const others = same && same.profileId !== held.id ? [{ id: same.id, title: same.title?.trim() || same.id }] : [];
    if (changed.includes("title")) {
      // A title another Profile has, which the edit refuses under PROFILE_TITLE_LOCK, said here as a check.
      const titled = await tx.$queryRaw<{ id: string; title: string | null }[]>`
        SELECT id, content -> 'profile' ->> 'title' AS title FROM profiles WHERE library_profile_id IS DISTINCT FROM ${held.id}::uuid`;
      for (const other of titled) if (other.title !== null && sameTitle(other.title, profile.title) && !others.some((each) => each.id === other.id)) others.push({ id: other.id, title: other.title });
    }
    const checks = checkProfile(profile, { models: await accountModels(tx), libraryProfiles: others, versionOf: { id: held.currentVersionId, text: over.baseline } });
    if (checks.blocking.length > 0) throw refusal(checks.blocking);

    const text = profileTextOf(profile);
    const edit = async () => {
      if (changed.length === 0) return;
      // Those the Draft changed since it began, made over the Profile as it was then: an edit of another since stays.
      await this.edits.editProfile(held.currentVersionId, readContentEdit("profile", { content: Object.fromEntries(changed.map((field) => [field, text[field]])) }), editor, { tx, seenAt: draft.createdAt });
    };
    const titleNow = async (versionId: string) =>
      (await tx.$queryRaw<[{ title: string | null }]>`SELECT content -> 'profile' ->> 'title' AS title FROM profiles WHERE id = ${versionId}`)[0].title?.trim() || null;
    const numberOf = async (versionId: string) => (await tx.$queryRaw<[{ number: number | null }]>`SELECT version_number AS number FROM profiles WHERE id = ${versionId}`)[0].number;

    if (id === held.currentVersionId) {
      if (changed.length === 0)
        throw new ConflictException(`Nothing has changed since the Draft began: its steps, title, author and notes are those of "${over.now.title.trim() || id}", so there is nothing to publish`);
      await edit();
      return { profile: { id, title: await titleNow(id) }, profileId: held.id, version: await numberOf(id), as: null, replaced: null, shownAt: [], hiddenAt: [], keptAt: [], moved: [], forked: [], edited: changed };
    }

    refuseUnlessAtEvery(scope, await showing(tx, [held.currentVersionId], places), "publish a new version of a Profile");
    await edit();
    const at = await editTime(tx);
    const by = accountSource(editor);
    const returning = same !== undefined;
    if (!returning) {
      // The Profile's title, author and notes, as they now are, with the Draft's steps: a record as Decaid creates one, but for its id, times and visibility, which are each tablet's.
      const [current] = await tx.$queryRaw<[{ profile: unknown }]>`SELECT content -> 'profile' AS profile FROM profiles WHERE id = ${held.currentVersionId}`;
      const content = { profile: { ...profile, ...profileTextOf(current.profile) }, parentId: draft.startedFromId, isDefault: false, metadata: null };
      const number = held.lastVersionNumber + 1;
      await tx.$executeRaw`
        INSERT INTO profiles (id, content, bundled, created_location_id, library_profile_id, version_number)
        VALUES (${id}, ${JSON.stringify(content)}::jsonb, false, NULL, ${held.id}::uuid, ${number})`;
      await tx.$executeRaw`UPDATE library_profiles SET last_version_number = ${number} WHERE id = ${held.id}::uuid`;
      await recordJoined(tx, { kind: "profile", id }, profileText(content), at, by);
    }
    const done = await makeCurrent(tx, held, id, { as: returning ? "return" : "version", ...(returning ? {} : { madeFrom: draft.startedFromId }) }, places, by, at);
    return { profile: { id, title: await titleNow(id) }, profileId: held.id, version: await numberOf(id), as: returning ? "return" : "version", ...view(done), edited: changed };
  }

  /**
   * Returns the Profile to an earlier version (`to`), which becomes its
   * current version everywhere (`makeCurrent`): shown at every Location
   * showing the Profile, with every Recipe on it, and written the Profile's
   * title, author and notes. Nothing is created, and the later versions stay
   * in the history. `named`, where given, is any id of the Profile, which
   * `to` must be a version of (409). Staff only where they work at every
   * Location showing the Profile (403); 404 for no such Profile; 409 for the
   * Profile Archived, or a Machine at a Location showing it that can't run
   * the version; 400 for its current version.
   */
  async returnTo(to: string, named: string | null, editor: Editor, scope: Scope): Promise<PublishedView> {
    if (scope.kind === "nothing") throw new ForbiddenException("A Viewer can't return a Profile to an earlier version");
    const asked = named === null ? null : await this.profiles.addressed(named);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PROFILE_JOINING_LOCK}::bigint)`;
      if ((await tx.$queryRaw<unknown[]>`SELECT 1 FROM profiles WHERE id = ${to}`).length === 0) throw new NotFoundException("No such Profile");
      const { places, held } = await lockForCurrent(tx, to);
      const [target] = await tx.$queryRaw<[{ title: string | null; number: number | null }]>`SELECT content -> 'profile' ->> 'title' AS title, version_number AS number FROM profiles WHERE id = ${to}`;
      if (asked !== null) {
        const [theirs] = await tx.$queryRaw<{ profileId: string | null; title: string | null }[]>`
          SELECT library_profile_id::text AS "profileId", content -> 'profile' ->> 'title' AS title FROM profiles WHERE id = ${asked.versionId}`;
        if (theirs?.profileId !== held.id) throw new ConflictException(`That Profile is not a version of "${theirs?.title?.trim() || asked.versionId}"`);
      }
      if (to === held.currentVersionId) throw new BadRequestException(`"${target.title?.trim() || to}" is at that version already: name a version other than its current one`);
      refuseUnlessAtEvery(scope, await showing(tx, [held.currentVersionId], places), "return a Profile to an earlier version");
      const done = await makeCurrent(tx, held, to, { as: "return" }, places, accountSource(editor), await editTime(tx));
      const [{ title }] = await tx.$queryRaw<[{ title: string | null }]>`SELECT content -> 'profile' ->> 'title' AS title FROM profiles WHERE id = ${to}`;
      return { profile: { id: to, title: title?.trim() || null }, profileId: held.id, version: target.number, as: "return", ...view(done), edited: null };
    }, INTAKE_TRANSACTION);
  }

  /**
   * Attaches the Profile `named` to the Profile `toNamed`, each by any of
   * its ids (ADR-0038), as a person does for a record the server took as a
   * separate Profile: its current version becomes that Profile's current
   * version everywhere (`makeCurrent`), shown wherever either was shown; its
   * other versions join that Profile's history, with numbers after those
   * there, in the order they had; the Recipes of both are on the new current
   * version; and its own row is gone. The Profile attached to keeps its id,
   * title, author and notes, and a Profile started from the one attached is
   * started from it instead. Nothing of either's history is lost.
   *
   * Staff only where they work at every Location showing either (403). 404
   * for no such Profile; 400 for a Profile attached to itself; 409 for one
   * of Decaid's bundled Profiles on either side, either Archived, either
   * attached to another Profile while this waited for its locks, or a
   * Machine at a Location showing either that can't run the version.
   */
  async attach(named: string, toNamed: string, editor: Editor, scope: Scope): Promise<PublishedView> {
    if (scope.kind === "nothing") throw new ForbiddenException("A Viewer can't attach a Profile to another");
    const [source, target] = [await this.profiles.addressed(named), await this.profiles.addressed(toNamed)];
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PROFILE_JOINING_LOCK}::bigint)`;
      const { places, held: into } = await lockForCurrent(tx, target.versionId);
      const from = await lockProfileOf(tx, source.versionId);
      if (!from) throw new NotFoundException("No such Profile");
      // Each read before the locks, so either may have been attached to another Profile meanwhile, which is then not the one named. A row read
      // before it was placed in a Profile can't be told so, and is placed now, so the attach is tried again.
      if (source.profileId === null || target.profileId === null) throw new ConflictException("The server is still gathering this Profile's versions: try again in a moment");
      if (from.id !== source.profileId || into.id !== target.profileId)
        throw new ConflictException("One of the two Profiles was attached to another Profile while this waited: read them again");
      if (from.id === into.id) throw new BadRequestException("A Profile can't be attached to itself: name another Profile");
      const rows = await tx.$queryRaw<{ id: string; profileId: string; number: number | null; bundled: boolean; archived: boolean; title: string | null }[]>`
        SELECT id, library_profile_id::text AS "profileId", version_number AS number, bundled, archived, content -> 'profile' ->> 'title' AS title
        FROM profiles WHERE library_profile_id = ANY(${[from.id, into.id]}::uuid[]) ORDER BY version_number NULLS LAST, id FOR UPDATE`;
      const titleOf = (profile: LockedProfile) => rows.find((row) => row.id === profile.currentVersionId)?.title?.trim() || null;
      const bundled = rows.find((row) => row.bundled);
      if (bundled) throw new ConflictException(`"${bundled.title?.trim() || bundled.id}" is one of Decaid's bundled Profiles, which has no versions: neither is attached to, or attaches to, another Profile`);
      const archived = [from, into].find((profile) => rows.find((row) => row.id === profile.currentVersionId)?.archived);
      if (archived) throw new ConflictException(`"${titleOf(archived) ?? archived.currentVersionId}" is Archived: restore it before attaching`);
      refuseUnlessAtEvery(scope, await showing(tx, [from.currentVersionId, into.currentVersionId], places), "attach a Profile to another");

      // Its versions join the Profile's, numbered after those there in the order they had: in two steps, as a number is unique in a Profile.
      const joining = rows.filter((row) => row.profileId === from.id);
      let number = into.lastVersionNumber;
      for (const row of joining) await tx.$executeRaw`UPDATE profiles SET library_profile_id = ${into.id}::uuid, version_number = ${++number} WHERE id = ${row.id}`;
      await tx.$executeRaw`UPDATE library_profiles SET last_version_number = ${number} WHERE id = ${into.id}::uuid`;
      // What was started from it is started from the Profile it now is; the Profile itself is started from what it was.
      await tx.$executeRaw`UPDATE library_profiles SET started_from_id = ${into.id}::uuid WHERE started_from_id = ${from.id}::uuid AND id <> ${into.id}::uuid`;
      const attachedFrom = { profileId: from.id, title: titleOf(from) };
      const done = await makeCurrent(tx, into, from.currentVersionId, { as: "attached", attachedFrom, joined: joining.map((row) => row.id) }, places, accountSource(editor), await editTime(tx), true);
      await tx.$executeRaw`DELETE FROM library_profiles WHERE id = ${from.id}::uuid`;
      return {
        profile: { id: from.currentVersionId, title: titleOf(into) },
        profileId: into.id,
        version: into.lastVersionNumber + joining.findIndex((row) => row.id === from.currentVersionId) + 1,
        as: "attached",
        ...view(done),
        edited: null,
      };
    }, INTAKE_TRANSACTION);
  }
}

/** What `makeCurrent` did, as a `PublishedView` has it. */
function view(done: MadeCurrent): Pick<PublishedView, "replaced" | "shownAt" | "hiddenAt" | "keptAt" | "moved" | "forked"> {
  return { ...done, keptAt: [], forked: [] };
}

/**
 * Takes the locks a change of a Profile's current version holds, after
 * PROFILE_JOINING_LOCK, which the caller holds: every Location's, in id
 * order; then, with every `profiles` row placed in its Profile
 * (`placeProfiles`), the row of the Profile `versionId` is a version of.
 * 409 where that row is in no Profile yet, as another transaction holds it.
 */
async function lockForCurrent(tx: Prisma.TransactionClient, versionId: string): Promise<{ places: PlaceRef[]; held: LockedProfile }> {
  const places = await lockEveryLocation(tx);
  await placeProfiles(tx);
  const held = await lockProfileOf(tx, versionId);
  if (!held) throw new ConflictException("The server is still gathering this Profile's versions: try again in a moment");
  // A current version that is not the Profile's own, as after the previous release deleted that row, is put right by placing; one it could not is refused.
  const [own] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM profiles WHERE id = ${held.currentVersionId} AND library_profile_id = ${held.id}::uuid`;
  if (!own) throw new ConflictException("The server is still gathering this Profile's versions: try again in a moment");
  return { places, held };
}

/** The Locations, by id, each locked in order of id, so two publishes never wait on each other; 404 unless each exists. */
async function lockLocations(tx: Prisma.TransactionClient, ids: readonly string[]): Promise<PlaceRef[]> {
  const sorted = [...ids].sort();
  for (const id of sorted) await lockLocation(tx, id);
  const found = await tx.location.findMany({ where: { id: { in: sorted } }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  if (found.length !== sorted.length) throw new NotFoundException("No such Location");
  return found;
}

/**
 * Shows a Profile that just joined the Library at each Location (`places`),
 * which a Machine there that can't run it refuses (409), and notifies each.
 * Under the Locations' locks, taken by the caller.
 */
async function showNewAt(tx: Prisma.TransactionClient, id: string, places: readonly PlaceRef[], source: EditSource, at: Date): Promise<void> {
  const [{ seenAt }] = await tx.$queryRaw<[{ seenAt: Date }]>`SELECT clock_timestamp() AS "seenAt"`;
  for (const place of places) {
    // A Profile reaches only the Machines that can run it (#588).
    await refuseUnrunnableAt(tx, id, place.id);
    await showAt(tx, "profile", id, place.id, source, true, at, seenAt);
  }
  for (const place of places) await notify(tx, "library_changes", place.id);
}

/** 409 for a Draft its checks stop publishing, with each reason. */
function refusal(blocking: readonly ProfileCheck[]): ConflictException {
  return new ConflictException({
    statusCode: 409,
    error: "Conflict",
    message: `The Draft can't be published: ${blocking.map((check) => check.message).join(" ")}`,
    checks: blocking,
  });
}

/**
 * The Locations and Recipes a request's body names: `{ locations?, recipes? }`,
 * each a list of ids, none where not given. A separate Profile is shown at
 * the Locations, at least one where `atLeastOne`; a new version and a return
 * ignore both (ADR-0038). 400 for anything else.
 */
export function readPublishAsk(body: unknown, atLeastOne = false): PublishAsk {
  const fields = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const ids = (value: unknown) => Array.isArray(value) && value.every((each) => typeof each === "string" && UUID.test(each));
  const problems: string[] = [];
  const locations = fields.locations ?? [];
  if (!ids(locations) || (atLeastOne && (locations as string[]).length === 0)) problems.push(atLeastOne ? NO_LOCATIONS : "locations must list the ids of the Locations to show it at");
  if (fields.recipes !== undefined && !ids(fields.recipes)) problems.push("recipes must list the ids of Recipes");
  if (problems.length > 0) throw new BadRequestException(problems);
  const named = (locations as string[]).map((id) => id.toLowerCase());
  if (new Set(named).size !== named.length) throw new BadRequestException("Name each Location once");
  return { locations: named, recipes: ((fields.recipes as string[] | undefined) ?? []).map((id) => id.toLowerCase()) };
}

/**
 * A Draft's publishing, from a request's body: `saves`, the count of saves
 * it was read at, and, for a separate Profile, where (`readPublishAsk`).
 * 400 for anything else.
 */
export function readDraftPublish(body: unknown): PublishAsk & { saves: number } {
  const saves = (body as { saves?: unknown } | null)?.saves;
  if (typeof saves !== "number" || !Number.isSafeInteger(saves) || saves < 1) throw new BadRequestException("saves must be the Draft's count of saves as you read it, a whole number from 1");
  return { ...readPublishAsk(body), saves };
}

/**
 * A return to an earlier version, from a request's body: `from`, any id of
 * the Profile returned, or none. `locations` and `recipes` are read as
 * before and ignored (`readPublishAsk`). 400 for anything else.
 */
export function readReturnAsk(body: unknown): { from: string | null } {
  const from = (body as { from?: unknown } | null)?.from;
  if (from !== undefined && from !== null && !isRecordId(from)) throw new BadRequestException("from must be an id of the Profile returned to an earlier version");
  readPublishAsk(body);
  return { from: (from as string | undefined) ?? null };
}

/** The version to make current, from a request's body: `{ version }`, Decaid's id of one of the Profile's versions. 400 for anything else. */
export function readCurrentAsk(body: unknown): { version: string } {
  const version = (body as { version?: unknown } | null)?.version;
  if (!isRecordId(version) || isGlobalId(version)) throw new BadRequestException("version must be Decaid's id of the version to make current");
  return { version };
}

/** The Profile to attach to, from a request's body: `{ to }`, any id of it. 400 for anything else. */
export function readAttachAsk(body: unknown): { to: string } {
  const to = (body as { to?: unknown } | null)?.to;
  if (!isRecordId(to)) throw new BadRequestException("to must be an id of the Profile to attach it to");
  return { to };
}
