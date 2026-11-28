import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { useMayChange } from "@/auth";
import { ArchivedBanner, HiddenRows, ListBack } from "@/components/archived";
import { BatchCode } from "@/components/batch-name";
import { BeanBadges, beanName, offeredAtText } from "@/components/beans";
import { ItemHistoryCard } from "@/components/item-history";
import { Field, Fields } from "@/components/fields";
import { CardTitleWithInfo } from "@/components/info-tip";
import { ItemShotsCard } from "@/components/item-shots";
import { ArchiveButton, BEAN_FIELDS, ContentForm, DeleteButton, NewBatchDialog } from "@/components/library-forms";
import { formatTime } from "@/components/machines";
import { OrNone } from "@/components/records";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardHeader } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ApiError, api, type Bean, type BeanBatchSummary } from "@/lib/api";
import { batchIsCurrent, batchStatus, hiddenLine } from "@/lib/archived";
import { batchCodeOf, batchOfBeanText, recordedDayText } from "@/lib/batch-name";
import { LIBRARY_KINDS } from "@/lib/library-kinds";
import { atLines, batchesCountText, totalText } from "@/lib/remaining-weight";

/** The content fields a Bean's page names, in Decaid's order, with how each is shown. */
const CONTENT: [key: string, term: string][] = [
  ["species", "Species"],
  ["country", "Country"],
  ["region", "Region"],
  ["producer", "Producer"],
  ["variety", "Variety"],
  ["altitude", "Altitude"],
  ["processing", "Processing"],
  ["notes", "Notes"],
];

/**
 * One Bean: its batches first (#732), then what it is and where it is
 * offered, and other Beans that may be the same coffee. Its Batches card
 * (`BatchesCard`) says beside its title how many of them are at a Location
 * and what they hold in all, and has New Batch in its heading: the Bean is
 * said once, by the page. An Archived Bean's leads with the banner that says
 * so and restores it (#740).
 */
export function BeanPage() {
  const { id = "" } = useParams();
  return <BeanDetails key={id} id={id} />;
}

