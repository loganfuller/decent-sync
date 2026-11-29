import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { HttpException, Inject, Injectable, Logger } from "@nestjs/common";
import {
  MAX_CONVERSATION_QUESTIONS,
  MAX_PIECE_TEXT_LENGTH,
  type QuestionEnding,
  type QuestionFailure,
  type QuestionPiece,
  type QuestionStep,
  type SkinConversation,
  type SkinQuestionStopped,
  type SkinRefusal,
} from "@decent-sync/protocol";
import { CONFIG } from "../config.module.js";
import { type Config, DEFAULT_QUESTIONS_PER_HOUR, DEFAULT_QUESTION_TIME_LIMIT_SECONDS } from "../config.js";
import type { Prisma } from "../generated/prisma/client.js";
import { type OfferedTool, InProcessTools } from "../mcp/in-process-tools.js";
import { INSTRUCTIONS } from "../mcp/instructions.js";
import { BUILT_IN_ASSISTANT } from "../mcp/token-verifier.js";
import { Notifications, notify } from "../notifications.js";
import { PrismaService } from "../prisma.service.js";
import { BUILT_IN_INSTRUCTIONS, NOT_OFFERED, houseGuidanceBlock } from "./instructions.js";
import { type Conversed, type TokensUsed, type ToolAnswer, converse, providerClient } from "./provider.js";
import { reasonOf, snapshotOf } from "./snapshot.js";

// Questions (ADR-0039, tickets #771 and #772): what a barista asks on a
// tablet, put to a language model by the built-in assistant and kept with its
// answer. A Question is stored as it is asked, in the transaction that found
// it offered to its Machine and within its limits, and answered after that by
// the instance holding the tablet's connection: the model is given the
// earlier Questions of its Conversation as text, a snapshot of the Machine
// and its Location, reads more through the read tools, called in process as
// a Viewer with no account, and its answer goes back to the tablet in pieces
// as it is written. The answer so far is written to the Question's row at
// short intervals, so any instance serves a read of its Conversation, and
// the answer, the tokens it used and each tool call's name and input as it
// ends, however it ends; what the tools returned never is.
//
// What bounds the cost, each decided in PostgreSQL under the Machine's row
// lock, so it holds across instances: one Question in flight for a Machine,
// a number of Questions an hour, counted from the stored rows, and at most
// MAX_CONVERSATION_QUESTIONS in a Conversation. A Question also has a time
// limit: the instance answering it ends it as failed there, and a row left
// with no end a few seconds past it (OVERDUE_GRACE_MS), as by an instance
// that died, is ended as failed by whichever instance next takes a Question
// of its Machine or reads its Conversation, so the Machine is never left
// blocked.

/** How often the answer so far is written to a Question's row while it is answered. */
export const ANSWER_WRITE_MS = 1_000;

/**
 * How long past its time limit a Question's row is left to the instance
 * answering it before any instance ends it (`endOverdue`): that instance's
 * own limit is counted from a little after the row's `asked_at`, once the
 * transaction storing it has committed.
 */
export const OVERDUE_GRACE_MS = 5_000;

/** An earlier Question of a Conversation, as the model is given it again: the text asked and the text answered. */
export interface EarlierQuestion {
  question: string;
  answer: string;
}

/** A Question as stored when it was asked, with what answering it needs. */
export interface AskedQuestion {
  id: string;
  conversationId: string;
  machineId: string;
  location: { id: string; name: string; timeZone: string };
  barista: string | null;
  language: string;
  shotId: string | null;
  text: string;
  /** The Location's House Guidance as it stood then. */
  houseGuidance: string;
  /** The Questions before it in its Conversation that were answered, oldest first; none for one that starts a Conversation. */
  earlier: EarlierQuestion[];
  /** By PostgreSQL's clock. */
  askedAt: Date;
}

/** What is asked: the Question's text, with what its Skin said of the tablet, and the Conversation it follows up in, if any. */
export interface Asking {
  machineId: string;
  tabletId: string;
  locationId: string;
  text: string;
  language: string;
  barista: string | null;
  shotId: string | null;
  conversationId: string | null;
}

/** How a Question ended, with why where it failed. */
type Ended = { ended: "finished" | "stopped" } | { ended: "failed"; reason: QuestionFailure };

/** What ends a Question from outside its conversation with the model, as its abort's reason. */
const STOPPED: Ended = { ended: "stopped" };
const OUT_OF_TIME: Ended = { ended: "failed", reason: "timeLimit" };
const INTERRUPTED: Ended = { ended: "failed", reason: "interrupted" };

