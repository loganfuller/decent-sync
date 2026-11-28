import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import {
  type HeldValue,
  MAX_PROFILE_STEPS,
  type MachineModel,
  PROFILE_TEXT_FIELDS,
  type Profile,
  type ProfileCheckContext,
  type ProfileChecks,
  type ProfileText,
  type ProfileTextField,
  STARTING_SHAPES,
  checkProfile,
  holdToLimits,
  isRecordId,
  outOfRange,
  outOfRangeText,
  profileId,
  profileTextOf,
  readProfile,
  readProfileFile,
  startingShape,
  textEditOf,
  widestLimits,
} from "@decent-sync/protocol";
import type { Scope } from "../accounts/scope.js";
import { DraftPublishing, Prisma } from "../generated/prisma/client.js";
import { PrismaService } from "../prisma.service.js";
import type { Editor } from "./history.js";
import { type SourceView, viewSource } from "./history.service.js";
import { type ProfileSimulation, ProfileSimulationService, type SimulationAsk } from "./profile-simulation.service.js";
import { followedDraftSaved, lockFollowingForDelete } from "./draft-following.js";
import { sameTitle } from "./library-edits.service.js";
import { CURRENT_FIELD } from "./current-version.js";
import { accountModels } from "./profile-reach.js";
import { ProfilesService } from "./profiles.service.js";

// Drafts (ADR-0032, ticket #579): profiles being written or changed in the
// management interface, which the server alone holds and no tablet is ever
// written. Not Library content: a Draft is shown at no Location, makes no
// Lost Edit and has no history but who saved it last, and anyone who may
// change the Library may read, change and discard any of them. A Viewer
// sees none. A save names the count it started from: it is taken either way,
// the later save winning, and the answer says whether another came between.
// Publishing one, and returning to an earlier version, are in
// publishing.service.ts (#580); a Machine following one, and its Trial
// Shots, in draft-following.service.ts (#581), both gone with the Draft's
// row as it is published or discarded.

/** What publishing a Draft makes: a new Profile Version of the Profile it started from, or a separate Profile. */
export type DraftPublishesAs = "version" | "separate";

/** A Draft as the REST API lists it. */
export interface DraftSummary {
  id: string;
  /** Its profile's title, empty where it has none yet. */
  title: string;
  /** The Library Profile it was started from, by Edit or Duplicate; its title and bundled null where the Library no longer has it. Null for one started from a shape or a file. */
  startedFrom: { id: string; title: string | null; bundled: boolean | null } | null;
  /** The starting shape it was started from, by its key and title; null for one started otherwise. */
  shape: { key: string; title: string } | null;
  publishesAs: DraftPublishesAs;
  /** Who saved it last: the account, its name null but to Admins, and the Connected App it saved it through, if one. */
  savedBy: SourceView;
  /** When it was saved last, by PostgreSQL's clock. */
  savedAt: string;
  /** How many times it has been saved, its creation the first; a save names the count it started from. */
  saves: number;
  /** When it was started, by PostgreSQL's clock. */
  createdAt: string;
}

/** A Draft with its profile, as the REST API returns one. */
export interface DraftView extends DraftSummary {
  /** Its profile as Decaid writes one. */
  profile: Profile;
  /** The id Decaid would give its profile, which publishing it would make a Profile under. */
  profileId: string;
  /** The models the account has Machines of, in MACHINE_MODELS order: it is held to the widest of their ranges, a DE1's for none (#588). */
  models: MachineModel[];
  /**
   * The model it is simulated as unless another is asked for: that of the
   * Profile it started from, where the Library has it (`ProfileView.machineModel`);
   * otherwise a Bengle where every Machine of the account is one, else a DE1.
   */
  machineModel: MachineModel;
  /** Its checks (`checkProfile`), against the widest ranges of those models and the Library's Profiles, but those of a simulated run, which a simulation gives. */
  checks: ProfileChecks;
  /**
   * For a new version with the steps of its Profile's current version, while
   * the Library has that Profile: which of its title, author and notes the
   * Draft changes, as publishing it edits them there and makes no version
   * (#667); none where it changes nothing, which its checks stop. Null for
   * any other Draft, which publishing makes a version or a Profile.
   */
  editsText: ProfileTextField[] | null;
  /**
   * For a new version, while the Library has the Profile it was started
   * from: that Profile's current version, by Decaid's id, with the Profile's
   * title, author and notes as they were when the Draft began (`draftOver`),
   * which `editsText` compares the Draft's with, as the page checks it. Null
   * for any other Draft.
   */
  versionOf: { id: string; text: ProfileText } | null;
  /**
   * For a new version, while the Library has the Profile it was started
   * from (ADR-0038): what publishing it does to that Profile. Null for any
   * other Draft, which publishing makes a Profile of its own.
   */
  over: DraftOverView | null;
  /**
   * For a new version started from a version that is no longer its
   * Profile's current one: that current version. Publishing the Draft makes
   * the next version on top of it (`over.behind`); nothing forks. None
   * otherwise. Kept for the previous release's pages (ADR-0025).
   */
  newer: NewerVersion[];
}

