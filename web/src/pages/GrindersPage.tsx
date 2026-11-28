import { ArchivedWhen } from "@/components/archived";
import { latestArchivedFirst } from "@/lib/archived";
import { useCallback } from "react";
import { Link } from "react-router";
import { useMayChange } from "@/auth";
import { LibraryNav } from "@/components/bean-batches";
import { grinderLocationText, grinderName } from "@/components/grinders";
import { PageTitleWithInfo } from "@/components/info-tip";
import { NewGrinderDialog } from "@/components/library-forms";
import { ListToolbar, OtherView, RestoreButton, useListView, useRestore } from "@/components/list-toolbar";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, type GrinderSummary } from "@/lib/api";
import { ARCHIVED_VIEW, foundText, listViews, matchToo, wordsMatch } from "@/lib/list-views";
import { DETAILS_POLL_MS, usePolled } from "@/lib/use-polled";

/**
 * The Library's Grinders and the Location each belongs to, found by model or
 * burrs. It opens on those not Archived, and lists the Archived ones in a
 * view of their own, each restored from its row (#738). Grinders join the
 * Library from tablets, or are created here at a Location.
 */
export function GrindersPage() {
  const mayChange = useMayChange();
  const load = useCallback(async () => (await api<{ grinders: GrinderSummary[] }>("GET", "/grinders")).grinders, []);
  const { data: grinders, error, reload } = usePolled(load, DETAILS_POLL_MS);
  const view = useListView(ARCHIVED_VIEW);
  const restoring = useRestore(reload);
  const views = grinders && listViews(grinders, (grinder) => grinder.archived, (grinder) => wordsMatch([grinder.model, grinder.burrs], view.search), view.second);
  // The Archived view lists the latest Archived first, and those with no day last (#740).
  const shown = view.second ? latestArchivedFirst(views?.shown ?? []) : (views?.shown ?? []);
  const searched = view.search.trim() !== "";

  return (
    <section className="grid gap-6">
      <div className="grid gap-1">
        <PageTitleWithInfo title="Grinders">
          <p>
            The grinders at each Location. A Grinder created on a tablet belongs to that tablet's Location and is written to
            every tablet there, and to no other. Archiving or deleting it on a tablet there Archives it.
          </p>
        </PageTitleWithInfo>
        <LibraryNav />
        <ListToolbar
          label="Grinders"
          action={mayChange && <NewGrinderDialog />}
          find="Find a Grinder"
          placeholder="Model or burrs"
          view={view}
          about={<>Archived Grinders are offered nowhere and are on no tablet's list. They are kept so past Shots still name them.</>}
          counts={views?.counts}
          count={views && foundText(view.search, shown.length, views.of, "Grinder", "Grinders")}
          elsewhere={views && searched && views.elsewhere > 0 ? (view.second ? matchToo(views.elsewhere, "current Grinder", "current Grinders") : matchToo(views.elsewhere, "Archived Grinder", "Archived Grinders")) : undefined}
        />
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {grinders?.length === 0 && <p className="text-muted-foreground">No Grinders yet. They join the Library as tablets at a Location report them, or as they are created here.</p>}
      {restoring.notice}
      {views && grinders.length > 0 && views.of === 0 && <p className="text-muted-foreground">{view.second ? "No Grinder is Archived." : <>Every Grinder is <OtherView view={view}>Archived</OtherView>.</>}</p>}
      {shown.length > 0 && (
        <div className="min-w-0 rounded-lg border">
          <Table aria-label={view.second ? "Archived Grinders" : "Grinders"}>
            <TableHeader>
              <TableRow>
                <TableHead>Model</TableHead>
                {!view.second && <TableHead>Burrs</TableHead>}
                <TableHead>Location</TableHead>
                {view.second && <TableHead className="max-sm:hidden">Archived</TableHead>}
                {view.second && mayChange && (
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((grinder) => (
                <TableRow key={grinder.id}>
                  <TableCell className="font-medium">
                    <Link to={`/library/grinders/${grinder.id}`} className="underline-offset-4 hover:underline">
                      {grinderName(grinder)}
                    </Link>
                    {view.second && (
                      <div className="sm:hidden">
                        <ArchivedWhen item={grinder} inline />
                      </div>
                    )}
                  </TableCell>
                  {!view.second && <TableCell>{grinder.burrs || <span className="text-muted-foreground">-</span>}</TableCell>}
                  <TableCell>{grinderLocationText(grinder)}</TableCell>
                  {view.second && (
                    <TableCell className="max-sm:hidden">
                      <ArchivedWhen item={grinder} />
                    </TableCell>
                  )}
                  {view.second && mayChange && (
                    <TableCell className="text-right">
                      <RestoreButton restoring={restoring} path={`/grinders/${grinder.id}`} name={grinderName(grinder)} />
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}
