import { BATCH_CODE_FIELD, type LibraryKind, beanMatchKey, equipmentMatchKey } from "@decent-sync/protocol";
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { type Scope, includesLocation } from "../accounts/scope.js";
import { Prisma } from "../generated/prisma/client.js";
import { notify } from "../notifications.js";
import { PrismaService } from "../prisma.service.js";
import { lockBeanMatching } from "./beans.js";
import { editContent, lockItems, recordJoined } from "./content-edits.js";
import { type EquipmentKind, lockMatching } from "./equipment.js";
import { grinderEdit, newGrinderProblem } from "./grinder-range.js";
import { type EditSource, type Editor, type ItemRef, accountSource, recordVersion } from "./history.js";
import { INTAKE_TRANSACTION } from "./intake.js";
import { KINDS, batchName, idSql } from "./kinds.js";
import type { BatchMoveRequest } from "./item-input.js";
import { MoveRefused, type ShownKind, addBatchAt, enterRemainingWeight, finishBatchAt, lockLocation, moveBatchBetween, showAt } from "./location-state.js";
import { refuseUnrunnableAt } from "./profile-reach.js";

// Creating and editing Beans, Bean Batches and Grinders in the management
// interface, Archiving and restoring them, and adding and finishing batches
// at Locations with their remaining weight there (ticket #87), and moving
// them between Locations, all or part of their weight (ticket #704); showing and
// hiding Profiles at Locations, and Archiving and restoring them (ticket
// #88); and showing and hiding Baskets and Tools at Locations (ticket #138),
// and creating, editing, Archiving and restoring them (ticket #139).
// A Profile's title, author and notes are edited here too (#576), outside
// the id Decaid computes from what the machine executes, so it stays the
// same Profile; a bundled Profile's are Decaid's, which it refuses to change.
// Each is an edit by the account, timed by PostgreSQL's clock (ADR-0016), made over the
// item as it stands (ADR-0020): it decides
// every field it sets whatever the times of the edits before it, and keeps
// nothing it replaces as a Lost Edit. A tablet's edit made before it that
// arrives later loses to it. Each change commits with a `NOTIFY` on
// `library_changes`, so every tablet that holds the item, or whose Location
// offers it now, is written it.
//
// Locks are taken as a tablet's edits take them, after its own: a Location's
// lock before an item's, and new or Archived Beans, Baskets and Tools under
// the lock their kind is matched under, so a tablet never links a new record
// to an item Archived at once, and two of one name are never created at once.
//
// Staff edit the Library's shared content anywhere (a Bean's, a batch's
// details, a Basket's, a Tool's and a Profile's title, author and notes) and Archive and restore items, but add
// and finish batches, set their remaining weight, create and edit Grinders,
// create Baskets and Tools, and show and hide Profiles, Baskets and Tools
// only at their own Locations, as a Grinder belongs to one. They move a
// batch between two Locations when either is theirs.

/** A batch at a Location as a request sets it: whether it is there, and its remaining weight there, null to clear it. */
export interface BatchPlacement {
  atLocation?: boolean;
  remainingWeight?: number | null;
}

