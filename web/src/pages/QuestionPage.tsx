import { useEffect, useState } from "react";
import { Link, useLocation, useParams } from "react-router";
import { Field, Fields } from "@/components/fields";
import { CardTitleWithInfo } from "@/components/info-tip";
import { QuestionEnded } from "@/components/questions";
import type { ListState } from "@/components/record-lists";
import { OrNone, recordTime } from "@/components/records";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ApiError, api, type Question, type QuestionSummary } from "@/lib/api";
import { failureText, tokenCount, tokensIn } from "@/lib/questions";

interface QuestionData {
  question: Question;
  /** Its Conversation, itself included, oldest first. */
  conversation: QuestionSummary[];
}

/** How often a Question still being answered is read again, for its answer so far. */
const RUNNING_POLL_MS = 2_000;

/**
 * One Question (#773): its Conversation in order, each Question with its
 * answer, the tools the built-in assistant called for it with their inputs,
 * its tokens, its model and the House Guidance in force as it was asked.
 * Nothing here changes anything.
 */
export function QuestionPage() {
  const { id = "" } = useParams();
  return <QuestionDetails key={id} id={id} />;
}

function QuestionDetails({ id }: { id: string }) {
  const state = useLocation().state as ListState | null;
  const [data, setData] = useState<QuestionData>();
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string>();

  // A Question that has ended never changes, so it is read once; one still being answered is read again until it ends.
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      api<QuestionData>("GET", `/questions/${encodeURIComponent(id)}`).then(
        (loaded) => {
          if (!current) return;
          setData(loaded);
          setError(undefined);
          if (loaded.conversation.some((each) => each.ended === null)) timer = setTimeout(load, RUNNING_POLL_MS);
        },
        (caught: unknown) => {
          if (!current) return;
          if (caught instanceof ApiError && caught.status === 404) setNotFound(true);
          else {
            setError(caught instanceof Error ? caught.message : "The Question could not be loaded");
            timer = setTimeout(load, RUNNING_POLL_MS);
          }
        },
      );
    void load();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [id]);

  const back = (
    <Link to={`/questions${state?.list ?? ""}`} className="text-sm text-muted-foreground hover:text-foreground">
      ← Questions
    </Link>
  );
  if (notFound) {
    return (
      <section className="grid gap-4">
        {back}
        <p role="alert">There is no such Question. Its Machine may have been deleted.</p>
      </section>
    );
  }
  if (!data) {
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

  const { question, conversation } = data;
  const time = recordTime(question.askedAt, question);
  const failure = failureText(question.ended, question.reason);
  return (
    <section className="grid grid-cols-1 gap-6">
      {back}
      <div className="grid gap-1">
        <h1 className="text-2xl font-semibold">Question from {time}</h1>
        <p className="text-muted-foreground">
          Asked on {question.machine.name} at {question.location.name}
          {question.barista ? `, by ${question.barista}` : ""}
        </p>
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>
              <h2>Question</h2>
            </CardTitle>
            <CardDescription>
              Times in {question.location.name}'s time zone, {question.location.timeZone}.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Fields label="Question">
              <Field term="Asked">{time}</Field>
              <Field term="Ended">
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <QuestionEnded question={question} />
                  {question.endedAt && <span>{recordTime(question.endedAt, question)}</span>}
                </span>
                {failure && <span className="block text-muted-foreground">It failed because {failure}.</span>}
                {question.ended === null && <span className="block text-muted-foreground">It is still being answered. Its answer so far is below.</span>}
              </Field>
              <Field term="Location">{question.location.name}</Field>
              <Field term="Machine">
                <Link to={`/machines/${question.machine.id}`} className="underline-offset-4 hover:underline">
                  {question.machine.name}
                </Link>
              </Field>
              <Field term="Barista">
                <OrNone>{question.barista ?? undefined}</OrNone>
              </Field>
              <Field term="Language">{question.language}</Field>
              <Field term="Shot in the graph">
                {question.shotId === null ? (
                  <span className="text-muted-foreground">None</span>
                ) : (
                  <Link to={`/shots/${encodeURIComponent(question.shotId)}`} className="underline-offset-4 hover:underline">
                    {question.shotId}
                  </Link>
                )}
              </Field>
            </Fields>
          </CardContent>
        </Card>

        <Card role="region" aria-label="Model and tokens">
          <CardHeader>
            <CardTitleWithInfo title="Model and tokens">
              <p>The model that was asked, and what the model provider counted over every request this Question made.</p>
              <p>
                Tokens in is everything sent to the model: the instructions, the tools, the snapshot of the Machine, what the
                tools returned and the Question. The provider keeps what requests repeat in a cache: what it read from there
                costs less, and what it wrote there costs a little more, once.
              </p>
            </CardTitleWithInfo>
          </CardHeader>
          <CardContent>
            <Fields label="Model and tokens">
              <Field term="Model">
                <OrNone>{question.model || undefined}</OrNone>
              </Field>
              <Field term="Tokens in">{tokenCount(tokensIn(question))}</Field>
              <Field term="Read from cache">{tokenCount(question.cacheReadTokens)}</Field>
              <Field term="Written to cache">{tokenCount(question.cacheWriteTokens)}</Field>
              <Field term="Not cached">{tokenCount(question.inputTokens)}</Field>
              <Field term="Tokens out">{tokenCount(question.outputTokens)}</Field>
            </Fields>
          </CardContent>
        </Card>
      </div>

      <Card role="region" aria-label="Conversation">
        <CardHeader>
          <CardTitleWithInfo title="Conversation">
            <p>This Question and its follow-ups on the same tablet, oldest first, each with what the built-in assistant answered.</p>
            <p>An answer is shown as it was written, with the marks the tablet draws as bold and bullets left in.</p>
          </CardTitleWithInfo>
        </CardHeader>
        <CardContent>
          <ol aria-label="Conversation" className="grid gap-4">
            {conversation.map((each) => (
              <ConversationQuestion key={each.id} asked={each} opened={each.id === question.id} alone={conversation.length === 1} list={state?.list} />
            ))}
          </ol>
        </CardContent>
      </Card>

      <Card role="region" aria-label="Tool calls">
        <CardHeader>
          <CardTitleWithInfo title="Tool calls">
            <p>Each tool the built-in assistant called to answer this Question, in order, with the input the model gave it. What a tool returned is not kept.</p>
          </CardTitleWithInfo>
        </CardHeader>
        <CardContent>
          {question.toolCalls.length === 0 ? (
            <p className="text-sm text-muted-foreground">{question.ended === null ? "It has called no tools so far." : "It called no tools."}</p>
          ) : (
            <ol aria-label="Tool calls" className="grid grid-cols-1 gap-3">
              {question.toolCalls.map((call, index) => (
                <li key={index} className="grid grid-cols-1 gap-1">
                  <span className="text-sm">
                    <span className="text-muted-foreground tabular-nums">{index + 1}.</span> <code className="font-medium">{call.name}</code>
                  </span>
                  <pre className="max-h-64 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(call.input, null, 2)}</pre>
                </li>
              ))}
            </ol>
          )}
        </CardContent>
      </Card>

      <Card role="region" aria-label="House Guidance">
        <CardHeader>
          <CardTitleWithInfo title="House Guidance">
            <p>{question.location.name}'s own text as the model was given it with this Question. A change made to it since is not shown here.</p>
          </CardTitleWithInfo>
        </CardHeader>
        <CardContent>
          {question.houseGuidance === "" ? (
            <p className="text-sm text-muted-foreground">{question.location.name} had no House Guidance then.</p>
          ) : (
            <p className="text-sm wrap-anywhere whitespace-pre-wrap">{question.houseGuidance}</p>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

/** One Question of the Conversation, with its answer as text: the one opened is marked, and each other links to its own page. */
function ConversationQuestion({ asked, opened, alone, list }: { asked: QuestionSummary; opened: boolean; alone: boolean; list: string | undefined }) {
  const time = recordTime(asked.askedAt, asked);
  const failure = failureText(asked.ended, asked.reason);
  return (
    <li className={`grid grid-cols-1 gap-2 rounded-lg border p-3 ${opened && !alone ? "border-foreground/40" : ""}`} aria-current={opened ? "true" : undefined}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {opened ? (
          <span className="font-medium">{time}</span>
        ) : (
          <Link to={`/questions/${asked.id}`} state={{ list } satisfies ListState} className="font-medium underline-offset-4 hover:underline">
            {time}
          </Link>
        )}
        <QuestionEnded question={asked} />
        {opened && !alone && <Badge variant="outline">This Question</Badge>}
      </div>
      <p className="font-medium wrap-anywhere whitespace-pre-wrap">{asked.question}</p>
      {asked.answer === "" ? (
        <p className="text-sm text-muted-foreground">{asked.ended === null ? "No answer has been written yet." : "No answer was written."}</p>
      ) : (
        <p className="text-sm wrap-anywhere whitespace-pre-wrap">{asked.answer}</p>
      )}
      {failure && <p className="text-sm text-muted-foreground">It failed because {failure}.</p>}
    </li>
  );
}
