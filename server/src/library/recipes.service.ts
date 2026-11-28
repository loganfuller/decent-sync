import { Injectable, NotFoundException } from "@nestjs/common";
import { RECIPE_NONE_AT_ZERO, isZero, steamTimeOf } from "@decent-sync/protocol";
import type { Scope } from "../accounts/scope.js";
import { type LocationView, viewLocation } from "../locations/locations.service.js";
import { PrismaService } from "../prisma.service.js";
import { recordedText, shownDuration } from "../shots/extraction.js";
import { referenceProfileDiffers, shotListedSql, shotProfileSql } from "../shots/links.js";
import { type ArchivedSince, NOT_ARCHIVED, archivedSince } from "./archived-since.js";
import { isObject } from "./listed.js";

/** A Recipe as the REST API returns it. */
export interface RecipeView extends ArchivedSince {
  id: string;
  /** Its name, from its content; null where its content has none. */
  name: string | null;
  /** The Location it belongs to, if it still exists. */
  location: LocationView | null;
  /** Its Recipe Slot at its Location, or null for none. */
  slot: number | null;
  archived: boolean;
  /** When it joined the Library, by PostgreSQL's clock. */
  createdAt: string;
  /**
   * What it holds, in the Library's terms: `name`, `beverage`, `beanId`,
   * `beanBatchId`, `profileId`, `grinderId`, `basketId`, `toolIds` and
   * `toolAttributes` (a Tool's attributes for this Recipe, by the Tool's id),
   * `dose`, `yield`, `ratio`, `grindSetting` (a number, or text as typed),
   * `rpm`, `feedRate` (text as typed), `brewTemperature`, the steam, hot
   * water and flush settings it holds (RECIPE_SETTINGS: `steamTemperature`,
   * `steamDuration`, `steamFlow`, `steamStopTemperature`,
   * `hotWaterTemperature`, `hotWaterDuration`, `hotWaterVolume`,
   * `hotWaterFlow`, `flushTemperature`, `flushDuration` and `flushFlow`), and
   * DYE2's display modes `steamMode` and `hotWaterMode`, each left out where
   * it holds none. Its steam time as `steamTimeOf` reads it: one of 0, as
   * 1.6.2 may have taken one in, is none, and one above 255 s is 255. A
   * dose or RPM of 0, as 1.10.0 may take one in, is none too
   * (RECIPE_NONE_AT_ZERO); a grind setting of 0 is a dial position.
   */
  content: Record<string, unknown>;
  /** The items its content names, each with what the management interface names it by (`RecipeUses`). */
  uses: RecipeUses;
  /**
   * Whether it is not Archived, so on every tablet at its Location, and names
   * a Bean Batch that is not at its Location now: finished there, or
   * Archived, as a Recipe whose dial needs the next roast.
   */
  batchFinished: boolean;
  /**
   * Its Reference Shot (ADR-0029), the one Shot chosen to show how its Shots
   * should go, from any Machine or Location; null for none, as for one the
   * Shots list no longer lists, since its Pending Machine was dismissed,
   * until that hardware is adopted. A Location's list gives it too (#547),
   * for the lists of Recipes that show its duration.
   */
  referenceShot: ReferenceShotView | null;
}

/** A Recipe naming a Profile, as a Profile's page lists it: with the Machines that have it loaded now. */
export interface RecipeOnProfileView {
  recipe: RecipeView;
  /** The Machines whose Loaded Recipe it is now (ADR-0022), by name. */
  loadedOn: { id: string; name: string }[];
}