/** What publishing a Draft as a new version does to the Profile it was started from (ADR-0038). */
export interface DraftOverView {
  /** The Profile's own id; null until the server has placed its versions. */
  profileId: string | null;
  /** The Profile's current version, which the Draft's takes the place of. */
  current: { id: string; number: number | null; title: string | null };
  /** The version the Draft was started from. */
  startedFrom: { id: string; number: number | null };
  /** Whether the Draft fell behind: the version it was started from is no longer the current one. */
  behind: boolean;
  /** The earlier version of the Profile whose steps the Draft has, which publishing it returns to, making no version; null where it has none's. */
  returnsTo: { id: string; number: number | null } | null;
  /** Which of the Profile's title, author and notes the Draft changed since it began, edited as it is published. */
  changesText: ProfileTextField[];
}

/** A Profile's current version, where a Draft was started from an earlier one. */
export interface NewerVersion {
  id: string;
  title: string | null;
  /** When the Library gained it. */
  savedAt: string;
}

/** A save made between the one asked about and the count it started from: how many, and the latest of them. */
export interface SaveBetween {
  saves: number;
  savedBy: SourceView;
  savedAt: string;
}

/** What a Draft is started from (`readDraftStart`). */
export type DraftStart =
  /** A Library Profile, by Edit, as a new version of it, or Duplicate, as a separate Profile. */
  | { kind: "profile"; profileId: string; publishesAs: DraftPublishesAs }
  /** One of the starting shapes, by its key. */
  | { kind: "shape"; shape: string }
  /** A profile file, Decaid's profile JSON: a bare profile or a whole record. */
  | { kind: "file"; content: unknown };

/** A save of a Draft (`readDraftSave`): its profile, what it will publish as, either left as it is where not given, and the count it started from. */
export interface DraftSave {
  profile?: unknown;
  publishesAs?: DraftPublishesAs;
  saves: number;
}

/** The most steps a Draft holds: far more than the MAX_PROFILE_STEPS a machine takes, which only stops it publishing, so an imported file keeps its steps. */
export const MAX_DRAFT_STEPS = 100;

/** How a Viewer is refused a Draft, which only those who may change the Library see. */
export const VIEWER_SEES_NO_DRAFTS = "A Viewer sees no Drafts";

/** What a duplicate's title has after the Profile's, so a separate Profile doesn't start with the title of the one it came from. */
const COPY = " copy";

const withSaver = {
  savedByAccount: { select: { name: true } },
  savedByConnectedApp: { select: { id: true, name: true, clientHost: true } },
} as const satisfies Prisma.DraftInclude;

type DraftRow = Prisma.DraftGetPayload<{ include: typeof withSaver }>;