@Injectable()
export class LibraryEditsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Creates a Bean with the content, offered nowhere until one of its
   * batches is added somewhere. 409, naming the Bean, if the Library has
   * one of the same roaster and name already, Archived or not: a Bean is
   * identified by them.
   */
  async createBean(content: Record<string, unknown>, editor: Editor): Promise<string> {
    return this.prisma.$transaction(async (tx) => {
      await lockBeanMatching(tx);
      const matchKey = beanMatchKey(String(content.roaster), String(content.name));
      const existing = await tx.bean.findFirst({ where: { matchKey }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, content: true } });
      if (existing) {
        const named = existing.content as { roaster?: unknown; name?: unknown };
        throw new ConflictException({
          statusCode: 409,
          error: "Conflict",
          message: "The Library has a Bean of this roaster and name already",
          existing: { id: existing.id, roaster: typeof named.roaster === "string" ? named.roaster : null, name: typeof named.name === "string" ? named.name : null },
        });
      }
      const created = await tx.bean.create({ data: { content: content as Prisma.InputJsonObject, matchKey }, select: { id: true } });
      await recordJoined(tx, { kind: "bean", id: created.id }, content, await editTime(tx), accountSource(editor));
      return created.id;
    }, INTAKE_TRANSACTION);
  }

  /** Edits a Bean's content, anywhere. */
  async editBean(id: string, values: Record<string, unknown>, editor: Editor): Promise<void> {
    await this.editShared({ kind: "bean", id }, values, editor, null);
  }

  /** Archives a Bean, so it and its batches are offered nowhere, or restores it, offered where it was. */
  async archiveBean(id: string, archived: boolean, editor: Editor): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockBeanMatching(tx);
      await lockItems(tx, "bean", [id]);
      const changed = await tx.bean.updateMany({ where: { id, archived: !archived }, data: { archived } });
      if (changed.count === 0) return void (await found(tx, "bean", id));
      await recordVersion(tx, { kind: "bean", id }, null, { archived }, accountSource(editor), await editTime(tx));
      await notify(tx, "library_changes", id);
    }, INTAKE_TRANSACTION);
  }

  /**
   * Creates a batch of the Bean, added at the Location a request names
   * (`readNewBatch` takes exactly one),
   * with the weight its count starts from there if it has one. 404 if there is no such
   * Bean or Location, 409 if the Bean is Archived, 403 for Staff at a
   * Location they do not work at. 409, naming the batch, if another batch
   * that is not Archived holds its Batch Code (`refuseTakenCode`).
   */
  async createBatch(
    beanId: string,
    content: Record<string, unknown>,
    at: readonly { locationId: string; remainingWeight?: number | null }[],
    editor: Editor,
    scope: Scope,
  ): Promise<string> {
    for (const here of at) if (!includesLocation(scope, here.locationId)) throw staffElsewhere("add a batch");
    const code = content[BATCH_CODE_FIELD];
    return this.keepingCodesApart(() => code, null, () => this.prisma.$transaction(async (tx) => {
      const places = [...at].sort((a, b) => a.locationId.localeCompare(b.locationId));
      await this.checkLocations(tx, places.map((here) => here.locationId));
      for (const here of places) await lockLocation(tx, here.locationId);
      // Under its row lock, so it is neither Archived nor hard-deleted until the batch is created.
      const [bean] = await tx.$queryRaw<{ archived: boolean }[]>`SELECT archived FROM beans WHERE id = ${beanId}::uuid FOR SHARE`;
      if (!bean) throw new NotFoundException("No such Bean");
      if (bean.archived) throw new ConflictException("This Bean is Archived: restore it before adding a batch of it");
      await refuseTakenCode(tx, code, null);
      const created = await tx.beanBatch.create({ data: { beanId, content: content as Prisma.InputJsonObject }, select: { id: true } });
      const source = accountSource(editor);
      const when = await editTime(tx);
      await recordJoined(tx, { kind: "beanBatch", id: created.id }, content, when, source);
      for (const here of places) await place(tx, created.id, here.locationId, { atLocation: true, remainingWeight: here.remainingWeight }, when, source);
      if (places.length > 0) await notify(tx, "library_changes", created.id);
      return created.id;
    }, INTAKE_TRANSACTION));
  }

  /**
   * Edits a batch's details, anywhere: its content, not its state at any
   * Location. 409, naming the batch, for a Batch Code another batch that is
   * not Archived holds, unless this one is Archived, whose code is free for
   * others (`refuseTakenCode`).
   */
  async editBatch(id: string, values: Record<string, unknown>, editor: Editor): Promise<void> {
    const code = values[BATCH_CODE_FIELD];
    await this.keepingCodesApart(() => code, id, () =>
      this.editShared({ kind: "beanBatch", id }, values, editor, null, async (_content, _row, tx) => {
        if (typeof code === "string") {
          const [batch] = await tx.$queryRaw<{ archived: boolean }[]>`SELECT archived FROM bean_batches WHERE id = ${id}::uuid`;
          if (batch && !batch.archived) await refuseTakenCode(tx, code, id);
        }
        return values;
      }),
    );
  }

  /**
   * Archives a batch, so it is offered nowhere and its Batch Code is free for
   * another batch, or restores it, at the Locations it is at. 409, naming the
   * batch, for restoring one whose Batch Code another batch has taken since
   * (`refuseTakenCode`).
   */
  async archiveBatch(id: string, archived: boolean, editor: Editor): Promise<void> {
    /** The code a batch restored takes back, read under its row lock. */
    let code: unknown;
    await this.keepingCodesApart(() => code, id, () => this.prisma.$transaction(async (tx) => {
      await lockItems(tx, "beanBatch", [id]);
      if (!archived) {
        const [batch] = await tx.$queryRaw<{ code: string | null }[]>`
          SELECT content ->> ${BATCH_CODE_FIELD}::text AS code FROM bean_batches WHERE id = ${id}::uuid AND archived`;
        code = batch?.code ?? undefined;
        await refuseTakenCode(tx, code, id);
      }
      const changed = await tx.beanBatch.updateMany({ where: { id, archived: !archived }, data: { archived } });
      if (changed.count === 0) return void (await found(tx, "beanBatch", id));
      await recordVersion(tx, { kind: "beanBatch", id }, null, { archived }, accountSource(editor), await editTime(tx));
      await notify(tx, "library_changes", id);
    }, INTAKE_TRANSACTION));
  }

  /**
   * Makes a change that gives the batch `except`, or a new one, a Batch Code
   * (`code`, read once the change has failed, as a restore learns its batch's
   * only under its lock), refusing it as `refuseTakenCode` does where the
   * database refused it: the index that keeps a code to one batch not
   * Archived (BATCH_CODE_INDEX) decides between two changes made at once,
   * through any instance, which the check before the write, made by each
   * before the other commits, lets through. The one that waited on the
   * other's index entry fails once it commits, and is answered here, outside
   * its transaction, naming the batch that got the code.
   */
  private async keepingCodesApart<T>(code: () => unknown, except: string | null, change: () => Promise<T>): Promise<T> {
    try {
      return await change();
    } catch (error) {
      const taken = code();
      if (typeof taken !== "string" || !violatesBatchCodeIndex(error)) throw error;
      await refuseTakenCode(this.prisma, taken, except);
      // Whoever held it let go of it meanwhile.
      throw new ConflictException(`Another Bean Batch held the Batch Code ${taken} as this was saved: try again`);
    }
  }

  /**
   * Adds the batch at the Location or finishes it there, and enters its
   * remaining weight there, each an edit of the Location's state of it: a
   * weight of zero finishes it there, and null leaves it untracked. 404
   * if there is no such batch or Location, 403 for Staff elsewhere, 409 for
   * a remaining weight where the batch is not and is not added.
   */
  async placeBatch(id: string, locationId: string, placement: BatchPlacement, editor: Editor, scope: Scope): Promise<void> {
    if (!includesLocation(scope, locationId)) throw staffElsewhere("change where a batch is");
    await this.prisma.$transaction(async (tx) => {
      await this.checkLocations(tx, [locationId]);
      await lockLocation(tx, locationId);
      // Under its key's lock, so it is not hard-deleted until its state here changes.
      const batch = await tx.$queryRaw<unknown[]>`SELECT 1 FROM bean_batches WHERE id = ${id}::uuid FOR KEY SHARE`;
      if (batch.length === 0) throw notFound("beanBatch");
      const [here] = await tx.$queryRaw<{ at: boolean }[]>`
        SELECT added_at IS NOT NULL AND finished_at IS NULL AS at FROM batch_locations WHERE batch_id = ${id}::uuid AND location_id = ${locationId}::uuid`;
      if (placement.remainingWeight !== undefined && (placement.atLocation ?? here?.at ?? false) === false) {
        throw new ConflictException("The batch is not at this Location: add it here to set its remaining weight");
      }
      await place(tx, id, locationId, placement, await editTime(tx), accountSource(editor));
      await notify(tx, "library_changes", locationId);
    }, INTAKE_TRANSACTION);
  }

  /**
   * Moves the batch from one Location it is at to another, all of it or part
   * of its weight (ADR-0037, `moveBatchBetween`): one change, under both
   * Locations' locks, taken in id order, so two moves at once are made one
   * after the other, through any
   * instance, the second over what the first left. Staff move it when the
   * Location it leaves or the one it joins is theirs, so whoever sends it or
   * receives it can record it: 403 where neither is. 404 if there is no such
   * batch or Location, and 409, saying why, for a move its state refuses: one
   * from a Location it is not at, an amount equal to or above what is there,
   * an amount or some where that does not apply.
   */
  async moveBatch(id: string, move: BatchMoveRequest, editor: Editor, scope: Scope): Promise<void> {
    const { fromLocationId, toLocationId, amount } = move;
    if (!includesLocation(scope, fromLocationId) && !includesLocation(scope, toLocationId)) {
      throw new ForbiddenException("Staff move a batch only from or to a Location they work at");
    }
    await this.prisma.$transaction(async (tx) => {
      const locationIds = [fromLocationId, toLocationId].sort((a, b) => a.localeCompare(b));
      await this.checkLocations(tx, locationIds);
      for (const locationId of locationIds) await lockLocation(tx, locationId);
      // Under its key's lock, so it is not hard-deleted until its state at both changes.
      const batch = await tx.$queryRaw<unknown[]>`SELECT 1 FROM bean_batches WHERE id = ${id}::uuid FOR KEY SHARE`;
      if (batch.length === 0) throw notFound("beanBatch");
      try {
        await moveBatchBetween(tx, id, fromLocationId, toLocationId, amount, await editTime(tx), accountSource(editor));
      } catch (error) {
        if (error instanceof MoveRefused) throw new ConflictException(error.message);
        throw error;
      }
      await notify(tx, "library_changes", id);
    }, INTAKE_TRANSACTION);
  }

  /** Creates a Grinder belonging to the Location. 404 if there is no such Location, 403 for Staff elsewhere. */
  async createGrinder(locationId: string, content: Record<string, unknown>, editor: Editor, scope: Scope): Promise<string> {
    if (!includesLocation(scope, locationId)) throw staffElsewhere("create a Grinder");
    const problem = newGrinderProblem(content);
    if (problem !== null) throw new BadRequestException(problem);
    return this.prisma.$transaction(async (tx) => {
      await this.checkLocations(tx, [locationId]);
      await lockLocation(tx, locationId);
      const created = await tx.grinder.create({ data: { content: content as Prisma.InputJsonObject, locationId }, select: { id: true } });
      await recordJoined(tx, { kind: "grinder", id: created.id }, { ...content, archived: false }, await editTime(tx), accountSource(editor));
      await notify(tx, "library_changes", locationId);
      return created.id;
    }, INTAKE_TRANSACTION);
  }

  /**
   * Edits a Grinder's content: Staff only at the Location it belongs to. 400
   * for an edit that would leave a lowest above a highest, or a range or
   * default of its setting on a Grinder with named positions, judged over its
   * content under its row lock; one that gives it named positions clears
   * them (`grinderEdit`).
   */
  async editGrinder(id: string, values: Record<string, unknown>, editor: Editor, scope: Scope): Promise<void> {
    await this.editShared({ kind: "grinder", id }, values, editor, scope, (content) => {
      const edit = grinderEdit(content, values);
      if ("problem" in edit) throw new BadRequestException(edit.problem);
      return edit.values;
    });
  }

  /** Archives a Grinder, so it is offered nowhere, or restores it, at its Location: Staff anywhere. */
  async archiveGrinder(id: string, archived: boolean, editor: Editor): Promise<void> {
    await this.editShared({ kind: "grinder", id }, { archived }, editor, null);
  }

  /**
   * Shows or hides the Profile at the Location, an edit of the Location's
   * state of it, as having seen every decision made there before it. An
   * Archived Profile is shown nowhere, but keeps each Location's state of
   * it, so restoring it shows it again where it is shown. 404 if there is
   * no such Profile or Location, 403 for Staff elsewhere, and 409 for
   * showing it where a Machine can't run its values (`refuseUnrunnableAt`).
   */
  async showProfile(id: string, locationId: string, shown: boolean, editor: Editor, scope: Scope): Promise<string> {
    return this.show("profile", id, locationId, shown, editor, scope);
  }

  /**
   * Shows a Basket or Tool at a Location, or hides it there, as a Profile is
   * (ADR-0008): showing it there writes it to the Location's tablets, or
   * unarchives it on their lists, and hiding it archives a Basket on their
   * lists and removes a Tool, which DYE2 cannot archive, and changes no
   * other Location's. Staff only at their own Locations.
   */
  async showEquipment(kind: "basket" | "tool", id: string, locationId: string, shown: boolean, editor: Editor, scope: Scope): Promise<void> {
    await this.show(kind, id, locationId, shown, editor, scope);
  }

  /**
   * Creates a Basket or Tool with the content, shown at the Location only,
   * as one entered on a tablet there is (ADR-0008). 404 if there is no such
   * Location, 403 for Staff elsewhere, and 409, naming the item and whether
   * it is Archived, if the Library has one of the kind of the same name
   * already, as a Bean is refused: one not Archived is the item a tablet's
   * record of that name would be (ADR-0018), and one Archived is restored
   * rather than duplicated, but only where none of the name is current: the
   * one named is the one a tablet's record would be linked to, if any.
   * Decided under the lock the
   * kind's new records are matched under, so two are never created at once,
   * through any instance, nor one beside a tablet's new record.
   */
  async createEquipment(kind: EquipmentKind, locationId: string, content: Record<string, unknown>, editor: Editor, scope: Scope): Promise<string> {
    const description = KINDS[kind];
    if (!includesLocation(scope, locationId)) throw staffElsewhere(`create a ${description.name}`);
    return this.prisma.$transaction(async (tx) => {
      await lockMatching(tx, kind);
      await this.checkLocations(tx, [locationId]);
      await lockLocation(tx, locationId);
      const matchKey = equipmentMatchKey(String(content.name));
      const [existing] = await tx.$queryRaw<{ id: string; content: unknown; archived: boolean }[]>`
        SELECT id::text AS id, content, archived FROM ${Prisma.raw(description.table)} WHERE match_key = ${matchKey} ORDER BY archived, created_at, id LIMIT 1`;
      if (existing) {
        const name = (existing.content as { name?: unknown } | null)?.name;
        throw new ConflictException({
          statusCode: 409,
          error: "Conflict",
          message: `The Library has a ${description.name} of this name already`,
          existing: { id: existing.id, name: typeof name === "string" ? name : null, archived: existing.archived },
        });
      }
      const [created] = await tx.$queryRaw<[{ id: string }]>`
        INSERT INTO ${Prisma.raw(description.table)} (id, content, match_key, created_location_id)
        VALUES (gen_random_uuid(), ${JSON.stringify(content)}::jsonb, ${matchKey}, ${locationId}::uuid)
        RETURNING id::text AS id`;
      const source = accountSource(editor);
      const when = await editTime(tx);
      await recordJoined(tx, { kind, id: created.id }, content, when, source);
      const [{ seenAt }] = await tx.$queryRaw<[{ seenAt: Date }]>`SELECT clock_timestamp() AS "seenAt"`;
      await showAt(tx, kind, created.id, locationId, source, true, when, seenAt);
      await notify(tx, "library_changes", locationId);
      return created.id;
    }, INTAKE_TRANSACTION);
  }

  /** Edits a Basket's or Tool's content, anywhere. */
  async editEquipment(kind: EquipmentKind, id: string, values: Record<string, unknown>, editor: Editor): Promise<void> {
    await this.editShared({ kind, id }, values, editor, null);
  }

  /**
   * Archives a Basket or Tool, so it is shown nowhere and removed from every
   * tablet's list, or restores it, written again where it is shown: anywhere,
   * Staff too. Under the lock its kind is matched under, so a tablet never
   * links a new record to one Archived at once.
   */
  async archiveEquipment(kind: EquipmentKind, id: string, archived: boolean, editor: Editor): Promise<void> {
    const description = KINDS[kind];
    await this.prisma.$transaction(async (tx) => {
      await lockMatching(tx, kind);
      await lockItems(tx, kind, [id]);
      const changed = await tx.$executeRaw`
        UPDATE ${Prisma.raw(description.table)} SET archived = ${archived} WHERE id = ${id}::uuid AND archived = ${!archived}`;
      if (changed === 0) return void (await found(tx, kind, id));
      await recordVersion(tx, { kind, id }, null, { archived }, accountSource(editor), await editTime(tx));
      await notify(tx, "library_changes", id);
    }, INTAKE_TRANSACTION);
  }

  /** Shows or hides an item of a kind shown per Location, as the account's edit of the Location's state, having seen every decision made there before it. */
  private async show(kind: ShownKind, named: string, locationId: string, shown: boolean, editor: Editor, scope: Scope): Promise<string> {
    const description = KINDS[kind];
    if (!includesLocation(scope, locationId)) throw staffElsewhere(`show or hide a ${description.name}`);
    return this.prisma.$transaction(async (tx) => {
      await this.checkLocations(tx, [locationId]);
      await lockLocation(tx, locationId);
      // Whether a Profile is shown is its current version's state (ADR-0038), read under the Location's lock, which a change of the current version holds every one of: so never an earlier version's.
      const id = kind === "profile" ? await currentVersionOf(tx, named) : named;
      // Under its key's lock, so it is not hard-deleted until its state here changes.
      const item = await tx.$queryRaw<unknown[]>`SELECT 1 FROM ${Prisma.raw(description.table)} WHERE id = ${idSql(description, id)} FOR KEY SHARE`;
      if (item.length === 0) throw notFound(kind);
      // A Profile reaches only the Machines that can run it (#588).
      if (kind === "profile" && shown) await refuseUnrunnableAt(tx, id, locationId);
      const [{ seenAt }] = await tx.$queryRaw<[{ seenAt: Date }]>`SELECT clock_timestamp() AS "seenAt"`;
      await showAt(tx, kind, id, locationId, accountSource(editor), shown, await editTime(tx), seenAt);
      await notify(tx, "library_changes", locationId);
      return id;
    }, INTAKE_TRANSACTION);
  }

  /**
   * Edits a Profile's title, author and notes, anywhere, as a Bean's content
   * is edited: merged per field (ADR-0020), and written to every tablet that
   * holds it as a tablet's edit of them is. 409 for one of Decaid's bundled
   * Profiles, whose title, author and notes Decaid refuses to change, and
   * for a title another Profile the Library has, Archived ones too, as
   * tablets keep their records hidden, compared as Streamline compares
   * titles (`sameTitle`): Streamline finds the tablet's record of the
   * Workflow's profile, and of the profile it loads at wake, by its title,
   * so would take either for the other. Judged under PROFILE_TITLE_LOCK,
   * taken after the Profile's row lock, so two edits never both take a
   * title. Within a transaction the caller holds where given, as publishing
   * a Draft that changes only these edits its Profile (#667), and then made
   * over the Profile as it was at `seenAt`, when the Draft began, so an edit
   * of the same field made since is kept as a Lost Edit where it gives way.
   * Otherwise the version named is its Profile's current version as the
   * caller read it, and the edit is made on the one that took its place
   * where it was replaced meanwhile (`asCurrent`). Answers the version edited.
   */
  async editProfile(named: string, values: Record<string, unknown>, editor: Editor, within?: { tx: Prisma.TransactionClient; seenAt: Date }): Promise<string> {
    if (within) {
      await this.editProfileVersion(named, values, editor, within);
      return named;
    }
    return asCurrent(named, (id) => this.editProfileVersion(id, values, editor));
  }

  /** `editProfile` of the version `id`, which, outside a caller's transaction, is refused with `NotCurrent` unless it is its Profile's current version once its row is locked. */
  private async editProfileVersion(id: string, values: Record<string, unknown>, editor: Editor, within?: { tx: Prisma.TransactionClient; seenAt: Date }): Promise<void> {
    await this.editShared({ kind: "profile", id }, values, editor, null, async (content, row, tx) => {
      if (!within) await refuseUnlessCurrent(tx, id);
      if (row.bundled) throw new ConflictException(BUNDLED_PROFILE_TEXT);
      const title = values.title;
      // A title kept as it is, as an assistant may send with other fields, takes nothing from another Profile.
      if (typeof title === "string" && !(typeof content.title === "string" && sameTitle(content.title, title))) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PROFILE_TITLE_LOCK}::bigint)`;
        // The Profile's own earlier versions keep the title each had (ADR-0038), which is this Profile's to take again. A row
        // not placed yet has none, and every other row is checked, placed or not.
        const others = await tx.$queryRaw<{ title: string | null }[]>`
          SELECT other.content -> 'profile' ->> 'title' AS title FROM profiles other, profiles edited
          WHERE edited.id = ${id} AND other.id <> edited.id
            AND (edited.library_profile_id IS NULL OR other.library_profile_id IS DISTINCT FROM edited.library_profile_id)`;
        const other = others.find((profile) => profile.title !== null && sameTitle(profile.title, title));
        if (other) throw new ConflictException(`A Profile in the Library is titled "${other.title}" already`);
      }
      return values;
    }, within);
  }

  /**
   * Archives a Profile, so it is shown nowhere and hidden on every tablet
   * that holds it, or restores it, shown again where it is shown: anywhere,
   * Staff too. Only the management interface Archives a Profile (ADR-0019).
   * Made on its Profile's current version, as `editProfile` is: answers it.
   */
  async archiveProfile(named: string, archived: boolean, editor: Editor): Promise<string> {
    return asCurrent(named, (id) => this.archiveProfileVersion(id, archived, editor));
  }

  private async archiveProfileVersion(id: string, archived: boolean, editor: Editor): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockItems(tx, "profile", [id]);
      await refuseUnlessCurrent(tx, id);
      const changed = await tx.profile.updateMany({ where: { id, archived: !archived }, data: { archived } });
      if (changed.count === 0) {
        if ((await tx.profile.count({ where: { id } })) === 0) throw notFound("profile");
        return;
      }
      await recordVersion(tx, { kind: "profile", id }, null, { archived }, accountSource(editor), await editTime(tx));
      await notify(tx, "library_changes", id);
    }, INTAKE_TRANSACTION);
  }

  /**
   * Merges an edit of the item's content, a Grinder's Archived state
   * included, made over it as it stands, under its row lock, after its
   * Location's for a Grinder, whose Archived state changes only under it.
   * With a scope, Staff edit a Grinder only at its own Location. With
   * `over`, the edit is what it returns for the item's content as it stands,
   * and its row, read under that lock, or is refused as it throws. Within
   * `within` where given, a transaction the caller holds, else its own; made
   * over the item as it was at its `seenAt`, else as it stands.
   */
  private async editShared(
    item: ItemRef,
    values: Record<string, unknown>,
    editor: Editor,
    scope: Scope | null,
    over?: (content: Record<string, unknown>, row: ItemRow, tx: Prisma.TransactionClient) => Record<string, unknown> | Promise<Record<string, unknown>>,
    within?: { tx: Prisma.TransactionClient; seenAt: Date },
  ): Promise<void> {
    const description = KINDS[item.kind];
    const edit = async (tx: Prisma.TransactionClient) => {
      if (description.belongsToLocation) {
        const [owned] = await tx.$queryRaw<{ locationId: string | null }[]>`
          SELECT location_id AS "locationId" FROM ${Prisma.raw(description.table)} WHERE id = ${idSql(description, item.id)}`;
        if (!owned) throw notFound(item.kind);
        if (scope !== null && !includesLocation(scope, owned.locationId)) throw staffElsewhere(`edit a ${description.name}`);
        // The Location an item belongs to never changes.
        if (owned.locationId !== null) await lockLocation(tx, owned.locationId);
      }
      await lockItems(tx, item.kind, [item.id]);
      const row = await found(tx, item.kind, item.id);
      const edit = over ? await over(description.values(row.content), row, tx) : values;
      const edited = await editContent(tx, item, { values: edit, at: await editTime(tx), seenAt: within?.seenAt ?? "everything" }, accountSource(editor));
      if (edited.writesDue) await notify(tx, "library_changes", item.id);
    };
    if (within) await edit(within.tx);
    else await this.prisma.$transaction(edit, INTAKE_TRANSACTION);
  }

  /** 404 unless every Location exists. */
  private async checkLocations(tx: Prisma.TransactionClient, locationIds: readonly string[]): Promise<void> {
    const ids = [...new Set(locationIds)];
    if (ids.length !== locationIds.length) throw new BadRequestException("Name each Location once");
    if ((await tx.location.count({ where: { id: { in: ids } } })) !== ids.length) throw new NotFoundException("No such Location");
  }
}

/**
 * Adds or finishes the batch at the Location, and enters its remaining
 * weight there, as the account's edits of the Location's state, under its
 * lock, having seen every decision made there before them. A weight of zero
 * entered where the batch is finishes it there.
 */
async function place(tx: Prisma.TransactionClient, batchId: string, locationId: string, placement: BatchPlacement, at: Date, source: EditSource): Promise<void> {
  const [{ seenAt }] = await tx.$queryRaw<[{ seenAt: Date }]>`SELECT clock_timestamp() AS "seenAt"`;
  if (placement.atLocation !== undefined) await (placement.atLocation ? addBatchAt : finishBatchAt)(tx, batchId, locationId, at, seenAt, source);
  if (placement.remainingWeight !== undefined) {
    const [here] = await tx.$queryRaw<{ weight: number | null }[]>`
      SELECT remaining_weight AS weight FROM batch_locations WHERE batch_id = ${batchId}::uuid AND location_id = ${locationId}::uuid`;
    // A weight of zero finishes the batch here, as Finish here does (ADR-0037).
    await enterRemainingWeight(tx, batchId, locationId, { value: placement.remainingWeight, had: here?.weight ?? null }, at, source, { seenAt });
  }
}

/** The unique index that keeps a Batch Code to one batch that is not Archived (migration `20261125000000_batch_codes`). */
const BATCH_CODE_INDEX = "bean_batches_batch_code_key";

/**
 * Refuses a Batch Code another batch that is not Archived holds, compared
 * ignoring case and the spaces around it, exactly as BATCH_CODE_INDEX
 * compares them, so the two never disagree: 409, with a message naming that
 * batch and its id, and the batch as `existing`, with its Bean's name and
 * its roast date (#732), so the management interface links to it and names
 * it as it names any batch. `except` is the batch taking the code, which may
 * hold it already. Nothing for a value that is no code, as one being
 * cleared.
 */
async function refuseTakenCode(db: Pick<Prisma.TransactionClient, "$queryRaw">, code: unknown, except: string | null): Promise<void> {
  if (typeof code !== "string") return;
  const [holder] = await db.$queryRaw<{ id: string; content: unknown; beanContent: unknown }[]>`
    SELECT batch.id::text AS id, batch.content, bean.content AS "beanContent"
    FROM bean_batches AS batch JOIN beans AS bean ON bean.id = batch.bean_id
    WHERE NOT batch.archived AND lower(btrim(batch.content ->> 'batchCode')) = lower(btrim(${code}::text))
      AND (${except}::uuid IS NULL OR batch.id <> ${except}::uuid)
    LIMIT 1`;
  if (!holder) return;
  const held = (holder.content as { batchCode?: unknown } | null)?.batchCode;
  const batchCode = typeof held === "string" ? held : code;
  const name = batchName(holder.content, holder.beanContent) ?? "an unnamed Bean Batch";
  throw new ConflictException({
    statusCode: 409,
    error: "Conflict",
    // Its name gives its code, as the holder spells it.
    message: `Another Bean Batch that is not Archived holds this Batch Code: ${name} (id ${holder.id})`,
    existing: { id: holder.id, name, batchCode, bean: { name: nameOf(holder.beanContent) }, roastDate: roastDateOf(holder.content) },
  });
}

/** A Bean's name, from its content; null for none. */
function nameOf(beanContent: unknown): string | null {
  const name = (beanContent as { name?: unknown } | null)?.name;
  return typeof name === "string" && name !== "" ? name : null;
}

/** A batch's roast date as Decaid recorded it, from its content; null for none. */
function roastDateOf(content: unknown): string | null {
  const roastDate = (content as { roastDate?: unknown } | null)?.roastDate;
  return typeof roastDate === "string" ? roastDate : null;
}

/** Whether a change failed on BATCH_CODE_INDEX: Prisma's unique violation (P2002) from its own writes, or PostgreSQL's (23505) from a raw one, naming the index. */
function violatesBatchCodeIndex(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  return `${error.message} ${JSON.stringify(error.meta ?? {})}`.includes(BATCH_CODE_INDEX);
}

/** The version an edit of a Profile's current version locked is no longer current, as a change of the current version committed while it waited for its row: the edit is made again on `current`. */
class NotCurrent extends Error {
  constructor(readonly current: string) {
    super(`${current} is now the Profile's current version`);
  }
}