/** A Recipe's Reference Shot: what the Recipe page shows of it, and whether its Profile is another than the Recipe's. */
export interface ReferenceShotView {
  id: string;
  /** When it was pulled; null when unknown. */
  pulledAt: string | null;
  /** The Machine it is credited to; null while a Pending Machine holds it. */
  machine: { id: string; name: string } | null;
  /** Where its Machine was then; null when unknown. */
  location: LocationView | null;
  /** Its profile's title, as the Shot recorded it. */
  profileTitle: string | null;
  /** The Library's Profile it was pulled with; null where none matches it. */
  profile: { id: string; title: string | null } | null;
  targetDose: number | null;
  actualDose: number | null;
  targetYield: number | null;
  actualYield: number | null;
  /** How long its profile ran, leaving out its Preheat, in seconds, as the Shots list shows it. */
  duration: number | null;
  /** Its rating, from 0 to 10, where 0 is unrated; null where it recorded none. */
  enjoyment: number | null;
  /** Its Grinder's setting, as its Workflow recorded it; null for none. */
  grinderSetting: string | null;
  /**
   * Whether it was pulled on another Profile than the Recipe's: the Recipe
   * names a Profile, and the Shot's is another, or matches none in the
   * Library. False for a Recipe naming none.
   */
  profileDiffers: boolean;
}

/**
 * The items a Recipe's content names, by their global ids (a Profile by
 * Decaid's), each with what names it; a field naming none is null, and an
 * item the Library no longer has is named by its id alone.
 */
export interface RecipeUses {
  bean: { id: string; roaster: string | null; name: string | null } | null;
  /** Its Bean Batch, with its roast date as Decaid recorded it, its Batch Code, null where it has none, and whether it is at the Recipe's Location now, not Archived. */
  beanBatch: { id: string; roastDate: string | null; batchCode: string | null; atLocation: boolean } | null;
  profile: { id: string; title: string | null } | null;
  grinder: { id: string; model: string | null } | null;
  basket: { id: string; name: string | null } | null;
  tools: { id: string; name: string | null }[];
}

interface RecipeRow {
  id: string;
  content: unknown;
  locationId: string | null;
  slot: number | null;
  archived: boolean;
  createdAt: Date;
  referenceShotId: string | null;
}

/** A Reference Shot as read, before it is set against a Recipe's content. */
interface ReferenceShotRow {
  id: string;
  pulledAt: Date | null;
  machineId: string | null;
  machineName: string | null;
  locationId: string | null;
  locationName: string | null;
  timeZone: string | null;
  profileTitle: string | null;
  profileId: string | null;
  libraryTitle: string | null;
  targetDose: number | null;
  actualDose: number | null;
  targetYield: number | null;
  actualYield: number | null;
  duration: number | null;
  preheat: number | null;
  enjoyment: number | null;
  grinderSetting: unknown;
}

/** The Library's Recipes (ADR-0005), which Staff read as Admins do. They join it from tablets (`library/recipes.ts`). */
@Injectable()
export class RecipesService {
  constructor(private readonly prisma: PrismaService) {}

  /** The Location's Recipes, each with its Reference Shot: those in its slots, in slot order, then the rest, by name, ignoring case; 404 for no such Location. */
  async atLocation(locationId: string, scope: Scope): Promise<RecipeView[]> {
    const location = await this.prisma.location.findUnique({ where: { id: locationId } });
    if (!location) throw new NotFoundException("No such Location");
    const rows = await this.prisma.$queryRaw<RecipeRow[]>`
      SELECT id::text AS id, content, location_id::text AS "locationId", slot, archived, created_at AS "createdAt", reference_shot_id AS "referenceShotId"
      FROM recipes WHERE location_id = ${locationId}::uuid`;
    const here = viewLocation(location);
    const [uses, shots, since] = await Promise.all([this.uses(rows), this.referenceShots(rows), archivedSince(this.prisma, "recipe", rows, scope)]);
    return rows
      .map((row) => view(row, here, uses, shots, since))
      .sort((a, b) => compareSlots(a.slot, b.slot) || compareText(a.name, b.name) || a.id.localeCompare(b.id));
  }

