import { ArchivedCell, ArchivedHead, ArchivedUnder } from "@/components/archived";
import { latestArchivedFirst } from "@/lib/archived";
import { useCallback } from "react";
import { Link } from "react-router";
import { useMayChange } from "@/auth";
import { LibraryNav } from "@/components/bean-batches";
import { BeanBadges, beanName, offeredAtText } from "@/components/beans";
import { PageTitleWithInfo } from "@/components/info-tip";
import { NewBeanDialog } from "@/components/library-forms";
import { ListToolbar, OtherView, RestoreButton, useListView, useRestore } from "@/components/list-toolbar";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, type BeanSummary } from "@/lib/api";
import { beanBatchesCells } from "@/lib/remaining-weight";
import { ARCHIVED_VIEW, foundText, listViews, matchToo, wordsMatch } from "@/lib/list-views";
import { DETAILS_POLL_MS, usePolled } from "@/lib/use-polled";

/**
 * The Library's Beans and where each is offered, found by name or roaster,
 * each with how many of its batches are at a Location and what they hold in
 * all, as the server counts them (#764).
 * It opens on those not Archived, one offered nowhere among them, and lists
 * the Archived ones in a view of their own, each restored from its row
 * (#738). Beans join the Library from tablets, or are created here.
 */
export function BeansPage() {
  const mayChange = useMayChange();
  const load = useCallback(async () => (await api<{ beans: BeanSummary[] }>("GET", "/beans")).beans, []);
  const { data: beans, error, reload } = usePolled(load, DETAILS_POLL_MS);
  const view = useListView(ARCHIVED_VIEW);
  const restoring = useRestore(reload);
  const views = beans && listViews(beans, (bean) => bean.archived, (bean) => wordsMatch([bean.name, bean.roaster], view.search), view.second);
  // The Archived view lists the latest Archived first, and those with no day last (#740).
  const shown = view.second ? latestArchivedFirst(views?.shown ?? []) : (views?.shown ?? []);
  const searched = view.search.trim() !== "";

  return (
    <section className="grid gap-6">
      <div className="grid gap-1">
        <PageTitleWithInfo title="Beans">
          <p>
            The coffees in the Library. A Bean entered on a tablet joins the Library at that tablet's Location, or becomes
            the Bean already there with the same roaster and name, and is written to every tablet at that Location. Once it
            has a batch at a Location, it is offered there while one of its batches is. A Bean created here is offered once a
            batch of it is added at a Location.
          </p>
        </PageTitleWithInfo>
        <LibraryNav />
        <ListToolbar
          label="Beans"
          action={mayChange && <NewBeanDialog />}
          find="Find a Bean"
          placeholder="Name or roaster"
          view={view}
          about={<>Archived Beans are offered nowhere and are on no tablet's list. They are kept so past Shots still name them.</>}
          counts={views?.counts}
          count={views && foundText(view.search, shown.length, views.of, "Bean", "Beans")}
          elsewhere={views && searched && views.elsewhere > 0 ? (view.second ? matchToo(views.elsewhere, "current Bean", "current Beans") : matchToo(views.elsewhere, "Archived Bean", "Archived Beans")) : undefined}
        />
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {beans?.length === 0 && <p className="text-muted-foreground">No Beans yet. They join the Library as tablets at a Location report them, or as they are created here.</p>}
      {restoring.notice}
      {views && beans.length > 0 && views.of === 0 && <p className="text-muted-foreground">{view.second ? "No Bean is Archived." : <>Every Bean is <OtherView view={view}>Archived</OtherView>.</>}</p>}
      {shown.length > 0 && view.second && (
        <div className="min-w-0 rounded-lg border">
          <Table aria-label="Archived Beans">
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Roaster</TableHead>
                <ArchivedHead />
                {mayChange && (
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((bean) => (
                <TableRow key={bean.id}>
                  <TableCell className="font-medium">
                    <Link to={`/library/beans/${bean.id}`} className="underline-offset-4 hover:underline">
                      {beanName(bean)}
                    </Link>
                    <ArchivedUnder item={bean} />
                  </TableCell>
                  <TableCell>{bean.roaster ?? <span className="text-muted-foreground">-</span>}</TableCell>
                  <ArchivedCell item={bean} />
                  {mayChange && (
                    <TableCell className="text-right">
                      <RestoreButton restoring={restoring} path={`/beans/${bean.id}`} name={beanName(bean)} />
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {shown.length > 0 && !view.second && (
        <div className="min-w-0 rounded-lg border">
          <Table aria-label="Beans">
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Roaster</TableHead>
                <TableHead>Offered at</TableHead>
                <TableHead>Created at</TableHead>
                <TableHead>Attention</TableHead>
                <TableHead className="text-right">Batches</TableHead>
                <TableHead className="text-right">Remaining in all</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((bean) => {
                const held = beanBatchesCells(bean);
                return (
                  <TableRow key={bean.id}>
                    <TableCell className="font-medium">
                      <Link to={`/library/beans/${bean.id}`} className="underline-offset-4 hover:underline">
                        {beanName(bean)}
                      </Link>
                    </TableCell>
                    <TableCell>{bean.roaster ?? <span className="text-muted-foreground">-</span>}</TableCell>
                    <TableCell>{offeredAtText(bean)}</TableCell>
                    <TableCell>{bean.createdLocation?.name ?? <span className="text-muted-foreground">-</span>}</TableCell>
                    <TableCell>
                      <BeanBadges bean={bean} />
                    </TableCell>
                    <TableCell className={`text-right tabular-nums ${held.batches === undefined ? "text-muted-foreground" : ""}`}>{held.batches ?? "-"}</TableCell>
                    <TableCell className={`text-right tabular-nums ${typeof bean.totalRemainingWeight === "number" && held.remaining !== undefined ? "" : "text-muted-foreground"}`}>{held.remaining ?? "-"}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}