@Injectable()
export class QuestionsService {
  private readonly logger = new Logger("Questions");
  private readonly client: Anthropic | null;
  /** The Questions this instance is answering, by id, each with what ends it. */
  private readonly answering = new Map<string, AbortController>();
  /** Whether this instance is stopping: a Question stored as it began is ended as failed without asking the provider. */
  private stopped = false;
  /** The tools the built-in assistant is offered, and so the provider's cached prefix: the same for every Question. */
  private offered: { byName: Map<string, OfferedTool>; tools: Anthropic.Beta.BetaTool[] } | undefined;

  constructor(
    @Inject(CONFIG) private readonly config: Config,
    private readonly prisma: PrismaService,
    private readonly tools: InProcessTools,
    notifications: Notifications,
  ) {
    this.client = config.questions && providerClient(config.questions);
    // A Stop reaches the Question wherever it is answered, this instance included. After listening anew, those asked
    // meanwhile are read from the rows of the Questions this instance is answering.
    notifications.subscribe("question_stops", (questionId) => void this.stopAsked(questionId));
  }

  /** Whether this server answers Questions at all: it has a key for the model provider. Without one, none is offered anywhere. */
  get enabled(): boolean {
    return this.client !== null;
  }

  /** How long a Question may take, in milliseconds. */
  private get timeLimitMs(): number {
    return this.config.questions?.timeLimitMs ?? DEFAULT_QUESTION_TIME_LIMIT_SECONDS * 1000;
  }

  /**
   * Stores a Question as asked, in the transaction that found it offered to
   * its Machine at that Location and holds the Machine's row, with the
   * Location's House Guidance as it stands then, whether or not it follows
   * up in a Conversation begun under other guidance, and the model that will
   * be asked; or says why it is refused, in this order:
   *
   * - `questionInFlight`: another Question of the Machine has no end yet,
   *   and is within its time;
   * - `tooManyQuestions`: the Machine's stored Questions of the last hour,
   *   by PostgreSQL's clock, however they ended, are as many as one may ask;
   * - `noSuchConversation`: the Conversation named holds no Question of this
   *   Machine's;
   * - `conversationFull`: it holds MAX_CONVERSATION_QUESTIONS already.
   *
   * One that names no Conversation starts one of its own.
   */
  async store(db: Prisma.TransactionClient, asking: Asking): Promise<{ question: AskedQuestion } | { refused: SkinRefusal }> {
    await this.endOverdue(db, asking.machineId);
    const [counted] = await db.$queryRaw<{ inFlight: number; lastHour: number }[]>`
      SELECT count(*) FILTER (WHERE ended IS NULL)::int AS "inFlight",
        count(*) FILTER (WHERE asked_at > clock_timestamp() - interval '1 hour')::int AS "lastHour"
      FROM questions
      WHERE machine_id = ${asking.machineId}::uuid AND (ended IS NULL OR asked_at > clock_timestamp() - interval '1 hour')`;
    if (counted!.inFlight > 0) return { refused: "questionInFlight" };
    if (counted!.lastHour >= (this.config.questions?.perHour ?? DEFAULT_QUESTIONS_PER_HOUR)) return { refused: "tooManyQuestions" };

    let earlier: EarlierQuestion[] = [];
    if (asking.conversationId !== null) {
      const before = await db.question.findMany({
        where: { conversationId: asking.conversationId, machineId: asking.machineId },
        orderBy: [{ askedAt: "asc" }, { id: "asc" }],
        select: { question: true, answer: true, ended: true },
      });
      if (before.length === 0) return { refused: "noSuchConversation" };
      if (before.length >= MAX_CONVERSATION_QUESTIONS) return { refused: "conversationFull" };
      // Those the barista was given an answer to, whole or stopped short: one that failed is not replayed, as what it
      // wrote, if anything, is no answer, nor one with no text but white space, which the provider refuses as a turn.
      earlier = before.flatMap(({ question, answer, ended }) => ((ended === "finished" || ended === "stopped") && answer.trim() !== "" ? [{ question, answer }] : []));
    }

    const location = await db.location.findUniqueOrThrow({ where: { id: asking.locationId }, select: { id: true, name: true, timeZone: true, houseGuidance: true } });
    const { houseGuidance, ...at } = location;
    const stored = await db.question.create({
      data: {
        conversationId: asking.conversationId ?? randomUUID(),
        machineId: asking.machineId,
        tabletId: asking.tabletId,
        locationId: asking.locationId,
        barista: asking.barista,
        language: asking.language,
        shotId: asking.shotId,
        question: asking.text,
        model: this.config.questions?.model ?? "",
        houseGuidance,
      },
      select: { id: true, conversationId: true, askedAt: true },
    });
    const { machineId, barista, language, shotId, text } = asking;
    return { question: { ...stored, machineId, location: at, barista, language, shotId, text, houseGuidance, earlier } };
  }