  /** A Recipe, with its Reference Shot; 404 for none. */
  async get(id: string, scope: Scope): Promise<RecipeView> {
    const [row] = await this.prisma.$queryRaw<RecipeRow[]>`
      SELECT id::text AS id, content, location_id::text AS "locationId", slot, archived, created_at AS "createdAt", reference_shot_id AS "referenceShotId"
      FROM recipes WHERE id = ${id}::uuid`;
    if (!row) throw notFound();
    const [location, uses, shots, since] = await Promise.all([
      row.locationId === null ? null : this.prisma.location.findUnique({ where: { id: row.locationId } }),
      this.uses([row]),
      this.referenceShots([row]),
      archivedSince(this.prisma, "recipe", [row], scope),
    ]);
    return view(row, location ? viewLocation(location) : null, uses, shots, since);
  }

  /**
   * The Recipes, not Archived, whose content names one of a Profile's
   * versions (`versionIds`, ADR-0038), each with the Machines that have it
   * loaded now (ADR-0022), by name: by their Location's name, then in slot
   * order, then by name, ignoring case.
   */
  async namingProfile(versionIds: readonly string[]): Promise<RecipeOnProfileView[]> {
    const rows = await this.prisma.$queryRaw<RecipeRow[]>`
      SELECT id::text AS id, content, location_id::text AS "locationId", slot, archived, created_at AS "createdAt", reference_shot_id AS "referenceShotId"
      FROM recipes WHERE content ->> 'profileId' = ANY(${[...versionIds]}::text[]) AND NOT archived`;
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const locationIds = [...new Set(rows.flatMap((row) => (row.locationId === null ? [] : [row.locationId])))];
    const [locations, uses, shots, loaded] = await Promise.all([
      this.prisma.location.findMany({ where: { id: { in: locationIds } } }),
      this.uses(rows),
      this.referenceShots(rows),
      this.prisma.$queryRaw<{ recipeId: string; id: string; name: string }[]>`
        SELECT l.recipe_id::text AS "recipeId", m.id::text AS id, m.name
        FROM loaded_recipes l JOIN machines m ON m.id = l.machine_id
        WHERE l.recipe_id = ANY(${ids}::uuid[]) AND l.unloaded_at IS NULL`,
    ]);
    const places = new Map(locations.map((location) => [location.id, viewLocation(location)]));
    return rows
      .map((row) => ({
        recipe: view(row, row.locationId === null ? null : (places.get(row.locationId) ?? null), uses, shots, new Map()),
        loadedOn: loaded
          .filter((machine) => machine.recipeId === row.id)
          .map(({ id, name }) => ({ id, name }))
          .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
      }))
      .sort(
        (a, b) =>
          compareText(a.recipe.location?.name ?? null, b.recipe.location?.name ?? null) ||
          compareSlots(a.recipe.slot, b.recipe.slot) ||
          compareText(a.recipe.name, b.recipe.name) ||
          a.recipe.id.localeCompare(b.recipe.id),
      );
  }

  /** These Recipes' Reference Shots, by the Shot's id: those the Shots list lists. */
  private async referenceShots(rows: readonly RecipeRow[]): Promise<ReadonlyMap<string, ReferenceShotRow>> {
    const ids = [...new Set(rows.flatMap((row) => (row.referenceShotId === null ? [] : [row.referenceShotId])))];
    if (ids.length === 0) return new Map();
    const shots = await this.prisma.$queryRaw<ReferenceShotRow[]>`
      SELECT s.id, s.pulled_at AS "pulledAt", m.id::text AS "machineId", m.name AS "machineName",
        l.id::text AS "locationId", l.name AS "locationName", l.time_zone AS "timeZone", s.profile_title AS "profileTitle",
        p.id AS "profileId", p.content -> 'profile' ->> 'title' AS "libraryTitle",
        s.target_dose AS "targetDose", s.actual_dose AS "actualDose", s.target_yield AS "targetYield", s.actual_yield AS "actualYield",
        s.duration, s.preheat, s.enjoyment, s.record #> '{workflow,context,grinderSetting}' AS "grinderSetting"
      FROM shots AS s
      LEFT JOIN machines AS m ON m.id = s.machine_id
      LEFT JOIN locations AS l ON l.id = s.location_id
      LEFT JOIN profiles AS p ON p.id = ${shotProfileSql("s")}
      WHERE s.id = ANY(${ids}::text[]) AND ${shotListedSql("s")}`;
    return new Map(shots.map((shot) => [shot.id, shot]));
  }

