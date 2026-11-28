import type { LibraryKind } from "@decent-sync/protocol";
import type { Scope } from "../accounts/scope.js";
import type { Prisma } from "../generated/prisma/client.js";
import { type SourceView, viewSource, withSource } from "./history.service.js";
import { itemKey } from "./history.js";
import { isObject } from "./listed.js";

/**
 * When a Library item was Archived and what Archived it (#740), as every
 * kind's summary gives them: read from the first version of its history
 * that Archived it since it was last restored (ADR-0020), so nothing more is
 * stored. Both are null while it is not Archived, and where its history holds
 * no such version, as for one Archived before versions were kept.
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
 * item's id as it was given: one query for the first version of each that
 * Archived it since it was last restored, and one for those versions'
 * sources, however many items there are, and none where no item is Archived.
 * A later Archive of an item already Archived, as a Grinder's edit saves
 * though it changes nothing, is not when it was Archived. An item is left out
 * where its latest version that set `archived` did not Archive it.
 */
export async function archivedSince(db: Db, kind: LibraryKind, items: readonly { id: string; archived: boolean }[], scope: Scope): Promise<Map<string, ArchivedSince>> {
  const ids = new Map(items.filter((item) => item.archived).map((item) => [itemKey({ kind, id: item.id }).itemId, item.id]));
  if (ids.size === 0) return new Map();
  const first = await db.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT ON (v.item_id) v.id::text AS id FROM item_versions v
    WHERE v.kind = ${kind} AND v.item_id = ANY(${[...ids.keys()]}::text[]) AND v.fields -> 'archived' = 'true'::jsonb
      AND NOT EXISTS (
        SELECT 1 FROM item_versions r
        WHERE r.kind = v.kind AND r.item_id = v.item_id AND r.seq > v.seq AND r.fields ? 'archived' AND r.fields -> 'archived' <> 'true'::jsonb)
    ORDER BY v.item_id, v.seq`;
  if (first.length === 0) return new Map();
  const versions = await db.itemVersion.findMany({ where: { id: { in: first.map((version) => version.id) } }, include: withSource });
  return new Map(
    versions.flatMap((version): [string, ArchivedSince][] => {
      const id = ids.get(version.itemId);
      if (id === undefined || !isObject(version.fields) || version.fields.archived !== true) return [];
      return [[id, { archivedAt: version.editedAt.toISOString(), archivedBy: viewSource(version, scope) }]];
    }),
  );
}