  /**
   * A Machine's Conversation, each Question with its answer as far as it is
   * written and how it ended, oldest first; or null where the Conversation
   * holds no Question of that Machine's, another Machine's among them. A
   * Question still being answered is read from its row, which the instance
   * answering it writes at short intervals, so any instance serves it.
   */
  async conversation(machineId: string, conversationId: string): Promise<SkinConversation | null> {
    await this.endOverdue(this.prisma, machineId);
    const questions = await this.prisma.question.findMany({
      where: { conversationId, machineId },
      orderBy: [{ askedAt: "asc" }, { id: "asc" }],
      select: { id: true, question: true, answer: true, ended: true, failure: true, lastPiece: true, askedAt: true },
    });
    if (questions.length === 0) return null;
    return {
      conversationId,
      questions: questions.map(({ id, question, answer, ended, failure, lastPiece, askedAt }) => ({
        questionId: id,
        question,
        answer,
        ...endedAs(ended, failure),
        lastPiece,
        askedAt: askedAt.toISOString(),
      })),
    };
  }

  /**
   * Asks for a Machine's Question to be stopped: where it is still being
   * answered, its row is marked and every instance told, in one
   * transaction, so the one answering it ends it as stopped, with the
   * answer written until then, and the result says it had no end yet;
   * where it has ended, the result says how. Null for a Question that is
   * none of that Machine's.
   */
  async askStop(machineId: string, questionId: string): Promise<SkinQuestionStopped | null> {
    return this.prisma.$transaction(async (tx) => {
      await this.endOverdue(tx, machineId);
      // The id as the row holds it, which the instance answering the Question knows it by: a Skin may write it in
      // either case.
      const [marked] = await tx.$queryRaw<{ id: string }[]>`
        UPDATE questions SET stop_asked_at = COALESCE(stop_asked_at, clock_timestamp())
        WHERE id = ${questionId}::uuid AND machine_id = ${machineId}::uuid AND ended IS NULL
        RETURNING id::text`;
      if (marked) {
        await notify(tx, "question_stops", marked.id);
        return { questionId: marked.id, ended: null };
      }
      const question = await tx.question.findFirst({ where: { id: questionId, machineId }, select: { id: true, ended: true, failure: true } });
      return question && { questionId: question.id, ...endedAs(question.ended, question.failure) };
    });
  }

