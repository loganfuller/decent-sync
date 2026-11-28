import { Injectable, NotFoundException } from "@nestjs/common";
import type { Scope } from "../accounts/scope.js";
import type { Prisma } from "../generated/prisma/client.js";
import { type LocationView, viewLocation } from "../locations/locations.service.js";
import { PrismaService } from "../prisma.service.js";
import { type ArchivedSince, NOT_ARCHIVED, archivedSince } from "./archived-since.js";
import { type BatchesHeld, type BeanBatchSummary, BeanBatchesService, NONE_HELD, batchesHeld } from "./bean-batches.service.js";
import { offeringLocations } from "./location-state.js";
import { type NamingRecipe, recipesNaming } from "./naming-recipes.js";

/** A Bean as the REST API lists it, with how many of its batches are at a Location now and what they hold in all (`BatchesHeld`, #764), worked out as Remaining Weight is (ADR-0037). */
export interface BeanSummary extends ArchivedSince, BatchesHeld {
  /** Its global id, which its record on each tablet carries. */
  id: string;
  /** Its roaster and name, from its content; null where its content has none. */
  roaster: string | null;
  name: string | null;
  archived: boolean;
  /**
   * The Locations offering it, by name (ADR-0008): each where one of its
   * batches is, and each where it has no batch yet but a tablet created it,
   * linked a bean of its own to it, or un-archived its record. None while it
   * is Archived.
   */
  offeredAt: LocationView[];
  /** When it joined the Library, by PostgreSQL's clock. */
  createdAt: string;
  /** The Location of the tablet that created it, if it still exists. */
  createdLocation: LocationView | null;
  /**
   * The other Beans, not Archived, with the same roaster and name, ignoring
   * case and white space at either end: likely duplicates. Beans are matched
   * only when a tablet first reports them (ADR-0018), so these were never
   * merged, and Archiving one of two settles it (#739): an Archived Bean has
   * none, and is none of another's.
   */
  likelyDuplicates: { id: string; roaster: string | null; name: string | null }[];
}

/** A Bean with its content, as the REST API returns one. */
export interface BeanView extends BeanSummary {
  /** Decaid's record fields, as the tablet that created it sent them, those this server does not know included. */
  content: Record<string, unknown>;
  /** Its batches, the latest roasted first. */
  batches: BeanBatchSummary[];
  /** The Recipes, not Archived, that name it or any of its batches, at any Location: what Archiving it leaves naming a Bean offered nowhere (`recipesNaming`). */
  recipes: NamingRecipe[];
}

const withPlaces = { createdLocation: true } as const satisfies Prisma.BeanInclude;

type ListedBean = Prisma.BeanGetPayload<{ include: typeof withPlaces }>;

/** The Library's Beans, which Staff read as Admins do. Beans join it from tablets (`library/beans.ts`). */
@Injectable()
export class BeansService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly batches: BeanBatchesService,
  ) {}

  /** Every Bean, by name, then roaster, ignoring case, each with what its batches hold, read for them all at once (`heldByBeans`). */
  async list(scope: Scope): Promise<BeanSummary[]> {
    const beans = await this.prisma.bean.findMany({ include: withPlaces });
    const held = await this.batches.heldByBeans(beans.flatMap((bean) => (bean.archived ? [] : [bean.id])));
    const views = await this.views(beans, scope, held);
    return views.sort((a, b) => compareText(a.name, b.name) || compareText(a.roaster, b.roaster) || a.id.localeCompare(b.id));
  }

  async get(id: string, scope: Scope): Promise<BeanView> {
    const bean = await this.prisma.bean.findUnique({ where: { id }, include: withPlaces });
    if (!bean) throw beanNotFound();
    const batches = await this.batches.ofBean(bean.id, scope);
    // What they hold is counted from the batches this read returns, so the two never differ within one answer.
    const held = new Map(bean.archived ? [] : [[bean.id, batchesHeld(batches)]]);
    return { ...(await this.views([bean], scope, held))[0]!, content: content(bean), batches, recipes: await recipesNaming(this.prisma, "bean", bean.id) };
  }

  private async views(beans: ListedBean[], scope: Scope, held: ReadonlyMap<string, BatchesHeld>): Promise<BeanSummary[]> {
    const since = await archivedSince(this.prisma, "bean", beans, scope);
    const keys = [...new Set(beans.map((bean) => bean.matchKey))];
    const sharingKeys =
      keys.length === 0
        ? []
        : await this.prisma.bean.findMany({ where: { matchKey: { in: keys }, archived: false }, select: { id: true, matchKey: true, content: true }, orderBy: { createdAt: "asc" } });
    const offering = await offeringLocations(this.prisma, beans.map((bean) => bean.id));
    const locationIds = [...new Set([...offering.values()].flat())];
    const locations = new Map((await this.prisma.location.findMany({ where: { id: { in: locationIds } } })).map((location) => [location.id, viewLocation(location)]));
    return beans.map((bean) => ({
      id: bean.id,
      ...names(bean.content),
      archived: bean.archived,
      ...(since.get(bean.id) ?? NOT_ARCHIVED),
      ...(held.get(bean.id) ?? NONE_HELD),
      offeredAt: (offering.get(bean.id) ?? []).flatMap((id) => locations.get(id) ?? []).sort((a, b) => a.name.localeCompare(b.name)),
      createdAt: bean.createdAt.toISOString(),
      createdLocation: bean.createdLocation ? viewLocation(bean.createdLocation) : null,
      likelyDuplicates: (bean.archived ? [] : sharingKeys)
        .filter((other) => other.matchKey === bean.matchKey && other.id !== bean.id)
        .map((other) => ({ id: other.id, ...names(other.content) })),
    }));
  }
}

/** A Bean id from a path. */
export function readBeanId(id: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw beanNotFound();
  return id;
}

function beanNotFound(): NotFoundException {
  return new NotFoundException("No such Bean");
}

function content(bean: { content: Prisma.JsonValue }): Record<string, unknown> {
  return typeof bean.content === "object" && bean.content !== null && !Array.isArray(bean.content) ? (bean.content as Record<string, unknown>) : {};
}

function names(value: Prisma.JsonValue): { roaster: string | null; name: string | null } {
  const fields = content({ content: value });
  return { roaster: typeof fields.roaster === "string" ? fields.roaster : null, name: typeof fields.name === "string" ? fields.name : null };
}

/** Text compared ignoring case, with none last. */
function compareText(a: string | null, b: string | null): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  return a.localeCompare(b, undefined, { sensitivity: "base" });
}