@Injectable()
export class DraftsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly profiles: ProfilesService,
    private readonly simulation: ProfileSimulationService,
  ) {}

  /** Every Draft, the one saved last first. 403 for a Viewer. */
  async list(scope: Scope): Promise<DraftSummary[]> {
    refuseViewer(scope);
    const rows = await this.prisma.draft.findMany({ include: withSaver, orderBy: [{ savedAt: "desc" }, { id: "asc" }] });
    const started = await this.startedFrom(rows);
    return rows.map((row) => summary(row, started, scope));
  }

  /** The Draft. 404 for none; 403 for a Viewer. */
  async get(id: string, scope: Scope): Promise<DraftView> {
    refuseViewer(scope);
    const row = await this.prisma.draft.findUnique({ where: { id: readDraftId(id) }, include: withSaver });
    if (!row) throw draftNotFound();
    return this.view(row, scope);
  }

  /**
   * Starts a Draft, saved by the editor: from a Library Profile, which is
   * copied as it is for Edit, as a new version of it, and with " copy" after
   * its title for Duplicate, as a separate Profile; from a starting shape,
   * as a separate Profile; or from a profile file, held to the widest ranges
   * of the account's models, which says what it held. Edit of one of Decaid's
   * bundled Profiles is refused, 409, as only Duplicate makes sense of one;
   * a Profile Decaid would not read, 409; a file that is not a profile, 400.
   */
  async create(start: DraftStart, editor: Editor, scope: Scope): Promise<{ draft: DraftView; held: HeldValue[] }> {
    refuseViewer(scope);
    let profile: Profile;
    let held: HeldValue[] = [];
    let startedFromId: string | null = null;
    let startedText: ProfileText | null = null;
    let shape: string | null = null;
    let publishesAs: DraftPublishesAs = "separate";
    if (start.kind === "profile") {
      // Either starts from the version named, a Profile's own id naming its current one (ADR-0038).
      const item = await this.profiles.get(start.profileId);
      if (!item.profile) throw new ConflictException(`Profile ${item.id}'s profile can't be read as Decaid reads one, so no Draft can start from it`);
      if (start.publishesAs === "version" && item.bundled)
        throw new ConflictException(`"${item.title ?? item.id}" is one of Decaid's bundled Profiles, which only Duplicate starts a Draft from, as a separate Profile`);
      // The Profile's title, author and notes are its current version's, which a new version started from an earlier one has with that version's steps.
      startedText = item.current.id !== item.id ? profileTextOf((await this.profiles.get(item.current.id)).profile) : profileTextOf(item.profile);
      profile = start.publishesAs === "version" ? { ...item.profile, ...(item.current.id !== item.id ? startedText : {}) } : { ...item.profile, title: `${item.profile.title.trim() || "Profile"}${COPY}` };
      startedFromId = item.id;
      publishesAs = start.publishesAs;
    } else if (start.kind === "shape") {
      const found = startingShape(start.shape);
      if (!found) throw new BadRequestException(`shape must be one of ${STARTING_SHAPES.map((each) => each.key).join(", ")}`);
      profile = found.profile;
      shape = found.key;
    } else {
      const read = readProfileFile(start.content);
      if (!read.profile) throw new BadRequestException(`That file is not a profile Decaid reads: ${read.problem}`);
      ({ profile, held } = holdToLimits(read.profile, widestLimits(await accountModels(this.prisma))));
    }
    refuseTooManySteps(profile);
    const row = await this.prisma.draft.create({
      data: {
        profile: profile as unknown as Prisma.InputJsonValue,
        startedFromId,
        startedText: startedText === null ? Prisma.DbNull : { ...startedText },
        shape,
        publishesAs: publishesAs === "version" ? DraftPublishing.VERSION : DraftPublishing.SEPARATE,
        savedByAccountId: editor.accountId,
        savedByConnectedAppId: editor.connectedAppId,
      },
      include: withSaver,
    });
    return { draft: await this.view(row, scope), held };
  }

  /**
   * Saves the Draft, by the editor: its profile, held to the widest ranges
   * of the account's models and refused, 400, outside them, and what it will
   * publish as, a new version only where it was started from a Profile
   * other than one of Decaid's bundled ones, 409 for one of those. The
   * save is taken whatever count it names, the later save winning, and says
   * whether others came between: how many, and the latest of them. 404 for
   * no such Draft; 403 for a Viewer.
   */
  async save(id: string, save: DraftSave, editor: Editor, scope: Scope): Promise<{ draft: DraftView; between: SaveBetween | null }> {
    refuseViewer(scope);
    const draftId = readDraftId(id);
    let profile: Profile | undefined;
    if (save.profile !== undefined) {
      const read = readProfile(save.profile);
      if (!read.profile) throw new BadRequestException(`profile can't be read as Decaid reads one: ${read.problem}`);
      profile = read.profile;
      refuseTooManySteps(profile);
      const outside = outOfRange(profile, widestLimits(await accountModels(this.prisma)));
      if (outside.length > 0) throw new BadRequestException(outside.map((value) => `${outOfRangeText(profile!, value)}, which no Machine of the account runs`));
    }
    const { row, between } = await this.prisma.$transaction(async (tx) => {
      // Locked, so saves through every instance are counted one after another.
      const [before] = await tx.$queryRaw<{ saves: number; started_from_id: string | null }[]>`SELECT saves, started_from_id FROM drafts WHERE id = ${draftId}::uuid FOR UPDATE`;
      if (!before) throw draftNotFound();
      if (save.publishesAs === "version") {
        if (before.started_from_id === null) throw new BadRequestException("Only a Draft started from a Profile can publish as a new version of it");
        const from = await tx.profile.findUnique({ where: { id: before.started_from_id }, select: { content: true, bundled: true } });
        if (from?.bundled) {
          const title = readProfile((from.content as { profile?: unknown }).profile).profile?.title.trim() || before.started_from_id;
          throw new ConflictException(`"${title}" is one of Decaid's bundled Profiles, which a Draft can only publish as a separate Profile from`);
        }
      }
      const earlier = before.saves > save.saves ? await tx.draft.findUnique({ where: { id: draftId }, include: withSaver }) : null;
      await tx.$executeRaw`
        UPDATE drafts SET
          profile = COALESCE(${profile === undefined ? null : JSON.stringify(profile)}::jsonb, profile),
          publishes_as = COALESCE(${save.publishesAs === undefined ? null : save.publishesAs === "version" ? "VERSION" : "SEPARATE"}::draft_publishing, publishes_as),
          saved_by_account_id = ${editor.accountId}::uuid,
          saved_by_connected_app_id = ${editor.connectedAppId}::uuid,
          saved_at = statement_timestamp(),
          saves = saves + 1
        WHERE id = ${draftId}::uuid`;
      // A Machine following it is written the Draft again (ADR-0032, #581).
      if (profile !== undefined) await followedDraftSaved(tx, draftId);
      const row = await tx.draft.findUniqueOrThrow({ where: { id: draftId }, include: withSaver });
      return { row, between: earlier && { saves: before.saves - save.saves, savedBy: source(earlier, scope), savedAt: earlier.savedAt.toISOString() } };
    });
    return { draft: await this.view(row, scope), between };
  }

  /** Discards the Draft, which leaves nothing behind. 404 for no such Draft; 403 for a Viewer. */
  async discard(id: string, scope: Scope): Promise<void> {
    refuseViewer(scope);
    const draftId = readDraftId(id);
    // The Draft's row, then its following's and trials' before the delete cascades to them, as ending a following takes them.
    const count = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<unknown[]>`SELECT 1 FROM drafts WHERE id = ${draftId}::uuid FOR UPDATE`;
      if (rows.length === 0) return 0;
      await lockFollowingForDelete(tx, draftId);
      return tx.$executeRaw`DELETE FROM drafts WHERE id = ${draftId}::uuid`;
    });
    if (count === 0) throw draftNotFound();
  }

  /**
   * Simulates the Draft as a Library Profile is simulated
   * (`ProfileSimulationService.simulate`), on a Machine of the model asked,
   * else of the model it is simulated as (`DraftView.machineModel`), with its
   * checks. 409 for one of more steps than a machine takes.
   */
  async simulate(id: string, ask: SimulationAsk, scope: Scope): Promise<{ draft: { id: string; title: string } } & Omit<ProfileSimulation, "profile">> {
    const draft = await this.get(id, scope);
    if (draft.profile.steps.length > MAX_PROFILE_STEPS)
      throw new ConflictException(`The Draft has ${draft.profile.steps.length} steps, more than the ${MAX_PROFILE_STEPS} a machine takes, so it can't be simulated`);
    if (draft.profile.steps.length === 0) throw new ConflictException("The Draft has no steps to simulate");
    const simulated = await this.simulation.simulateProfile(draft.profile, ask, draft.machineModel, await this.checkContext(draft.profile, draft.models, draft));
    return { draft: { id: draft.id, title: draft.title }, ...simulated };
  }

  private async view(row: DraftRow, scope: Scope): Promise<DraftView> {
    const profile = readProfile(row.profile).profile;
    // Every profile stored was read so as it was saved, so this is never null but for a row written outside the server.
    if (!profile) throw new ConflictException(`Draft ${row.id}'s profile can't be read as Decaid reads one`);
    const [started, models] = await Promise.all([this.startedFrom([row]), accountModels(this.prisma)]);
    const from = row.startedFromId === null ? null : await this.profiles.get(row.startedFromId).catch((caught: unknown) => (caught instanceof NotFoundException ? null : Promise.reject(caught)));
    const publishesAs = row.publishesAs === DraftPublishing.VERSION ? "version" : "separate";
    const { over, ...context } = await this.checkContext(profile, models, { startedFrom: row.startedFromId === null ? null : { id: row.startedFromId }, publishesAs, createdAt: row.createdAt, startedText: row.startedText });
    const id = profileId(profile);
    const returnsTo = over && id !== over.current.id ? (over.versions.find((version) => version.id === id) ?? null) : null;
    return {
      ...summary(row, started, scope),
      profile,
      profileId: id,
      models,
      machineModel: from?.machineModel ?? (models.length === 1 && models[0] === "Bengle" ? "Bengle" : "DE1"),
      checks: checkProfile(profile, context),
      versionOf: context.versionOf ?? null,
      editsText: context.versionOf ? textEditOf(profile, context.versionOf) : null,
      over: over && {
        profileId: over.profileId,
        current: { id: over.current.id, number: over.current.number, title: over.now.title.trim() || null },
        startedFrom: over.startedFrom,
        behind: over.startedFrom.id !== over.current.id,
        returnsTo,
        changesText: textChangesOf(profile, over.baseline),
      },
      newer: over && over.startedFrom.id !== over.current.id ? [{ id: over.current.id, title: over.now.title.trim() || null, savedAt: over.current.joinedAt.toISOString() }] : [],
    };
  }

  /**
   * What a Draft's checks are judged against: the models; the Library
   * Profile with its steps, if one has them, but for a new version an
   * earlier version of its own Profile, which it returns to; and, for a new
   * version, its Profile's current version with the Profile's title, author
   * and notes as they were when the Draft began, while the Library has it
   * (#667, `draftOver`), with the other Profiles titled as the Draft is
   * where it changes the title. `over` is what was read of that Profile.
   */
  private async checkContext(
    profile: Profile,
    models: MachineModel[],
    draft: { startedFrom: { id: string } | null; publishesAs: DraftPublishesAs; createdAt: Date | string; startedText?: unknown },
  ): Promise<ProfileCheckContext & { models: MachineModel[]; libraryProfiles: { id: string; title: string }[]; over: DraftOver | null }> {
    const id = profileId(profile);
    const sourceId = draft.publishesAs === "version" ? (draft.startedFrom?.id ?? null) : null;
    const over = sourceId === null ? undefined : await draftOver(this.prisma, sourceId, new Date(draft.createdAt), draft.startedText);
    const [same] =
      profile.steps.length === 0
        ? []
        : await this.prisma.$queryRaw<{ id: string; title: string | null }[]>`
            SELECT p.id, COALESCE(c.content, p.content) -> 'profile' ->> 'title' AS title
            FROM profiles p LEFT JOIN library_profiles l ON l.id = p.library_profile_id LEFT JOIN profiles c ON c.id = l.current_version_id
            WHERE p.id = ${id}`;
    const own = new Set(over?.versions.map((version) => version.id) ?? []);
    const libraryProfiles = same && !own.has(same.id) ? [{ id: same.id, title: same.title?.trim() || same.id }] : [];
    if (!over || over.bundled) return { models, libraryProfiles, over: null };
    if (textChangesOf(profile, over.baseline).includes("title")) {
      const others = await this.prisma.$queryRaw<{ id: string; title: string | null }[]>`SELECT id, content -> 'profile' ->> 'title' AS title FROM profiles WHERE NOT (id = ANY(${[...own]}::text[]))`;
      for (const other of others) if (other.title !== null && sameTitle(other.title, profile.title) && !libraryProfiles.some((each) => each.id === other.id)) libraryProfiles.push({ id: other.id, title: other.title });
    }
    return { models, libraryProfiles, versionOf: { id: over.current.id, text: over.baseline }, over };
  }

  /** The Library Profiles the Drafts were started from, by id: each's title and whether it is bundled. */
  private async startedFrom(rows: DraftRow[]): Promise<Map<string, { title: string | null; bundled: boolean }>> {
    const ids = [...new Set(rows.flatMap((row) => (row.startedFromId === null ? [] : [row.startedFromId])))];
    if (ids.length === 0) return new Map();
    const found = await this.prisma.profile.findMany({ where: { id: { in: ids } }, select: { id: true, content: true, bundled: true } });
    return new Map(found.map((each) => [each.id, { title: readProfile((each.content as { profile?: unknown }).profile).profile?.title.trim() || null, bundled: each.bundled }]));
  }
}