/**
 * Throws `NotCurrent` unless `id`, whose row the caller has locked, is its
 * Profile's current version. A change of the current version holds the row
 * of the version it replaces until it commits (`makeCurrent`), so one read
 * under that lock is what it left.
 */
async function refuseUnlessCurrent(tx: Prisma.TransactionClient, id: string): Promise<void> {
  const current = await currentVersionOf(tx, id);
  if (current !== id) throw new NotCurrent(current);
}

/**
 * Makes an edit of a Profile's current version, `named` as the caller read
 * it, again on the one that took its place where it was replaced while the
 * edit waited for its row (`NotCurrent`), so a publish, return or attach
 * meanwhile never leaves it on an earlier version. Answers the version
 * edited.
 */
async function asCurrent(named: string, edit: (id: string) => Promise<void>): Promise<string> {
  let id = named;
  for (let attempt = 0; ; attempt++) {
    try {
      await edit(id);
      return id;
    } catch (error) {
      if (!(error instanceof NotCurrent) || attempt >= 4) throw error;
      id = error.current;
    }
  }
}

/** Decaid's id of the current version of the Profile a version belongs to: the version itself where it is in no Profile yet, or its Profile's current version is not that Profile's own. */
async function currentVersionOf(tx: Prisma.TransactionClient, versionId: string): Promise<string> {
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    SELECT c.id FROM profiles p JOIN library_profiles l ON l.id = p.library_profile_id JOIN profiles c ON c.id = l.current_version_id AND c.library_profile_id = l.id
    WHERE p.id = ${versionId}`;
  return row?.id ?? versionId;
}

/** When an edit made now is timed: PostgreSQL's clock (ADR-0016), to the millisecond it keeps. */
export async function editTime(tx: Prisma.TransactionClient): Promise<Date> {
  const [{ at }] = await tx.$queryRaw<[{ at: Date }]>`SELECT now()::timestamptz(3) AS at`;
  return at;
}

function notFound(kind: LibraryKind): NotFoundException {
  return new NotFoundException(`No such ${KINDS[kind].name}`);
}

/** What an edit of an item reads of its row: its content, and whether it is one of Decaid's bundled Profiles, false for any other kind. */
interface ItemRow {
  content: Record<string, unknown>;
  bundled: boolean;
}

/** The item's row, read under its row lock where the caller holds it; 404 unless the Library has the item. */
async function found(tx: Prisma.TransactionClient, kind: LibraryKind, id: string): Promise<ItemRow> {
  const description = KINDS[kind];
  const bundled = kind === "profile" ? Prisma.sql`bundled` : Prisma.sql`false`;
  const [row] = await tx.$queryRaw<{ content: unknown; bundled: boolean }[]>`
    SELECT content, ${bundled} AS bundled FROM ${Prisma.raw(description.table)} WHERE id = ${idSql(description, id)}`;
  if (!row) throw notFound(kind);
  const content = typeof row.content === "object" && row.content !== null && !Array.isArray(row.content) ? (row.content as Record<string, unknown>) : {};
  return { content, bundled: row.bundled };
}

/** Taken by an edit of a Profile's title, so two edits never both take the same title (`editProfile`). */
export const PROFILE_TITLE_LOCK = 4_000_011;

/** Whether two Profile titles are one to Streamline, which finds a profile by its title trimmed and lower-cased (`resolveProfileKeyByTitle` in streamline-js:src/modules/active-profile.js, v0.2.27). */
export function sameTitle(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Why a bundled Profile's title, author and notes are not edited. */
export const BUNDLED_PROFILE_TEXT = "Decaid's bundled Profiles keep the title, author and notes Decaid gives them";

export function staffElsewhere(what: string): ForbiddenException {
  return new ForbiddenException(`Staff ${what} only at the Locations they work at`);
}
