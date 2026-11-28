import { SearchIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { InfoTip } from "@/components/info-tip";
import { FormError, codeTaken, failure } from "@/components/library-forms";
import { Segmented, SegmentedItem } from "@/components/segmented";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";
import { SEARCH, VIEW, viewChoiceName, withView } from "@/lib/list-views";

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
 * items it holds, named for a screen reader as a view and a count, such as
 * "Archived, 2 items", or with `noun`'s words, "Deactivated, 1 account". Not
 * drawn while the second view would be empty, unless the address asks for
 * it, nor before the counts are known.
 */
export function ViewControl({
  label,
  view,
  names,
  counts,
  noun = ["item", "items"],
  className,
}: {
  label: string;
  view: ListView;
  names: [string, string];
  counts: [number, number] | undefined;
  noun?: [string, string];
  className?: string;
}) {
  if (!counts || (counts[1] === 0 && !view.second)) return null;
  return (
    // Pressing the one chosen would choose none: a list is always on one view.
    <Segmented label={label} value={view.second ? "second" : "first"} onValueChange={(value) => value !== "" && view.show(value === "second")} className={className}>
      {([
        ["first", names[0], counts[0]],
        ["second", names[1], counts[1]],
      ] as const).map(([value, name, count]) => (
        <SegmentedItem key={value} value={value} aria-label={viewChoiceName(name, count, ...noun)}>
          {name} <span className="font-normal tabular-nums">{count}</span>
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
 * too, both in one status line, so a screen reader hears the link's matches
 * as the count changes (#751); and the view's control at the right end, with
 * `about`, what the second view's items are, in a tooltip beside it while
 * that view is shown.
 */
export function ListToolbar({
  label,
  action,
  find,
  placeholder,
  view,
  about,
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
  about: ReactNode;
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
      <div role="search" aria-label={find} className="flex w-full min-w-0 flex-wrap items-center gap-3 sm:w-auto">
        <Label htmlFor={`${id}-search`} className="sr-only">
          {find}
        </Label>
        {/* The icon says it is a search, its placeholder naming fields as a form's would. On a phone it spans the row. */}
        <div className="relative w-full sm:w-72">
          <SearchIcon aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input id={`${id}-search`} className="w-full pl-8" type="search" placeholder={placeholder} value={view.search} onChange={(event) => view.setSearch(event.target.value)} />
        </div>
        {children}
        {/* There, empty and out of the row, before anything is typed: a screen reader hears a status line change, not one appearing. */}
        <div role="status" className={count === undefined ? "sr-only" : "flex flex-wrap items-center gap-x-3 gap-y-1 text-sm"}>
          {count !== undefined && (
            <>
              <span className="text-muted-foreground">{count}</span>
              {elsewhere !== undefined && (
                <>
                  {/* Read as "No Bean matches, 1 Archived Bean matches too", where the two are drawn apart. */}
                  <span className="sr-only">, </span>
                  <Link to={view.other} className="underline underline-offset-4">
                    {elsewhere}
                  </Link>
                </>
              )}
            </>
          )}
        </div>
      </div>
      {/* The tooltip before the control, so the control stays where it was clicked as the tooltip comes and goes. */}
      <div className="ml-auto flex items-center gap-2">
        {view.second && <InfoTip label={`About ${names[1]} ${label}`}>{about}</InfoTip>}
        <ViewControl label={`Which ${label}`} view={view} names={names} counts={counts} />
      </div>
    </div>
  );
}

/** A link to a list's other view, with its search and any other filter kept, as in "Every Bean is Archived." */
export function OtherView({ view, children }: { view: ListView; children: ReactNode }) {
  return (
    <Link to={view.other} className="underline underline-offset-4">
      {children}
    </Link>
  );
}

/** Restoring from a list's rows: what came of the last restore, shown over the list, and which row is being restored. */
export interface Restoring {
  /** Why the last restore was refused, as the item's page says it, or which item it restored; nothing once the view changes. */
  notice: ReactNode;
  busy: string | undefined;
  restore(path: string, name: string): Promise<void>;
}

/**
 * Restores an Archived item from its row by the route its own page uses,
 * with no confirmation, as there: `onDone` lists again, which takes it out
 * of the view. A refusal is said as the item's page says it, a Batch Code
 * another batch has taken with a link to that batch. A restore done says
 * which item it restored, and takes the focus its row's button had.
 */
export function useRestore(onDone: () => Promise<void> | void): Restoring {
  const [outcome, setOutcome] = useState<{ at: number } & ({ why: ReactNode } | { restored: string })>();
  const [busy, setBusy] = useState<string>();
  // Each is about the view it came in, and goes once the address changes, as by another view, a search or Back.
  const address = useLocation().key;
  const [cameAt, setCameAt] = useState(address);
  if (cameAt !== address) {
    setCameAt(address);
    setOutcome(undefined);
  }
  // The address now, for a restore answered after it changed, whose outcome is then about a view no longer shown.
  const now = useRef(address);
  now.current = address;
  return {
    // Keyed, so each is brought into view, or focused, as it appears.
    notice: outcome && ("why" in outcome ? <FormError key={outcome.at} error={outcome.why} /> : <Restored key={outcome.at} name={outcome.restored} />),
    busy,
    async restore(path, name) {
      setOutcome(undefined);
      setBusy(path);
      const asked = now.current;
      try {
        await api("PUT", `${path}/archived`, { archived: false });
        await onDone();
        if (now.current === asked) setOutcome({ at: Date.now(), restored: name });
      } catch (caught) {
        if (now.current === asked) setOutcome({ at: Date.now(), why: codeTaken(caught) ?? failure(caught, "It could not be restored") });
      } finally {
        setBusy(undefined);
      }
    },
  };
}

/** Which item a restore restored, focused as it appears, as the button that restored it has left with its row. */
function Restored({ name }: { name: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <p ref={ref} role="status" tabIndex={-1} className="text-sm text-muted-foreground outline-none">
      {name} restored.
    </p>
  );
}

/** Restore at the end of an Archived item's row; `path` is the item's in the REST API. */
export function RestoreButton({ restoring, path, name }: { restoring: Restoring; path: string; name: string }) {
  return (
    <Button variant="outline" size="sm" aria-label={`Restore ${name}`} disabled={restoring.busy !== undefined} onClick={() => void restoring.restore(path, name)}>
      Restore
    </Button>
  );
}