  /**
   * Answers a stored Question, giving `push` each piece of the answer as it
   * comes, numbered from 1: a step for each tool called, the text as it is
   * written, and one end, after the Question's row holds how it ended. It
   * ends as stopped where its tablet asked (`askStop`), and as failed, with
   * why, on any failure, past its time limit and as this instance stops,
   * each with whatever was written before. The answer so far is written to
   * its row every ANSWER_WRITE_MS. It never rejects, and runs to its end
   * whether or not anything still takes its pieces.
   */
  async answer(question: AskedQuestion, push: (piece: QuestionPiece) => void): Promise<void> {
    const stop = new AbortController();
    if (this.stopped) stop.abort(INTERRUPTED);
    this.answering.set(question.id, stop);
    const outOfTime = setTimeout(() => stop.abort(OUT_OF_TIME), this.timeLimitMs);
    let number = 0;
    const send = (piece: { piece: "step"; step: QuestionStep } | { piece: "text"; text: string } | ({ piece: "end" } & Ended)) => {
      try {
        push({ type: "questionPiece", questionId: question.id, number: ++number, ...piece });
      } catch (error) {
        this.logger.warn(`Could not send a piece of Question ${question.id}: ${String(error)}`);
      }
    };
    const used: TokensUsed = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const toolCalls: { name: string; input: unknown }[] = [];
    let answer = "";
    /** How many tool calls had been made as text was last written. */
    let textAfter = 0;

    // The answer so far, written down while it grows, one write at a time: a read of the Conversation, by any
    // instance, gives it with the number of the last piece it holds.
    let writtenDown = "";
    let writingDown: Promise<void> | undefined;
    const writeDown = setInterval(() => {
      if (writingDown || answer === writtenDown) return;
      const [text, piece] = [answer, number];
      writingDown = this.prisma.$executeRaw`UPDATE questions SET answer = ${storable(text)}, last_piece = ${piece} WHERE id = ${question.id}::uuid AND ended IS NULL`
        .then(
          () => void (writtenDown = text),
          (error: unknown) => this.logger.warn(`Could not write down the answer so far of Question ${question.id}: ${String(error)}`),
        )
        .finally(() => (writingDown = undefined));
    }, ANSWER_WRITE_MS);

    let ended: Ended = { ended: "failed", reason: "serverError" };
    try {
      const { detail, ...conversed }: Conversed & { detail?: string } = await this.converse(question, stop.signal, used, toolCalls, {
        text: (text) => {
          // A turn's text after another's, as after a tool call, starts a paragraph of its own.
          const written = answer !== "" && toolCalls.length > textAfter ? `\n\n${text}` : text;
          textAfter = toolCalls.length;
          answer += written;
          for (let at = 0; at < written.length; at += MAX_PIECE_TEXT_LENGTH) send({ piece: "text", text: written.slice(at, at + MAX_PIECE_TEXT_LENGTH) });
        },
        step: (step) => send({ piece: "step", step }),
      });
      ended = conversed;
      if (conversed.ended === "failed") this.logger.warn(`Question ${question.id} failed (${conversed.reason}): ${detail ?? "no more is known"}`);
    } catch (error) {
      // Ended from outside, which says how; or something of the server's own went wrong.
      if (stop.signal.aborted) ended = stop.signal.reason as Ended;
      else this.logger.warn(`Question ${question.id} failed: ${describe(error)}`);
    }
    clearTimeout(outOfTime);
    clearInterval(writeDown);
    await writingDown;
    try {
      // The model's text and a tool call's input may hold what PostgreSQL can't store (`storable`). The end piece is
      // numbered after every piece sent, so the row's answer holds them all.
      const stored = await this.prisma.$executeRaw`
        UPDATE questions
        SET answer = ${storable(answer)}, last_piece = ${number + 1}, ended = ${ended.ended}, failure = ${"reason" in ended ? ended.reason : null}, ended_at = clock_timestamp(),
          tool_calls = ${JSON.stringify(storable(toolCalls))}::jsonb,
          input_tokens = ${used.input}, output_tokens = ${used.output}, cache_read_tokens = ${used.cacheRead}, cache_write_tokens = ${used.cacheWrite}
        WHERE id = ${question.id}::uuid AND ended IS NULL`;
      // Ended already, which only its time running out does to a Question from outside the instance answering it
      // (`endOverdue`): the row stands as it was ended.
      if (stored === 0) ended = OUT_OF_TIME;
    } catch (error) {
      this.logger.error(`Could not store how Question ${question.id} ended: ${String(error)}`);
      ended = { ended: "failed", reason: "serverError" };
    }
    send({ piece: "end", ...ended });
    this.answering.delete(question.id);
  }

  /** Ends every Question this instance is answering, as it stops: each is stored as failed, as interrupted, with what was written. */
  stop(): void {
    this.stopped = true;
    for (const stop of this.answering.values()) stop.abort(INTERRUPTED);
  }

  /**
   * A Stop was asked for a Question, which is ended here if this instance is
   * answering it; or, for null, this instance may have missed being told of
   * some, so it reads which of the Questions it is answering were asked to
   * stop.
   */
  private async stopAsked(questionId: string | null): Promise<void> {
    if (questionId !== null) return void this.answering.get(questionId)?.abort(STOPPED);
    if (this.answering.size === 0) return;
    try {
      const asked = await this.prisma.question.findMany({ where: { id: { in: [...this.answering.keys()] }, stopAskedAt: { not: null } }, select: { id: true } });
      for (const { id } of asked) this.answering.get(id)?.abort(STOPPED);
    } catch (error) {
      this.logger.warn(`Could not read which Questions were asked to stop: ${String(error)}`);
    }
  }