  /** What names each item these Recipes' content names, by kind and id, and whether each batch is at the Recipe's Location now. */
  private async uses(rows: readonly RecipeRow[]): Promise<Names> {
    const contents = rows.map((row) => (isObject(row.content) ? row.content : {}));
    const ids = (key: string) => [...new Set(contents.flatMap((content) => (typeof content[key] === "string" ? [content[key] as string] : [])))].filter(isUuid);
    const tools = [...new Set(contents.flatMap((content) => (Array.isArray(content.toolIds) ? content.toolIds : [])))].filter(
      (id): id is string => typeof id === "string" && isUuid(id),
    );
    const profiles = [...new Set(contents.flatMap((content) => (typeof content.profileId === "string" ? [content.profileId] : [])))];
    const named = await this.prisma.$queryRaw<{ kind: string; id: string; first: string | null; second: string | null }[]>`
      SELECT 'bean' AS kind, id::text AS id, content ->> 'roaster' AS first, content ->> 'name' AS second FROM beans WHERE id = ANY(${ids("beanId")}::uuid[])
      UNION ALL SELECT 'beanBatch', id::text, content ->> 'roastDate', content ->> 'batchCode' FROM bean_batches WHERE id = ANY(${ids("beanBatchId")}::uuid[])
      UNION ALL SELECT 'profile', id, content -> 'profile' ->> 'title', NULL FROM profiles WHERE id = ANY(${profiles}::text[])
      UNION ALL SELECT 'grinder', id::text, content ->> 'model', NULL FROM grinders WHERE id = ANY(${ids("grinderId")}::uuid[])
      UNION ALL SELECT 'basket', id::text, content ->> 'name', NULL FROM baskets WHERE id = ANY(${ids("basketId")}::uuid[])
      UNION ALL SELECT 'tool', id::text, content ->> 'name', NULL FROM tools WHERE id = ANY(${tools}::uuid[])`;
    // Each batch at each Recipe's Location now, neither it nor its Bean Archived.
    const pairs = rows.flatMap((row, index) => {
      const batch = contents[index]!.beanBatchId;
      return row.locationId !== null && typeof batch === "string" && isUuid(batch) ? [{ batch, location: row.locationId }] : [];
    });
    const at = await this.prisma.$queryRaw<{ batch: string; location: string }[]>`
      SELECT here.batch_id::text AS batch, here.location_id::text AS location
      FROM batch_locations AS here
      JOIN bean_batches AS batch ON batch.id = here.batch_id
      JOIN beans AS bean ON bean.id = batch.bean_id
      WHERE (here.batch_id, here.location_id) IN (SELECT * FROM unnest(${pairs.map((pair) => pair.batch)}::uuid[], ${pairs.map((pair) => pair.location)}::uuid[]))
        AND here.added_at IS NOT NULL AND here.finished_at IS NULL AND NOT batch.archived AND NOT bean.archived`;
    return {
      names: new Map(named.map((row) => [`${row.kind}:${row.id}`, { first: row.first, second: row.second }])),
      at: new Set(at.map((row) => `${row.batch}@${row.location}`)),
    };
  }
}

/** What names the items Recipes use, by `kind:id`, and each batch at a Location now, by `batch@location`. */
interface Names {
  names: ReadonlyMap<string, { first: string | null; second: string | null }>;
  at: ReadonlySet<string>;
}

