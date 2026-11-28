import type { LibraryKind } from "@decent-sync/protocol";
import type { Scope } from "../accounts/scope.js";
import type { Prisma } from "../generated/prisma/client.js";
import { type SourceView, viewSource, withSource } from "./history.service.js";
import { itemKey } from "./history.js";
import { isObject } from "./listed.js";

/**
 * When a Library item was Archived and what Archived it (#740), as every
 * kind's summary gives them: read from the latest version of its history
 * that set `archived` (ADR-0020), so nothing more is stored. Both are null
 * while it is not Archived, and where its history holds no such version, as
 * for one Archived before versions were kept.
 */
export interface ArchivedSince {
  /** When it was Archived, by the edit's time: a tablet's by its clock. Null while it is not Archived, and where that is not known. */
  archivedAt: string | null;
  /**
   * What Archived it, as its history names the source of that change: an
   * account, in the management interface or through a Connected App, its
   * name null but to Admins, or the Machine whose tablet did. Null while it
   * is not Archived, and where that is not known.
   */
  archivedBy: SourceView | null;
}

/** An item that is not Archived, or whose Archiving is not known. */
export const NOT_ARCHIVED: ArchivedSince = { archivedAt: null, archivedBy: null };

/** Anything that reads the database: the client, or a transaction of it. */
type Db = Pick<Prisma.TransactionClient, "$queryRaw" | "itemVersion">;

/**
 * When and by what each of the kind's Archived items was Archived, by the
 * item's id as it was given: one query for the latest version of each that
 * set `archived`, and one for those versions' sources, however many items
 * there are, and none where no item is Archived. An item is left out where
 * that version did not Archive it.
 */
export async function archivedSince(db: Db, kind: LibraryKind, items: readonly { id: string; archived: boolean }[], scope: Scope): Promise<Map<string, ArchivedSince>> {
  const ids = new Map(items.filter((item) => item.archived).map((item) => [itemKey({ kind, id: item.id }).itemId, item.id]));
  if (ids.size === 0) return new Map();
  const latest = await db.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT ON (item_id) id::text AS id FROM item_versions
    WHERE kind = ${kind} AND item_id = ANY(${[...ids.keys()]}::text[]) AND fields ? 'archived'
    ORDER BY item_id, seq DESC`;
  if (latest.length === 0) return new Map();
  const versions = await db.itemVersion.findMany({ where: { id: { in: latest.map((version) => version.id) } }, include: withSource });
  return new Map(
    versions.flatMap((version): [string, ArchivedSince][] => {
      const id = ids.get(version.itemId);
      if (id === undefined || !isObject(version.fields) || version.fields.archived !== true) return [];
      return [[id, { archivedAt: version.editedAt.toISOString(), archivedBy: viewSource(version, scope) }]];
    }),
  );
}
