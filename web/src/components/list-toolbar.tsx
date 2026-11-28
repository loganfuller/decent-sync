import { type ReactNode, useId, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { FormError, codeTaken, failure } from "@/components/library-forms";
import { Segmented, SegmentedItem } from "@/components/segmented";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";
import { SEARCH, VIEW, withView } from "@/lib/list-views";

// The toolbar every Library list shares (#738), and the accounts' control:
// the list's New button, its search, any other filter, and at the right end
// the control that chooses between what is current and the rest, such as
// its Archived items, with Restore for a row of that second view.

/** Which of a list's two views the address asks for, and what it searches for. */
export interface ListView {
  /** Whether the second view is shown: the address names it, and a list opened without it is on the first. */
  second: boolean;
  search: string;
  /** Searches as it is typed, in place of the address's last entry, so Back leaves the list. */
  setSearch(search: string): void;
  /** Shows a view as a new entry of the address's history, so Back returns to the one before. */
  show(second: boolean): void;
  /** The other view's address, with the search and any other filter kept. */
  other: string;
}

/** A list's view and search as the address keeps them; `name` is what it calls the second view, such as "archived". */
export function useListView(name: string): ListView {
  const [params, setParams] = useSearchParams();
  const second = params.get(VIEW) === name;
  return {
    second,
    search: params.get(SEARCH) ?? "",
    setSearch(search) {
      const next = new URLSearchParams(params);
      if (search === "") next.delete(SEARCH);
      else next.set(SEARCH, search);
      setParams(next, { replace: true });
    },
    show: (shown) => setParams(withView(params, shown ? name : null)),
    other: `?${withView(params, second ? null : name)}`,
  };
}

/**
 * The control that chooses a list's view: two choices, each with how many
 * items it holds, named for a screen reader. Not drawn while the second view
 * would be empty, unless the address asks for it, nor before the counts are
 * known.
 */
export function ViewControl({ label, view, names, counts, className }: { label: string; view: ListView; names: [string, string]; counts: [number, number] | undefined; className?: string }) {
  if (!counts || (counts[1] === 0 && !view.second)) return null;
  return (
    // Pressing the one chosen would choose none: a list is always on one view.
    <Segmented label={label} value={view.second ? "second" : "first"} onValueChange={(value) => value !== "" && view.show(value === "second")} className={className}>
      {(["first", "second"] as const).map((value, index) => (
        <SegmentedItem key={value} value={value}>
          {names[index]} <span className="font-normal tabular-nums">{counts[index]}</span>
        </SegmentedItem>
      ))}
    </Segmented>
  );
}

/**
 * A Library list's toolbar, one row that wraps at a phone's width: `action`,
 * its New button; the search, named `find` for a screen reader with no label
 * drawn above it, as its placeholder says what it finds by; `children`, any
 * other filter; `count`, how many the search found, once something is typed,
 * and beside it `elsewhere`, a link to the other view where it has matches
 * too; and the view's control at the right end.
 */
export function ListToolbar({
  label,
  action,
  find,
  placeholder,
  view,
  names = ["Current", "Archived"],
  counts,
  count,
  elsewhere,
  children,
}: {
  /** What the list holds, such as "Beans", which names the view's control. */
  label: string;
  action?: ReactNode;
  find: string;
  placeholder: string;
  view: ListView;
  names?: [string, string];
  counts: [number, number] | undefined;
  count?: string;
  elsewhere?: string;
  children?: ReactNode;
}) {
  const id = useId();
  return (
    <div className="mt-2 flex flex-wrap items-center gap-3">
      {action}
      <div role="search" aria-label={find} className="flex min-w-0 flex-wrap items-center gap-3">
        <Label htmlFor={`${id}-search`} className="sr-only">
          {find}
        </Label>
        <Input id={`${id}-search`} className="w-72 max-w-full" type="search" placeholder={placeholder} value={view.search} onChange={(event) => view.setSearch(event.target.value)} />
        {children}
        {count !== undefined && (
          <p role="status" className="text-sm text-muted-foreground">
            {count}
          </p>
        )}
        {elsewhere !== undefined && (
          <Link to={view.other} className="text-sm underline underline-offset-4">
            {elsewhere}
          </Link>
        )}
      </div>
      <ViewControl label={`Which ${label}`} view={view} names={names} counts={counts} className="ml-auto" />
    </div>
  );
}

/** How many of a view's items a search found, such as "2 of 12 Beans", once something is typed. */
export function foundText(search: string, shown: number, of: number, one: string, many: string): string | undefined {
  return search.trim() === "" ? undefined : `${shown} of ${of} ${of === 1 ? one : many}`;
}

/** Restoring from a list's rows: what was refused, shown over the list, and which row is being restored. */
export interface Restoring {
  /** Why the last restore was refused, as the item's page says it, or nothing. */
  refusal: ReactNode;
  busy: string | undefined;
  restore(path: string): Promise<void>;
}

/**
 * Restores an Archived item from its row by the route its own page uses,
 * with no confirmation, as there: `onDone` lists again, which takes it out
 * of the view. A refusal is said as the item's page says it, a Batch Code
 * another batch has taken with a link to that batch.
 */
export function useRestore(onDone: () => Promise<void> | void): Restoring {
  const [refused, setRefused] = useState<{ at: number; why: ReactNode }>();
  const [busy, setBusy] = useState<string>();
  return {
    // Keyed, so each refusal is brought into view as it appears.
    refusal: refused && <FormError key={refused.at} error={refused.why} />,
    busy,
    async restore(path) {
      setRefused(undefined);
      setBusy(path);
      try {
        await api("PUT", `${path}/archived`, { archived: false });
        await onDone();
      } catch (caught) {
        setRefused({ at: Date.now(), why: codeTaken(caught) ?? failure(caught, "It could not be restored") });
      } finally {
        setBusy(undefined);
      }
    },
  };
}

/** Restore at the end of an Archived item's row; `path` is the item's in the REST API. */
export function RestoreButton({ restoring, path, name }: { restoring: Restoring; path: string; name: string }) {
  return (
    <Button variant="outline" size="sm" aria-label={`Restore ${name}`} disabled={restoring.busy !== undefined} onClick={() => void restoring.restore(path)}>
      Restore
    </Button>
  );
}