function BeanDetails({ id }: { id: string }) {
  const mayChange = useMayChange();
  const [bean, setBean] = useState<Bean>();
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string>();
  // An edit here changes the item, so it is loaded again, with its history.
  const [changes, setChanges] = useState(0);
  const [editing, setEditing] = useState(false);
  const changed = () => setChanges((count) => count + 1);

  useEffect(() => {
    let current = true;
    api<{ bean: Bean }>("GET", `/beans/${encodeURIComponent(id)}`).then(
      ({ bean }) => current && setBean(bean),
      (caught: unknown) => {
        if (!current) return;
        if (caught instanceof ApiError && caught.status === 404) setNotFound(true);
        else setError(caught instanceof Error ? caught.message : "The Bean could not be loaded");
      },
    );
    return () => {
      current = false;
    };
  }, [id, changes]);

  const back = <ListBack kind="bean" archived={bean?.archived} />;
  if (notFound) {
    return (
      <section className="grid gap-4">
        {back}
        <p role="alert">There is no such Bean.</p>
      </section>
    );
  }
  if (!bean) {
    return (
      <section className="grid gap-4">
        {back}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
      </section>
    );
  }

  return (
    <section className="grid gap-6">
      {back}
      <div className="grid gap-1">
        <h1 className="flex items-center gap-2 text-2xl font-semibold">
          {beanName(bean)} <BeanBadges bean={bean} />
        </h1>
        <p className="text-muted-foreground">{bean.roaster ?? "No roaster recorded"}</p>
      </div>
      <ArchivedBanner kind="bean" item={bean} path={`/beans/${id}`} mayRestore={mayChange} onDone={changed} />
      {mayChange && (
        <div className="flex flex-wrap items-start gap-2">
          <ArchiveButton path={`/beans/${id}`} name={beanName(bean)} archived={bean.archived} naming={{ recipes: bean.recipes, kind: "bean" }} onDone={changed} />
          <DeleteButton path={`/beans/${id}`} name={beanName(bean)} what="Its batches are deleted with it." back="/library/beans" />
        </div>
      )}

      <BatchesCard bean={bean} mayChange={mayChange} />

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitleWithInfo title="In the Library">
              <p>
                Offered where one of its batches is, and, with no batch there yet, where a tablet created it or entered it
                too.
              </p>
            </CardTitleWithInfo>
          </CardHeader>
          <CardContent>
            <Fields label="In the Library">
              <Field term="Offered at">{offeredAtText(bean)}</Field>
              <Field term="Created at">
                <OrNone>{bean.createdLocation?.name}</OrNone>
              </Field>
              <Field term="Joined">{formatTime(bean.createdAt)}</Field>
            </Fields>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitleWithInfo title="Coffee">
              <p>As it was created, with the edits made since, on tablets or here.</p>
            </CardTitleWithInfo>
          </CardHeader>
          <CardContent className="grid gap-4">
            {/* Closed if the account may no longer save it, as when an Admin made it a Viewer meanwhile. */}
            {editing && mayChange ? (
              <ContentForm
                label="Edit the coffee"
                fields={BEAN_FIELDS}
                content={bean.content}
                path={`/beans/${id}`}
                onCancel={() => setEditing(false)}
                onSaved={() => {
                  setEditing(false);
                  changed();
                }}
              />
            ) : (
            <>
            <Fields label="Coffee">
              <Field term="Roaster">
                <OrNone>{bean.roaster ?? undefined}</OrNone>
              </Field>
              <Field term="Name">
                <OrNone>{bean.name ?? undefined}</OrNone>
              </Field>
              <Field term="Decaf">{decafText(bean.content)}</Field>
              {CONTENT.map(([key, term]) => (
                <Field key={key} term={term}>
                  <OrNone>{contentText(bean.content[key])}</OrNone>
                </Field>
              ))}
            </Fields>
            {mayChange && (
              <div>
                <Button variant="outline" aria-label="Edit the coffee" onClick={() => setEditing(true)}>
                  Edit
                </Button>
              </div>
            )}
            </>
            )}
          </CardContent>
        </Card>
      </div>

      {bean.likelyDuplicates.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitleWithInfo title="Likely duplicates">
              <p>
                Other Beans, not Archived, with the same roaster and name. Beans are matched only when a tablet first reports
                them, so these were kept apart. Archive all but one to settle them.
              </p>
            </CardTitleWithInfo>
          </CardHeader>
          <CardContent>
            <ul aria-label="Likely duplicates" className="grid gap-1 text-sm">
              {bean.likelyDuplicates.map((other) => (
                <li key={other.id}>
                  <Link to={`/library/beans/${other.id}`} className="underline-offset-4 hover:underline">
                    {beanName(other)}
                  </Link>{" "}
                  <span className="text-muted-foreground">{other.roaster}</span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <ItemShotsCard kind="bean" id={id} />

      <ItemHistoryCard key={changes} kind="bean" id={id} />
    </section>
  );
}

/**
 * A Bean's Batches card (#732, #740): its batches that are at a Location now
 * and not Archived, each by the day it was roasted, which links to it, its
 * Batch Code, the Locations it is at and its remaining weight in all. The
 * rest, finished everywhere or Archived, are behind a line at its foot that
 * says how many: shown, each has its Batch Code and its Status, and they are
 * closed each time the page is opened. An Archived Bean's page, which is
 * already where someone asked for it, lists every batch with its Status and
 * has no such line.
 */
function BatchesCard({ bean, mayChange }: { bean: Bean; mayChange: boolean }) {
  const current = bean.archived ? [] : bean.batches.filter(batchIsCurrent);
  const rest = bean.archived ? bean.batches : bean.batches.filter((batch) => !batchIsCurrent(batch));
  return (
    <Card role="region" aria-label="Batches" className="min-w-0">
      <CardHeader>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <CardTitleWithInfo title="Batches">
            <p>Its roasts at a Location now, the latest first, each with its Batch Code, the Locations it is at and its remaining weight at each.</p>
            <p>The line beside the title counts them, and adds up what the Locations that track them hold.</p>
            <p>A batch finished at every Location, or Archived, is behind the line under them, with its Status. An Archived Bean lists every batch that way.</p>
          </CardTitleWithInfo>
          {/* An Archived Bean's batches are at no Location, whatever they were at. */}
          {bean.batches.length > 0 && <p className="text-sm text-muted-foreground tabular-nums">{batchesCountText(current)}</p>}
        </div>
        {mayChange && !bean.archived && (
          <CardAction>
            <NewBatchDialog bean={bean} />
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="grid gap-4">
        {bean.batches.length === 0 ? (
          <p className="text-sm text-muted-foreground">No batches yet.</p>
        ) : bean.archived ? (
          <DoneBatchesTable label="Batches" batches={rest} />
        ) : current.length === 0 ? (
          <p className="text-sm text-muted-foreground">No batch is at a Location now.</p>
        ) : (
          <div className="min-w-0 rounded-lg border">
            <Table aria-label="Batches">
              <TableHeader>
                <TableRow>
                  <TableHead>Roasted</TableHead>
                  <TableHead>Batch Code</TableHead>
                  <TableHead>At</TableHead>
                  <TableHead className="text-right">Remaining in all</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {current.map((batch) => (
                  <TableRow key={batch.id} className="align-top">
                    <TableCell>
                      <RoastedLink batch={batch} />
                    </TableCell>
                    <TableCell>
                      <CodeOrNone batch={batch} />
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      {atLines(batch.locations).map((here) => (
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
        {!bean.archived && (
          <HiddenRows count={rest.length} text={hiddenLine(rest.length, "finished or Archived batch.", "finished or Archived batches.")}>
            <DoneBatchesTable label="Finished and Archived batches" batches={rest} />
          </HiddenRows>
        )}
      </CardContent>
    </Card>
  );
}

/** A batch by the day it was roasted, linked to its page, and named in full for a screen reader, as its day alone leaves its code out. */
function RoastedLink({ batch }: { batch: BeanBatchSummary }) {
  return (
    <Link to={`${LIBRARY_KINDS.beanBatch.pages}/${batch.id}`} aria-label={batchOfBeanText(batch)} className="font-medium underline-offset-4 hover:underline">
      {recordedDayText(batch.roastDate) ?? "No roast date"}
    </Link>
  );
}

function CodeOrNone({ batch }: { batch: BeanBatchSummary }) {
  const code = batchCodeOf(batch);
  return code === undefined ? <span className="text-muted-foreground">-</span> : <BatchCode code={code} plain />;
}

/** Batches with what became of each: its Status, "Finished" with where and when it was last finished, or "Archived" with the day, as far as the server says (`batchStatus`). */
function DoneBatchesTable({ label, batches }: { label: string; batches: BeanBatchSummary[] }) {
  return (
    <div className="min-w-0 rounded-lg border">
      <Table aria-label={label}>
        <TableHeader>
          <TableRow>
            <TableHead>Roasted</TableHead>
            <TableHead>Batch Code</TableHead>
            <TableHead>Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {batches.map((batch) => {
            const { status, detail } = batchStatus(batch);
            return (
              <TableRow key={batch.id} className="align-top">
                <TableCell>
                  <RoastedLink batch={batch} />
                </TableCell>
                <TableCell>
                  <CodeOrNone batch={batch} />
                </TableCell>
                <TableCell className="whitespace-normal">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <Badge variant={status === "Archived" ? "secondary" : "outline"}>{status}</Badge>
                    {detail !== undefined && <span className="text-muted-foreground">{detail}</span>}
                  </span>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

/** A content field as text: a list's items joined, or undefined if it records nothing shown as text. */
function contentText(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() === "" ? undefined : value;
  if (typeof value === "number") return String(value);
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" || typeof item === "number")) {
    return value.join(", ");
  }
  return undefined;
}

function decafText(content: Record<string, unknown>): string {
  if (content.decaf !== true) return "No";
  return typeof content.decafProcess === "string" && content.decafProcess.trim() !== "" ? `Yes, ${content.decafProcess}` : "Yes";
}
