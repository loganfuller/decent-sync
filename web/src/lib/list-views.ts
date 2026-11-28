// A list's two views (#738): the one it opens on, of what is current, and a
// second of the rest, such as its Archived items, each searched on its own.
// The pure parts: what the address keeps, which view an item is in, and what
// a search finds in each. The component that draws the toolbar is
// components/list-toolbar.tsx.

/** The view shown, kept in the address: absent for the one a list opens on. */
export const VIEW = "view";

/** The words searched for, kept in the address. */
export const SEARCH = "q";

/** What the address names a Library list's second view, of its Archived items. */
export const ARCHIVED_VIEW = "archived";

/** What the address names the accounts' second view. */
export const DEACTIVATED_VIEW = "deactivated";

/**
 * Whether the words searched for are each in one of the parts, ignoring
 * case, as the list of batches searches (`batchMatches`). No word typed
 * matches everything.
 */
export function wordsMatch(parts: readonly (string | null | undefined)[], search: string): boolean {
  const text = parts
    .filter((part) => part != null)
    .join(" ")
    .toLowerCase();
  return search
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word));
}

/** A list as one of its two views shows it. */
export interface ListViews<T> {
  /** How many items each view holds, whatever is searched for: the one a list opens on, then the second. */
  counts: [number, number];
  /** The items of the view shown that the search finds, in the list's order. */
  shown: T[];
  /** How many items the view shown holds, whatever is searched for. */
  of: number;
  /** How many items of the view not shown the search finds too. */
  elsewhere: number;
}

/**
 * Splits a list between its two views: `inSecond` says which items the
 * second holds, `matches` which the search finds, and `second` which view is
 * shown. A search looks only in the view shown, and counts what it would
 * find in the other.
 */
export function listViews<T>(items: readonly T[], inSecond: (item: T) => boolean, matches: (item: T) => boolean, second: boolean): ListViews<T> {
  const here = items.filter((item) => inSecond(item) === second);
  const there = items.length - here.length;
  return {
    counts: second ? [there, here.length] : [here.length, there],
    shown: here.filter(matches),
    of: here.length,
    elsewhere: items.filter((item) => inSecond(item) !== second && matches(item)).length,
  };
}

/** The address's query with the view set, the first view being named by nothing, and everything else in it kept. */
export function withView(params: URLSearchParams, second: string | null): URLSearchParams {
  const next = new URLSearchParams(params);
  if (second === null) next.delete(VIEW);
  else next.set(VIEW, second);
  return next;
}

/**
 * How many of a view's items a filter found, such as "2 of 12 Beans", or "No Bean matches" when it found none, so a
 * list says that once, in its toolbar, rather than as a count of none beside a line saying so (#751).
 */
export function countText(shown: number, of: number, one: string, many: string): string {
  return shown === 0 ? `No ${one} matches` : `${shown} of ${of} ${of === 1 ? one : many}`;
}

/** What `countText` says once something is typed, and nothing while the search is blank. */
export function foundText(search: string, shown: number, of: number, one: string, many: string): string | undefined {
  return search.trim() === "" ? undefined : countText(shown, of, one, many);
}

/**
 * A view control's choice as a screen reader names it, such as "Archived, 2 items": the view's name, then its count,
 * apart, where the text drawn runs them together as "Archived 2" (#751).
 */
export function viewChoiceName(name: string, count: number, one = "item", many = "items"): string {
  return `${name}, ${count} ${count === 1 ? one : many}`;
}

/** The line saying a search matches items of the other view too, such as "3 Archived Beans match too". */
export function matchToo(count: number, one: string, many: string): string {
  return count === 1 ? `1 ${one} matches too` : `${count} ${many} match too`;
}

/** Why a Bean Batch is in its list's second view (#738), or null for one in the first. */
export type BatchDone = "archived" | "bean-archived" | "finished";

/**
 * Whether a batch is done with: Archived, of an Archived Bean, or at no
 * Location now, as one finished everywhere is. Its own Archiving is said
 * first, as that is what Restore undoes.
 */
export function batchDone(batch: { archived: boolean; bean: { id: string }; locations: readonly unknown[] }, archivedBeans: ReadonlySet<string>): BatchDone | null {
  if (batch.archived) return "archived";
  if (archivedBeans.has(batch.bean.id)) return "bean-archived";
  return batch.locations.length === 0 ? "finished" : null;
}