  /**
   * Ends as failed, as out of time, each Question of a Machine left with no
   * end past its time limit and OVERDUE_GRACE_MS, by PostgreSQL's clock: one
   * whose instance died while answering it, as the instance answering one
   * ends it itself at its limit. With what was last written down of its
   * answer.
   */
  private async endOverdue(db: Prisma.TransactionClient, machineId: string): Promise<void> {
    await db.$executeRaw`
      UPDATE questions SET ended = 'failed', failure = 'timeLimit', ended_at = clock_timestamp()
      WHERE machine_id = ${machineId}::uuid AND ended IS NULL AND asked_at < clock_timestamp() - make_interval(secs => ${(this.timeLimitMs + OVERDUE_GRACE_MS) / 1000}::double precision)`;
  }

  private async converse(
    question: AskedQuestion,
    signal: AbortSignal,
    used: TokensUsed,
    toolCalls: { name: string; input: unknown }[],
    tell: { text(text: string): void; step(step: QuestionStep): void },
  ): Promise<Conversed> {
    const { client } = this;
    const config = this.config.questions;
    if (!client || !config) throw new Error("A Question was asked of a server with no key for the model provider");
    signal.throwIfAborted();
    const offered = (this.offered ??= this.offer());
    const { machineId, location, askedAt, language, barista, shotId } = question;
    const snapshot = await snapshotOf(this.tools, { machineId, location, askedAt, language, barista, shotId }, signal);
    return converse(client, config, {
      // The primer, then the built-in instructions, which end what every Location shares, then this Location's House
      // Guidance: each end is marked for the cache, which covers the tools too.
      system: [
        { type: "text", text: INSTRUCTIONS },
        { type: "text", text: BUILT_IN_INSTRUCTIONS, cache_control: { type: "ephemeral" } },
        ...(question.houseGuidance === "" ? [] : [{ type: "text" as const, text: houseGuidanceBlock(question.houseGuidance), cache_control: { type: "ephemeral" as const } }]),
      ],
      tools: offered.tools,
      earlier: question.earlier,
      user: [
        { type: "text", text: `Snapshot, as the Question was asked:\n\n${JSON.stringify(snapshot)}` },
        { type: "text", text: `The barista's Question, to answer in the language ${language}:\n\n<question>\n${question.text}\n</question>` },
      ],
      signal,
      used,
      onText: tell.text,
      onRefusedTool: (name, input) => void toolCalls.push({ name, input }),
      runTool: async (name, input): Promise<ToolAnswer> => {
        toolCalls.push({ name, input });
        const tool = offered.byName.get(name);
        // Outside what it was offered, a tool that changes something among them: answered, and never run.
        if (!tool) return { content: NOT_OFFERED, isError: true };
        tell.step(tool.reads);
        try {
          return { content: JSON.stringify(await this.tools.call(name, input, BUILT_IN_ASSISTANT, signal)), isError: false };
        } catch (error) {
          if (!(error instanceof HttpException)) this.logger.warn(`${name} failed for Question ${question.id}: ${describe(error)}`);
          return { content: reasonOf(error), isError: true };
        }
      },
    });
  }

  /** The tools the built-in assistant is offered, as the provider is told them, in the order declared. */
  private offer(): { byName: Map<string, OfferedTool>; tools: Anthropic.Beta.BetaTool[] } {
    const offered = this.tools.offered(BUILT_IN_ASSISTANT);
    return {
      byName: new Map(offered.map((tool) => [tool.name, tool])),
      tools: offered.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema as Anthropic.Beta.BetaTool.InputSchema })),
    };
  }
}

/** How a row says its Question ended, as an answer gives it: null while it is answered, and why where it failed. */
function endedAs(ended: string | null, failure: string | null): { ended: QuestionEnding | null; reason?: QuestionFailure } {
  if (ended !== "failed") return { ended: ended as QuestionEnding | null };
  return { ended, reason: (failure as QuestionFailure | null) ?? "serverError" };
}

/**
 * A value as PostgreSQL stores it, in text or in jsonb, its keys included:
 * without a NUL character, and with a surrogate missing its pair, which
 * jsonb refuses as JSON.stringify escapes it, replaced by U+FFFD.
 */
function storable<T>(value: T): T;
function storable(value: unknown): unknown {
  if (typeof value === "string") return value.replaceAll("\u0000", "").replace(LONE_SURROGATE, "\uFFFD");
  if (Array.isArray(value)) return value.map(storable);
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [storable(key), storable(item)]));
  return value;
}

/** A high surrogate with no low one after it, or a low one with no high one before it. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** An error as the log names it: its kind and message, never a stack, nor anything of a request. */
function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