function isUuid(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

/** A Recipe's id from a path: a UUID. */
export function readRecipeId(id: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw notFound();
  return id;
}

function notFound(): NotFoundException {
  return new NotFoundException("No such Recipe");
}

/** A Recipe's Reference Shot as read, with whether its Profile is another than the one the Recipe's content names. */
function referenceShotView(shot: ReferenceShotRow, content: unknown): ReferenceShotView {
  return {
    id: shot.id,
    pulledAt: shot.pulledAt?.toISOString() ?? null,
    machine: shot.machineId === null ? null : { id: shot.machineId, name: shot.machineName! },
    location: shot.locationId === null ? null : { id: shot.locationId, name: shot.locationName!, timeZone: shot.timeZone! },
    profileTitle: shot.profileTitle,
    profile: shot.profileId === null ? null : { id: shot.profileId, title: shot.libraryTitle },
    targetDose: shot.targetDose,
    actualDose: shot.actualDose,
    targetYield: shot.targetYield,
    actualYield: shot.actualYield,
    duration: shownDuration(shot.duration, shot.preheat),
    enjoyment: shot.enjoyment,
    grinderSetting: recordedText(shot.grinderSetting),
    profileDiffers: referenceProfileDiffers(content, shot.profileId),
  };
}

function view(row: RecipeRow, location: LocationView | null, { names, at }: Names, shots: ReadonlyMap<string, ReferenceShotRow>, since: ReadonlyMap<string, ArchivedSince>): RecipeView {
  const referenceShot = row.referenceShotId === null ? undefined : shots.get(row.referenceShotId);
  // A dose or RPM of 0, as 1.10.0 may take one in, is none; a grind setting of 0 is a dial position.
  const stored = Object.fromEntries(Object.entries(isObject(row.content) ? row.content : {}).filter(([field, value]) => !((RECIPE_NONE_AT_ZERO as readonly string[]).includes(field) && isZero(value))));
  const { steamDuration, ...rest } = stored;
  const steamTime = steamTimeOf(steamDuration);
  const content = steamTime === null ? rest : { ...stored, steamDuration: steamTime };
  const id = (key: string) => (typeof content[key] === "string" ? (content[key] as string) : null);
  // A Profile's id is Decaid's, kept as it is; the others are UUIDs.
  const name = (kind: string, itemId: string) => names.get(`${kind}:${kind === "profile" ? itemId : itemId.toLowerCase()}`);
  const named = <T>(kind: string, key: string, make: (itemId: string, found: { first: string | null; second: string | null } | undefined) => T): T | null => {
    const itemId = id(key);
    return itemId === null ? null : make(itemId, name(kind, itemId));
  };
  const beanBatch = named("beanBatch", "beanBatchId", (itemId, found) => ({
    id: itemId,
    roastDate: found?.first ?? null,
    batchCode: found?.second ?? null,
    atLocation: row.locationId !== null && at.has(`${itemId.toLowerCase()}@${row.locationId}`),
  }));
  const uses: RecipeUses = {
    bean: named("bean", "beanId", (itemId, found) => ({ id: itemId, roaster: found?.first ?? null, name: found?.second ?? null })),
    beanBatch,
    profile: named("profile", "profileId", (itemId, found) => ({ id: itemId, title: found?.first ?? null })),
    grinder: named("grinder", "grinderId", (itemId, found) => ({ id: itemId, model: found?.first ?? null })),
    basket: named("basket", "basketId", (itemId, found) => ({ id: itemId, name: found?.first ?? null })),
    tools: (Array.isArray(content.toolIds) ? content.toolIds : [])
      .filter((tool): tool is string => typeof tool === "string")
      .map((tool) => ({ id: tool, name: name("tool", tool)?.first ?? null })),
  };
  return {
    id: row.id,
    name: typeof content.name === "string" && content.name !== "" ? content.name : null,
    location,
    slot: row.slot,
    archived: row.archived,
    ...(since.get(row.id) ?? NOT_ARCHIVED),
    createdAt: row.createdAt.toISOString(),
    content,
    uses,
    batchFinished: !row.archived && beanBatch !== null && !beanBatch.atLocation,
    referenceShot: referenceShot ? referenceShotView(referenceShot, row.content) : null,
  };
}

/** Slots in order, with none last. */
function compareSlots(a: number | null, b: number | null): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  return a - b;
}

/** Text compared ignoring case, with none last. */
function compareText(a: string | null, b: string | null): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  return a.localeCompare(b, undefined, { sensitivity: "base" });
}
