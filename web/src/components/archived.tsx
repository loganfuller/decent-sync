import { type ReactNode, useId, useState } from "react";
import { Link } from "react-router";
import { useAuth } from "@/auth";
import { FormError, codeTaken, failure } from "@/components/library-forms";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { ARCHIVED_MEANS, type ArchivedItem, archivedByText, archivedDay, archivedLine, listBack } from "@/lib/archived";
import type { LibraryKind } from "@/lib/library-kinds";

// An Archived item where someone asked for it (#740): the banner its own
// page leads with, which says when it was Archived and by what and holds
// Restore; the link back to the view of its list that holds it; and the
// Archived column of that view.

/** The id of the account reading, which a line says "you" for. */
function useReaderId(): string | undefined {
  const { state } = useAuth();
  return state.status === "signed-in" ? state.account.id : undefined;
}

/**
 * The banner an Archived item's page leads with, under its name and above
 * its cards: when it was Archived and by what, or "Archived" alone where the
 * server said neither, as the release before does (ADR-0025); what that
 * means for its kind and what restoring does; and Restore, the page's one,
 * for those who may restore it (`mayRestore`), by the route its list's row
 * uses, with no confirmation. A refusal is said here, a Batch Code another
 * batch has taken with a link to that batch. Nothing for an item that is
 * not Archived.
 */
export function ArchivedBanner({
  kind,
  item,
  path,
  mayRestore,
  onDone,
}: {
  kind: LibraryKind;
  item: ArchivedItem & { archived: boolean };
  /** The item's in the REST API. */
  path: string;
  mayRestore: boolean;
  onDone(): Promise<void> | void;
}) {
  const readerId = useReaderId();
  const [error, setError] = useState<ReactNode>();
  const [busy, setBusy] = useState(false);
  if (!item.archived) return null;

  async function restore() {
    setError(undefined);
    setBusy(true);
    try {
      await api("PUT", `${path}/archived`, { archived: false });
      await onDone();
    } catch (caught) {
      setError(codeTaken(caught) ?? failure(caught, "It could not be restored"));
    } finally {
      setBusy(false);
    }
  }

  return (
    // A region, not an alert: it is what the page says of the item, there as the page opens, and interrupts nothing.
    <Alert role="region" aria-label="Archived" className="gap-3 bg-muted/50 px-4 py-3 sm:grid-cols-[1fr_auto] sm:items-center">
      <div className="grid gap-1">
        <AlertTitle>{archivedLine(item, readerId)}</AlertTitle>
        <AlertDescription>{ARCHIVED_MEANS[kind]}</AlertDescription>
      </div>
      {mayRestore && (
        <div>
          <Button disabled={busy} onClick={() => void restore()}>
            Restore
          </Button>
        </div>
      )}
      {error && (
        <div className="sm:col-span-2">
          <FormError error={error} />
        </div>
      )}
    </Alert>
  );
}

/**
 * The link back at the top of an item's page: to its kind's list, and from
 * an Archived item to the view of that list that holds it, read as that,
 * such as "Beans, Archived". Before the item is read, it is the list's.
 */
export function ListBack({ kind, archived = false }: { kind: LibraryKind; archived?: boolean }) {
  const { to, text } = listBack(kind, archived);
  return (
    <Link to={to} className="text-sm text-muted-foreground hover:text-foreground">
      ← {text}
    </Link>
  );
}

/**
 * When an Archived item was Archived, as its list's Archived view says it:
 * the day, with what Archived it in muted text beside it, and a dash where
 * the server said neither. `inline` writes it as one muted line, "Archived
 * 30 Oct by Sam Staff", for under an item's name at a phone's width, where
 * the column is not drawn.
 */
export function ArchivedWhen({ item, inline = false }: { item: ArchivedItem; inline?: boolean }) {
  const readerId = useReaderId();
  const day = archivedDay(item);
  const by = archivedByText(item.archivedBy, readerId);
  if (inline) return day === undefined && by === undefined ? null : <span className="text-xs font-normal text-muted-foreground">{["Archived", day, by].filter(Boolean).join(" ")}</span>;
  if (day === undefined && by === undefined) return <span className="text-muted-foreground">-</span>;
  return (
    <span className="whitespace-normal">
      {day}
      {by !== undefined && <span className="text-muted-foreground">{day === undefined ? by : ` ${by}`}</span>}
    </span>
  );
}

/**
 * The rows a card inside another page keeps back (#740): a line at the
 * card's foot that says how many, `text`, such as "2 Archived Recipes are
 * kept here.", with a button that shows them under it, in place, and then
 * hides them again. They are closed each time the page is opened, as its
 * state is kept nowhere. Nothing where there are none.
 */
export function HiddenRows({ count, text, children }: { count: number; text: string; children: ReactNode }) {
  const [shown, setShown] = useState(false);
  const id = useId();
  if (count === 0) return null;
  return (
    <div className="grid gap-3 border-t pt-4">
      <p className="text-sm text-muted-foreground">
        {text}{" "}
        <Button variant="link" className="h-auto p-0 align-baseline text-foreground underline underline-offset-4" aria-expanded={shown} aria-controls={id} onClick={() => setShown(!shown)}>
          {shown ? "Hide them" : "Show them"}
        </Button>
      </p>
      {/* There while closed, and empty, so the button names what it controls. */}
      <div id={id} className={shown ? "grid min-w-0 gap-2" : "hidden"}>
        {shown && children}
      </div>
    </div>
  );
}
