import { Prisma } from "../generated/prisma/client.js";
import { type LocationView, viewLocation } from "../locations/locations.service.js";
import { isObject } from "./listed.js";

// The Recipes that still name an item (#739): what the confirmation before
// Archive lists, as Archiving leaves each naming something offered nowhere.
// A Bean Batch's read gives more of each (`BatchRecipe`) and a Profile's are
// read with the Machines that have them loaded (`RecipesService.namingProfile`).

/** A Recipe that names an item, as the item's read gives it. */
export interface NamingRecipe {
  id: string;
  /** Its name, from its content; null where its content has none. */
  name: string | null;
  /** The Location it belongs to, if it still exists. */
  location: LocationView | null;
  /** Its Recipe Slot at its Location, or null for none. */
  slot: number | null;
}

/** The kinds whose read gives the Recipes naming one, beside a Bean Batch and a Profile, which give their own. */
export type NamedKind = "bean" | "grinder" | "basket" | "tool";

/** Whether a row of `recipes` names the item, by the key of its content that names one of the kind; a Bean also by any of its batches. */
function namesSql(kind: NamedKind, id: string): Prisma.Sql {
  const lower = id.toLowerCase();
  switch (kind) {
    case "bean":
      return Prisma.sql`(
        lower(content ->> 'beanId') = ${lower}
        OR lower(content ->> 'beanBatchId') IN (SELECT id::text FROM bean_batches WHERE bean_id = ${lower}::uuid)
      )`;
    case "grinder":
      return Prisma.sql`lower(content ->> 'grinderId') = ${lower}`;
    case "basket":
      return Prisma.sql`lower(content ->> 'basketId') = ${lower}`;
    case "tool":
      return Prisma.sql`EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(content -> 'toolIds') = 'array' THEN content -> 'toolIds' ELSE '[]' END) AS tool(id)
        WHERE lower(tool.id) = ${lower}
      )`;
  }
}

/**
 * The Recipes, not Archived, whose content names the item, at any Location:
 * by their Location's name, then in slot order, then by name, ignoring
 * case, as a Bean Batch's are.
 */
export async function recipesNaming(db: Pick<Prisma.TransactionClient, "$queryRaw" | "location">, kind: NamedKind, id: string): Promise<NamingRecipe[]> {
  const rows = await db.$queryRaw<{ id: string; content: Prisma.JsonValue; locationId: string | null; slot: number | null }[]>`
    SELECT id::text AS id, content, location_id::text AS "locationId", slot
    FROM recipes WHERE ${namesSql(kind, id)} AND NOT archived`;
  const locationIds = [...new Set(rows.flatMap((row) => (row.locationId === null ? [] : [row.locationId])))];
  const places = new Map((locationIds.length === 0 ? [] : await db.location.findMany({ where: { id: { in: locationIds } } })).map((location) => [location.id, viewLocation(location)]));
  return rows
    .map((row): NamingRecipe => {
      const name = isObject(row.content) ? row.content.name : null;
      return { id: row.id, name: typeof name === "string" && name !== "" ? name : null, location: row.locationId === null ? null : (places.get(row.locationId) ?? null), slot: row.slot };
    })
    .sort((a, b) => text(a.location?.name ?? null, b.location?.name ?? null) || slots(a.slot, b.slot) || text(a.name, b.name) || a.id.localeCompare(b.id));
}

/** Ignoring case, null last. */
function text(a: string | null, b: string | null): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  return a.localeCompare(b, undefined, { sensitivity: "base" });
}

/** In slot order, those in no slot last. */
function slots(a: number | null, b: number | null): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  return a - b;
}
