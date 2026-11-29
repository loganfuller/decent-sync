import { useCallback } from "react";
import { Link } from "react-router";
import { CardTitleWithInfo, PageTitleWithInfo } from "@/components/info-tip";
import { QuestionEnded } from "@/components/questions";
import { ListPagination, type ListState, type RecordList, RecordFilterBar, useRecordFilters, useRecordList } from "@/components/record-lists";
import { OrNone, recordTime } from "@/components/records";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { type QuestionPage as QuestionListPage, type QuestionTotals, api } from "@/lib/api";
import { sumOf, tokenCount, tokensIn } from "@/lib/questions";
import { usePolled } from "@/lib/use-polled";

/** The filters the Questions list has: every Question is a Machine's at a Location, so no Pending Machine's. */
const QUESTION_FILTERS = ["locationId", "machineId", "from", "to", "period"] as const;

/**
 * Every Question a barista asked on a tablet (#773), newest first, across
 * every Location, with the date presets and filters the record lists have,
 * and each Location's tokens over what the filters give. Every account
 * reads it, and nothing on it changes anything.
 */
export function QuestionsPage() {
  const list = useRecordList<QuestionListPage>("/questions", QUESTION_FILTERS, (page) => page.questions);
  const { data, error } = list;
  const { filters, error: filtersError } = useRecordFilters(list, { placed: true });

  return (
    // One column no wider than the page, so a wide table scrolls rather than widening it.
    <section className="grid grid-cols-1 gap-4">
      <div className="grid gap-1">
        <PageTitleWithInfo title="Questions">
          <p>
            Every Question a barista asked on a tablet, with the built-in assistant's answer, newest first. Times are shown in
            the time zone of the Location each was asked at, and dates are read in it too.
          </p>
          <p>A Location answers Questions once an Admin switches that on in its settings.</p>
        </PageTitleWithInfo>
      </div>

      <RecordFilterBar
        list={list}
        noun="Question"
        filters={filters}
        error={filtersError}
        description="Dates and times are read in each Question's Location's time zone, so 7:00 means 7:00 wherever it was asked. To includes the whole of its day unless a time is given."
      />

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {data?.total === 0 && <p className="text-muted-foreground">{list.filtered ? "No Questions match these filters." : "No Questions yet."}</p>}
      {data && data.total > 0 && <TokenTotals list={list} />}
      {data && data.questions.length > 0 && (
        <>
          <div className="rounded-lg border">
            <Table aria-label="Questions">
              <TableHeader>
                <TableRow>
                  <TableHead>Asked</TableHead>
                  <TableHead>Location</TableHead>
                  <TableHead>Machine</TableHead>
                  <TableHead>Barista</TableHead>
                  <TableHead>Ended</TableHead>
                  <TableHead>Question</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.questions.map((question) => (
                  <TableRow key={question.id}>
                    <TableCell className="font-medium">
                      <Link to={`/questions/${question.id}`} state={{ list: list.search } satisfies ListState} className="underline-offset-4 hover:underline">
                        {recordTime(question.askedAt, question)}
                      </Link>
                    </TableCell>
                    <TableCell className="min-w-28 whitespace-normal">{question.location.name}</TableCell>
                    <TableCell className="min-w-28 whitespace-normal">
                      <Link to={`/machines/${question.machine.id}`} className="underline-offset-4 hover:underline">
                        {question.machine.name}
                      </Link>
                    </TableCell>
                    <TableCell>
                      <OrNone>{question.barista ?? undefined}</OrNone>
                    </TableCell>
                    <TableCell>
                      <QuestionEnded question={question} />
                    </TableCell>
                    {/* Its start: two lines of it, the rest on its own page. */}
                    <TableCell className="max-w-md min-w-56 whitespace-normal">
                      <span className="line-clamp-2 wrap-anywhere">{question.question}</span>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <ListPagination list={list} noun="Questions" />
        </>
      )}
    </section>
  );
}

/**
 * Each Location's Questions and their tokens over everything the list's
 * filters give, not the page shown alone, and their sum where more than one
 * Location has any.
 */
function TokenTotals({ list }: { list: RecordList<QuestionListPage> }) {
  const { filterQuery } = list;
  const load = useCallback(() => api<{ totals: QuestionTotals[] }>("GET", `/questions/totals${filterQuery ? `?${filterQuery}` : ""}`), [filterQuery]);
  const { data, error } = usePolled(load);
  const sum = data && data.totals.length > 1 ? sumOf(data.totals) : undefined;

  return (
    <Card role="region" aria-label="Tokens by Location">
      <CardHeader>
        <CardTitleWithInfo title="Tokens by Location">
          <p>What the model provider counted for the Questions these filters give, at each Location: every page of them, not this one alone.</p>
          <p>
            Tokens in is everything sent to the model: the instructions, the tools, the snapshot of the Machine, what the tools
            returned and the Question. From cache is the part of it the provider had kept from an earlier request, which costs
            less. Tokens out is what the model wrote, its thinking included.
          </p>
        </CardTitleWithInfo>
      </CardHeader>
      <CardContent>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {data && (
          <div className="rounded-lg border">
            <Table aria-label="Tokens by Location" className="tabular-nums">
              <TableHeader>
                <TableRow>
                  <TableHead>Location</TableHead>
                  <TableHead className="text-right">Questions</TableHead>
                  <TableHead className="text-right">Tokens in</TableHead>
                  <TableHead className="text-right">From cache</TableHead>
                  <TableHead className="text-right">Tokens out</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.totals.map((total) => (
                  <TableRow key={total.location.id}>
                    <TableCell className="font-medium">{total.location.name}</TableCell>
                    <TotalCells total={total} />
                  </TableRow>
                ))}
              </TableBody>
              {sum && (
                <TableFooter>
                  <TableRow>
                    <TableCell className="font-medium">Every Location</TableCell>
                    <TotalCells total={sum} />
                  </TableRow>
                </TableFooter>
              )}
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function TotalCells({ total }: { total: Omit<QuestionTotals, "location"> }) {
  return (
    <>
      <TableCell className="text-right">{tokenCount(total.questions)}</TableCell>
      <TableCell className="text-right">{tokenCount(tokensIn(total))}</TableCell>
      <TableCell className="text-right">{tokenCount(total.cacheReadTokens)}</TableCell>
      <TableCell className="text-right">{tokenCount(total.outputTokens)}</TableCell>
    </>
  );
}