function summary(row: DraftRow, started: Map<string, { title: string | null; bundled: boolean }>, scope: Scope): DraftSummary {
  const profile = readProfile(row.profile).profile;
  const from = row.startedFromId === null ? undefined : started.get(row.startedFromId);
  const shape = row.shape === null ? undefined : startingShape(row.shape);
  return {
    id: row.id,
    title: profile?.title ?? "",
    startedFrom: row.startedFromId === null ? null : { id: row.startedFromId, title: from?.title ?? null, bundled: from?.bundled ?? null },
    shape: row.shape === null ? null : { key: row.shape, title: shape?.title ?? row.shape },
    publishesAs: row.publishesAs === DraftPublishing.VERSION ? "version" : "separate",
    savedBy: source(row, scope),
    savedAt: row.savedAt.toISOString(),
    saves: row.saves,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Who saved the Draft last, as a Library item's history names who made an edit. */
function source(row: DraftRow, scope: Scope): SourceView {
  return viewSource({ machine: null, tabletId: null, barista: null, accountId: row.savedByAccountId, account: row.savedByAccount, connectedApp: row.savedByConnectedApp }, scope);
}

function refuseViewer(scope: Scope): void {
  if (scope.kind === "nothing") throw new ForbiddenException(VIEWER_SEES_NO_DRAFTS);
}

function refuseTooManySteps(profile: Profile): void {
  if (profile.steps.length > MAX_DRAFT_STEPS) throw new BadRequestException(`A Draft holds at most ${MAX_DRAFT_STEPS} steps, and this profile has ${profile.steps.length}`);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A Draft's id from a path: a UUID, else 404. */
export function readDraftId(id: string): string {
  if (!UUID.test(id)) throw draftNotFound();
  return id.toLowerCase();
}

function draftNotFound(): NotFoundException {
  return new NotFoundException("No such Draft");
}

/**
 * What a Draft is started from, from a request's body: `{ profileId, as }`,
 * a Library Profile, `as` "version" for Edit or "separate" for Duplicate;
 * `{ shape }`, a starting shape's key; or `{ file }`, a profile file's
 * content. 400 for anything else, or more than one of them.
 */
export function readDraftStart(body: unknown): DraftStart {
  const fields = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const given = ["profileId", "shape", "file"].filter((name) => fields[name] !== undefined);
  if (given.length !== 1) throw new BadRequestException("Start a Draft from one of profileId, with as, a starting shape's key as shape, or a profile file's content as file");
  if (fields.profileId !== undefined) {
    if (!isRecordId(fields.profileId)) throw new BadRequestException("profileId must be a Profile's id");
    if (fields.as !== "version" && fields.as !== "separate") throw new BadRequestException('as must be "version", to Edit the Profile, or "separate", to Duplicate it');
    return { kind: "profile", profileId: fields.profileId, publishesAs: fields.as };
  }
  if (fields.shape !== undefined) {
    if (typeof fields.shape !== "string") throw new BadRequestException("shape must be a starting shape's key");
    return { kind: "shape", shape: fields.shape };
  }
  return { kind: "file", content: fields.file };
}

/** A Draft's save, from a request's body: `{ profile?, publishesAs?, saves }`, `saves` the count it started from. 400 for anything else. */
export function readDraftSave(body: unknown): DraftSave {
  const fields = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const problems: string[] = [];
  if (typeof fields.saves !== "number" || !Number.isSafeInteger(fields.saves) || fields.saves < 1) problems.push("saves must be the count of saves the change started from, a whole number from 1");
  if (fields.publishesAs !== undefined && fields.publishesAs !== "version" && fields.publishesAs !== "separate") problems.push('publishesAs must be "version" or "separate"');
  if (fields.profile === undefined && fields.publishesAs === undefined) problems.push("Send profile, publishesAs or both to save");
  if (problems.length > 0) throw new BadRequestException(problems);
  return { profile: fields.profile, publishesAs: fields.publishesAs as DraftPublishesAs | undefined, saves: fields.saves as number };
}

/** What is read of the Profile a Draft publishes as a new version of (`draftOver`). */
export interface DraftOver {
  /** The Profile's own id; null for a row the server has not placed in a Profile yet, which reads as a Profile of one version. */
  profileId: string | null;
  /** Whether it is one of Decaid's bundled Profiles, which has no versions. */
  bundled: boolean;
  /** The version the Draft was started from. */
  startedFrom: { id: string; number: number | null };
  /** The Profile's current version, and when it joined the Library. */
  current: { id: string; number: number | null; joinedAt: Date };
  /** Every version of the Profile. */
  versions: { id: string; number: number | null }[];
  /** The Profile's title, author and notes as they stand, which its current version holds. */
  now: ProfileText;
  /** Those as they were when the Draft began: as it kept them, else from the Profile's history (`textWhenStarted`). */
  baseline: ProfileText;
}

/**
 * For a Draft begun at `since` from the version `startedFromId`, the Profile
 * that version belongs to (ADR-0038), which publishing the Draft as a new
 * version changes: its versions, its current one, and its title, author and
 * notes now and as they were when the Draft began, so the Draft edits only
 * those it changed and an edit of another made since is not undone (#667).
 * As they were when it began is `startedText`, what the Draft kept of them
 * as it read them then, where it kept that; else they are worked out from
 * the Profile's history at `since`, when it began. Undefined where the
 * Library no longer has the version.
 */
export async function draftOver(db: Prisma.TransactionClient, startedFromId: string, since: Date, startedText?: unknown): Promise<DraftOver | undefined> {
  const [started] = await db.$queryRaw<{ id: string; number: number | null; bundled: boolean; profileId: string | null; currentId: string | null }[]>`
    SELECT s.id, s.version_number AS number, s.bundled, s.library_profile_id::text AS "profileId", l.current_version_id AS "currentId"
    FROM profiles s LEFT JOIN library_profiles l ON l.id = s.library_profile_id WHERE s.id = ${startedFromId}`;
  if (!started) return undefined;
  const versions = await db.$queryRaw<{ id: string; number: number | null; content: unknown; joinedAt: Date }[]>`
    SELECT id, version_number AS number, content, created_at AS "joinedAt" FROM profiles
    WHERE ${started.profileId === null ? Prisma.sql`id = ${startedFromId}` : Prisma.sql`library_profile_id = ${started.profileId}::uuid`}
    ORDER BY version_number NULLS LAST, id`;
  // A current version that is not the Profile's own, until the server puts it right, reads as its latest, as `ProfilesService.addressed` reads it.
  const current = versions.find((version) => version.id === started.currentId) ?? versions[versions.length - 1]!;
  const now = profileTextOf((current.content as { profile?: unknown } | null)?.profile);
  return {
    profileId: started.profileId,
    bundled: started.bundled,
    startedFrom: { id: started.id, number: started.number },
    current: { id: current.id, number: current.number, joinedAt: current.joinedAt },
    versions: versions.map(({ id, number }) => ({ id, number })),
    now,
    baseline:
      keptText(startedText) ??
      (await textWhenStarted(
        db,
        startedFromId,
        versions.map((version) => version.id),
        since,
        now,
      )),
  };
}

/** A Draft's `startedText`, where it kept one: the Profile's title, author and notes as it began. */
function keptText(startedText: unknown): ProfileText | undefined {
  if (typeof startedText !== "object" || startedText === null) return undefined;
  const kept = startedText as Record<string, unknown>;
  return PROFILE_TEXT_FIELDS.every((field) => typeof kept[field] === "string") ? (Object.fromEntries(PROFILE_TEXT_FIELDS.map((field) => [field, kept[field]])) as ProfileText) : undefined;
}

/** Which of a Profile's title, author and notes a Draft's profile changes from `from`, in `PROFILE_TEXT_FIELDS` order: the title compared trimmed, as an edit of it is saved. */
export function textChangesOf(profile: Profile, from: ProfileText): ProfileTextField[] {
  const now = profileTextOf(profile);
  return PROFILE_TEXT_FIELDS.filter((field) => (field === "title" ? now.title.trim() !== from.title.trim() : now[field] !== from[field]));
}

/**
 * A Profile's title, author and notes as they were at `since`, from the
 * history of its versions (ADR-0020), which each hold them while current:
 * each field edited since takes the value the latest edit taken in by then
 * set, and any other keeps `now`, its value as it stands. So does one the
 * history sets no value of by then, as a Profile older than its history.
 *
 * The Profile is the one `startedFromId` belonged to at `since`: a version
 * an attach brought since was another Profile's until then, so its history
 * before the attach is left out, and where the attach brought
 * `startedFromId` itself, that of the versions it joined is.
 */
async function textWhenStarted(db: Prisma.TransactionClient, startedFromId: string, versionIds: readonly string[], since: Date, now: ProfileText): Promise<ProfileText> {
  const attaches = await db.$queryRaw<{ seq: bigint; joined: unknown }[]>`
    SELECT seq, fields -> ${CURRENT_FIELD} -> 'joined' AS joined FROM item_versions
    WHERE kind = 'profile' AND item_id = ANY(${[...versionIds]}::text[]) AND location_id IS NULL AND received_at > ${since}::timestamptz
      AND fields -> ${CURRENT_FIELD} ->> 'as' = 'attached'`;
  // Each version's history up to the latest attach since that brought it, or brought the version the Draft began from to it, was another Profile's.
  const otherUntil = new Map<string, bigint>();
  for (const { seq, joined } of attaches) {
    const ids = new Set(Array.isArray(joined) ? joined.filter((id): id is string => typeof id === "string") : []);
    for (const id of versionIds) {
      if (ids.has(id) === ids.has(startedFromId)) continue;
      if ((otherUntil.get(id) ?? -1n) < seq) otherUntil.set(id, seq);
    }
  }
  const versions = (
    await db.$queryRaw<{ itemId: string; seq: bigint; fields: Record<string, unknown>; later: boolean }[]>`
      SELECT item_id AS "itemId", seq, fields, received_at > ${since}::timestamptz AS later FROM item_versions
      WHERE kind = 'profile' AND item_id = ANY(${[...versionIds]}::text[]) AND location_id IS NULL AND fields ?| ${[...PROFILE_TEXT_FIELDS]}::text[]
      ORDER BY seq`
  ).filter(({ itemId, seq }) => seq > (otherUntil.get(itemId) ?? -1n));
  const then: Record<string, unknown> = {};
  for (const { fields, later } of versions) if (!later) for (const field of PROFILE_TEXT_FIELDS) if (Object.hasOwn(fields, field)) then[field] = fields[field];
  const text = profileTextOf(then);
  return Object.fromEntries(
    PROFILE_TEXT_FIELDS.map((field) => [field, Object.hasOwn(then, field) && versions.some(({ fields, later }) => later && Object.hasOwn(fields, field)) ? text[field] : now[field]]),
  ) as ProfileText;
}
