import { archivedDay } from "@/lib/archived";
import { useCallback, useMemo } from "react";
import { Link } from "react-router";
import { useMayChange } from "@/auth";
import { BatchCell } from "@/components/batch-name";
import { LibraryNav, totalText } from "@/components/bean-batches";
import { PageTitleWithInfo } from "@/components/info-tip";
import { NewBatchDialog } from "@/components/library-forms";
import { ListToolbar, OtherView, RestoreButton, useListView, useRestore } from "@/components/list-toolbar";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, type BeanBatchSummary, type BeanSummary } from "@/lib/api";
import { batchWords } from "@/lib/batch-name";
import { batchMatches } from "@/lib/batch-picker";
import { ARCHIVED_VIEW, batchDone, foundText, listViews, matchToo } from "@/lib/list-views";
import { atLines } from "@/lib/remaining-weight";
import { DETAILS_POLL_MS, usePolled } from "@/lib/use-polled";

/**
 * The Library's Bean Batches, each by its Bean over its roast day (#732),
 * with its Batch Code in a column of its own, the Locations it is at, a line
 * each with its remaining weight there, and its remaining weight in all,
 * found by Bean, roaster or Batch Code. New Batch, the search and
 * its count of matches share one row (#726). It opens on the batches at a
 * Location now that are not Archived and whose Bean is not, and lists the
 * rest, Finished and Archived, in a view of their own, which says which each
 * is and restores an Archived one from its row (#738). Batches join the
 * Library from tablets, or are created here.
 */
