import type { EditSource } from "@/lib/api";
import { ARCHIVED_VIEW, VIEW } from "./list-views";
import { dayText } from "./remaining-weight";

// When a Library item was Archived and what Archived it (#740), as the
// management interface words them: on the banner of an Archived item's page,
// in the Archived column of its list's Archived view, and as the Status of a
// Bean's batch. The server reads both from the item's history; the previous
// release sends neither (ADR-0025), and each line then says "Archived" alone.

/** What an item says of its Archiving: each absent from the release before, and null where the server does not know it. */
export interface ArchivedItem {
  archivedAt?: string | null;
  archivedBy?: EditSource | null;
}

/** The kinds of Library item, as `LIBRARY_KINDS` names them. */
type Kind = "bean" | "beanBatch" | "grinder" | "profile" | "basket" | "tool" | "recipe";

/**
 * What Archived an item, as a line ends with it: "by Sam Staff", "by you"
 * for the one reading, "by an account" for Staff, who read no other
 * account's name, each with the Connected App it came through, or the
 * Machine whose tablet did. Undefined where the server said none.
 */
export function archivedByText(source: EditSource | null | undefined, readerId: string | undefined): string | undefined {
  if (source == null) return undefined;
  if (source.machine) return `on ${source.machine.name}'s tablet`;
  if (source.account) {
    const who = readerId !== undefined && source.account.id === readerId ? "you" : (source.account.name ?? "an account");
    return source.connectedApp ? `by ${who}, through ${source.connectedApp.name}` : `by ${who}`;
  }
  return source.tabletId ? "on the tablet of a Machine since removed" : undefined;
}

/** The day an item was Archived, as lists write a day, with its year when that is not this one; undefined where the server said none. */
export function archivedDay(item: ArchivedItem, now: Date = new Date()): string | undefined {
  return item.archivedAt == null ? undefined : dayText(item.archivedAt, now);
}

/**
 * The first line of an Archived item's banner: "Archived on 30 Oct by Sam
 * Staff", with as much of it as the server said, and "Archived" alone where
 * it said neither.
 */
export function archivedLine(item: ArchivedItem, readerId: string | undefined, now: Date = new Date()): string {
  const day = archivedDay(item, now);
  const by = archivedByText(item.archivedBy, readerId);
  return ["Archived", day && `on ${day}`, by].filter(Boolean).join(" ");
}

/** Orders a list's Archived view: the latest Archived first, and those with no day last, in the order the list had them. */
export function latestArchivedFirst<T extends ArchivedItem>(items: readonly T[]): T[] {
  const at = (item: T) => (item.archivedAt == null ? Number.NEGATIVE_INFINITY : Date.parse(item.archivedAt));
  return items
    .map((item, index) => ({ item, index, at: at(item) }))
    .sort((a, b) => (a.at === b.at ? a.index - b.index : b.at - a.at))
    .map(({ item }) => item);
}

/**
 * What being Archived means for an item of the kind, and what restoring it
 * does: the banner's second line, in the words of the confirmation before
 * Archive.
 */
export const ARCHIVED_MEANS: Readonly<Record<Kind, string>> = {
  bean: "It is offered nowhere and is on no tablet's list, but kept, so past Shots still name it. Restoring it offers it again where its batches are.",
  beanBatch: "It is offered nowhere and is on no tablet's list, but kept, so past Shots still name it. Restoring it puts it back at the Locations it was at.",
  grinder: "It is offered nowhere and archived on every tablet that holds it, but kept, so past Shots still name it. Restoring it offers it again at its Location.",
  profile: "It is shown nowhere and hidden on every tablet, but kept, so past Shots still name it. Restoring it shows it again at the Locations that show it.",
  basket: "It is shown nowhere and removed from every tablet's DYE2 list, but kept, so past Shots still name it. Restoring it writes it again at the Locations that show it.",
  tool: "It is shown nowhere and removed from every tablet's DYE2 list, but kept, so past Shots still name it. Restoring it writes it again at the Locations that show it.",
  recipe: "It is in no slot and on no tablet, but kept, so past Shots still name it. Restoring it writes it to its Location's tablets again, in no slot.",
};

/** Each kind's list: where it is, what the link back calls it, and what it calls its second view. */
const LISTS: Readonly<Record<Kind, { path: string; title: string; second: string }>> = {
  bean: { path: "/library/beans", title: "Beans", second: "Archived" },
  beanBatch: { path: "/library/bean-batches", title: "Bean Batches", second: "Finished and Archived" },
  grinder: { path: "/library/grinders", title: "Grinders", second: "Archived" },
  profile: { path: "/library/profiles", title: "Profiles", second: "Archived" },
  basket: { path: "/library/baskets", title: "Baskets", second: "Archived" },
  tool: { path: "/library/tools", title: "Tools", second: "Archived" },
  recipe: { path: "/library/recipes", title: "Recipes", second: "Archived" },
};

/**
 * The link back at the top of an item's page: its kind's list, and for an
 * Archived item the view of that list that holds it, read as that, such as
 * "Beans, Archived".
 */
export function listBack(kind: Kind, archived: boolean): { to: string; text: string } {
  const { path, title, second } = LISTS[kind];
  return archived ? { to: `${path}?${VIEW}=${ARCHIVED_VIEW}`, text: `${title}, ${second}` } : { to: path, text: title };
}

/** A batch as a Bean's Batches card reads its Status: whether it is Archived, where it is and where it has been finished. */
export interface StatusBatch extends ArchivedItem {
  archived: boolean;
  locations: readonly { location: { name: string } }[];
  /** Absent from the release before (ADR-0025). */
  finished?: readonly { location: { name: string }; finishedAt: string }[];
}

/** Whether a Bean's batch is one its Batches card lists at once: at a Location now and not Archived. */
export function batchIsCurrent(batch: Pick<StatusBatch, "archived" | "locations">): boolean {
  return !batch.archived && batch.locations.length > 0;
}

/**
 * A batch's Status on its Bean's page: "Archived", with the day where the
 * server gives it; "Finished", with the Location it was last finished at
 * and the day where the server gives them; or "Not Archived" for one that
 * is neither, with the Locations that keep it, as an Archived Bean's page
 * lists those too: its Bean alone takes it out of them. Its own Archiving
 * is said first, as on the list of batches.
 */
export function batchStatus(batch: StatusBatch, now: Date = new Date()): { status: "Archived" | "Finished" | "Not Archived"; detail?: string } {
  if (batch.archived) {
    const day = archivedDay(batch, now);
    return { status: "Archived", ...(day ? { detail: `on ${day}` } : {}) };
  }
  if (batch.locations.length > 0) return { status: "Not Archived", detail: `kept at ${batch.locations.map((here) => here.location.name).join(", ")}` };
  const last = [...(batch.finished ?? [])].sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt))[0];
  return { status: "Finished", ...(last ? { detail: `at ${last.location.name} on ${dayText(last.finishedAt, now)}` } : {}) };
}

/** The line at the foot of a card that hides some of its rows, such as "2 Archived Recipes are kept here." or "3 finished or Archived batches." */
export function hiddenLine(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}