export function BeanBatchesPage() {
  const mayChange = useMayChange();
  const view = useListView(ARCHIVED_VIEW);
  // With the Beans, which a new batch may be of, and which say whether a batch's Bean is Archived: a batch's own row
  // doesn't. Without them a batch of an Archived Bean would be listed as current, so a load that can't read them
  // fails, and the list stays as last read, under the error.
  const load = useCallback(async () => {
    const [{ batches }, { beans }] = await Promise.all([api<{ batches: BeanBatchSummary[] }>("GET", "/bean-batches"), api<{ beans: BeanSummary[] }>("GET", "/beans")]);
    return { batches, beans };
  }, []);
  const { data, error, reload } = usePolled(load, DETAILS_POLL_MS);
  const restoring = useRestore(reload);
  const batches = data?.batches;
  const archivedBeans = useMemo(() => new Set((data?.beans ?? []).filter((bean) => bean.archived).map((bean) => bean.id)), [data]);

  // As the batch picker finds one (`batchMatches`): each word in its Bean's name, its roaster or its Batch Code, ignoring case.
  const views = batches && listViews(batches, (batch) => batchDone(batch, archivedBeans) !== null, (batch) => batchMatches(batch, view.search), view.second);
  const shown = views?.shown ?? [];
  const searched = view.search.trim() !== "";

  return (
    <section className="grid gap-6">
      <div className="grid gap-1">
        <PageTitleWithInfo title="Bean Batches">
          <p>
            The Bean Batches in the Library. A batch entered on a tablet is at that tablet's Location, and is written, with its
            Bean, to every tablet there. Archiving it on a tablet finishes it at that tablet's Location. A batch's remaining
            weight at a Location is the weight last entered there, here or on a tablet, less the dose of each Shot pulled
            there with it since; one with no weight entered is not tracked there.
          </p>
          <p>
            A batch's Batch Code is the roaster's own identifier for it, as on its label, which no other batch that is not
            Archived holds. The search finds a batch by its Bean, its roaster or its Batch Code.
          </p>
        </PageTitleWithInfo>
        <LibraryNav />
        <ListToolbar
          label="Bean Batches"
          action={mayChange && <NewBatchDialog beans={data?.beans} />}
          find="Find a batch"
          placeholder="Bean, roaster or Batch Code"
          view={view}
          about={<>A finished batch is at no Location now. An Archived batch, or one whose Bean is Archived, is offered nowhere and is on no tablet's list. They are kept so past Shots still name them.</>}
          names={["Current", "Finished and Archived"]}
          counts={views?.counts}
          count={views && foundText(view.search, shown.length, views.of, "batch", "batches")}
          elsewhere={views && searched && views.elsewhere > 0 ? (view.second ? matchToo(views.elsewhere, "current batch", "current batches") : matchToo(views.elsewhere, "finished or Archived batch", "finished or Archived batches")) : undefined}
        />
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {batches?.length === 0 && <p className="text-muted-foreground">No Bean Batches yet. They join the Library as tablets at a Location report them, or as they are created here.</p>}
      {restoring.notice}
      {views && batches.length > 0 && views.of === 0 && <p className="text-muted-foreground">{view.second ? "No batch is finished or Archived." : <>Every batch is <OtherView view={view}>finished or Archived</OtherView>.</>}</p>}
      {shown.length > 0 && view.second && (
        <div className="min-w-0 rounded-lg border">
          <Table aria-label="Finished and Archived Bean Batches">
            <TableHeader>
              <TableRow>
                <TableHead>Batch</TableHead>
                <TableHead>Batch Code</TableHead>
                <TableHead>Status</TableHead>
                {mayChange && (
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((batch) => {
                const done = batchDone(batch, archivedBeans);
                return (
                  <TableRow key={batch.id}>
                    <TableCell className="whitespace-normal">
                      <BatchCell batch={batch} id={batch.id} code={false} />
                    </TableCell>
                    <TableCell className="font-mono font-medium">{batch.batchCode ?? <span className="font-sans font-normal text-muted-foreground">-</span>}</TableCell>
                    <TableCell>
                      {done === "bean-archived" ? (
                        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <Badge variant="secondary">Bean Archived</Badge>
                          <Link to={`/library/beans/${batch.bean.id}`} className="underline underline-offset-4">
                            {batch.bean.name ?? "Unnamed Bean"}
                          </Link>
                        </span>
                      ) : (
                        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <Badge variant={done === "archived" ? "secondary" : "outline"}>{done === "archived" ? "Archived" : "Finished"}</Badge>
                          {/* The day it was Archived, and by what, where the server says (#740). */}
                          {done === "archived" && archivedDay(batch) !== undefined && <span className="text-muted-foreground">on {archivedDay(batch)}</span>}
                        </span>
                      )}
                    </TableCell>
                    {mayChange && (
                      <TableCell className="text-right">
                        {/* An Archived one alone: a finished batch is put back at a Location on its page, and a batch of an Archived Bean by restoring its Bean. */}
                        {done === "archived" && <RestoreButton restoring={restoring} path={`/bean-batches/${batch.id}`} name={batchWords(batch)} />}
                      </TableCell>
                    )}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
      {shown.length > 0 && !view.second && (
        <div className="min-w-0 rounded-lg border">
          <Table aria-label="Bean Batches">
            <TableHeader>
              <TableRow>
                <TableHead>Batch</TableHead>
                <TableHead>Batch Code</TableHead>
                <TableHead>Roaster</TableHead>
                <TableHead>At</TableHead>
                <TableHead className="text-right">Remaining in all</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((batch) => (
                <TableRow key={batch.id} className="align-top">
                  <TableCell className="whitespace-normal">
                    <BatchCell batch={batch} id={batch.id} code={false} />
                  </TableCell>
                  <TableCell className="font-mono font-medium">{batch.batchCode ?? <span className="font-sans font-normal text-muted-foreground">-</span>}</TableCell>
                  <TableCell>{batch.bean.roaster ?? <span className="text-muted-foreground">-</span>}</TableCell>
                  <TableCell className="whitespace-normal">
                    {batch.locations.length === 0
                      ? "Nowhere"
                      : atLines(batch.locations).map((here) => (
                          <div key={here.id}>
                            {here.name}
                            {here.weight !== undefined && <span className="text-muted-foreground"> {here.weight}</span>}
                          </div>
                        ))}
                  </TableCell>
                  <TableCell className={`text-right tabular-nums ${batch.locations.some((here) => here.remainingWeight !== null) ? "" : "text-muted-foreground"}`}>{totalText(batch) ?? "-"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}
