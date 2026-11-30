import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import type { QuestionEnding, QuestionFailure } from "@decent-sync/protocol";
import { CONFIG } from "../config.module.js";
import type { Config } from "../config.js";
import { Prisma } from "../generated/prisma/client.js";
import { PrismaService } from "../prisma.service.js";
import { type RecordFilters, queryValue, readRecordFilters, recordFilterSql } from "../record-filters.js";
import { overdueAfterSeconds } from "./overdue.js";

// The Questions asked, read (ticket #773, ADR-0039): what the Questions page
// and the tool that reads Questions list, total and open, which every
// account reads and nothing changes. Apart from `QuestionsService`, which
// asks and answers them through the tools, so that a tool may read them: the
// tools' module imports this one, and that one the tools' module.
//
// A read writes nothing. A Question left with no end past its time limit, as
// by an instance that died while answering it, is ended in its row by
// whichever instance next takes a Question of its Machine or reads its
// Conversation for a Skin (`endOverdue`); until then it is read here as it
// will be ended, failed as out of time, so it never shows as still running.

/** What narrows the Questions read: the Location each was asked at, its Machine, when it was asked, and its Conversation. */
export type QuestionFilters = Pick<RecordFilters, "locationId" | "machineId" | "from" | "until" | "fromAt" | "untilAt" | "period"> & {
  /** The Questions of this Conversation alone. */
  conversationId?: string;
};

/** A Question's tokens, as the provider counted them over every request it made. */
export interface QuestionTokens {
  /** Input neither read from the provider's cache nor written to it. */
  inputTokens: number;
  outputTokens: number;
  /** Input read from the provider's cache. */
  cacheReadTokens: number;
  /** Input written to the provider's cache. */
  cacheWriteTokens: number;
}

/** A Question as a list gives it. */
export interface ListedQuestion extends QuestionTokens {
  id: string;
  conversationId: string;
  askedAt: Date;
  /** When it ended; null while it is being answered, and for one read as out of time that no instance has ended yet. */
  endedAt: Date | null;
  /** How it ended; null while it is being answered. */
  ended: QuestionEnding | null;
  /** Why it failed; null unless it did. */
  reason: QuestionFailure | null;
  machine: { id: string; name: string };
  /** The Location its Machine was at as it was asked, in whose time zone its times are shown. */
  location: { id: string; name: string; timeZone: string };
  /** The barista its tablet's Workflow named then; null where it named none. */
  barista: string | null;
  /** The language its answer was asked for in, a BCP 47 tag. */
  language: string;
  question: string;
  /** The answer, as far as it is written while it is being answered. */
  answer: string;
  model: string;
}

/** A tool the built-in assistant called for a Question: its name and its input, as the model gave it. Never its result. */
export interface QuestionToolCall {
  name: string;
  input: unknown;
}

/** A Question with how its answer was reached: each tool call, in order, and the House Guidance in force as it was asked. */
export interface DetailedQuestion extends ListedQuestion {
  toolCalls: QuestionToolCall[];
  houseGuidance: string;
  /** The id of the Shot in the Skin's graph as it was asked, as the Skin gave it; null where it showed none. */
  shotId: string | null;
}

/** One Location's Questions in a period: how many, and their tokens. */
export interface LocationQuestionTotals extends QuestionTokens {
  location: { id: string; name: string; timeZone: string };
  questions: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reads the filters a list of Questions has from its query, adding what is
 * wrong with them to `problems`: a Location, a Machine and a time or period,
 * as every record list reads them (`readRecordFilters`), each in the
 * Question's own Location's time zone, and a Conversation. A Question is
 * never a Pending Machine's, so that filter is not read.
 */
export function readQuestionFilters(query: Record<string, unknown>, problems: string[]): QuestionFilters {
  const { pendingMachineId: _, ...read } = query;
  const filters: QuestionFilters = readRecordFilters(read, problems);
  const conversationId = queryValue(query, "conversationId", problems);
  if (conversationId !== undefined) filters.conversationId = readQuestionId(conversationId, "No such Conversation");
  return filters;
}

/** A Question's or a Conversation's id, as given; one that is no id names nothing. */
function readQuestionId(id: string, none: string): string {
  if (!UUID.test(id)) throw new NotFoundException(none);
  return id;
}

@Injectable()
export class QuestionReadsService {
  constructor(
    @Inject(CONFIG) private readonly config: Config,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Questions newest first, with times read in each one's Location's time
   * zone; with each one's tool calls and House Guidance when `details` asks.
   */
  async list<D extends boolean = false>(limit: number, offset: number, filters: QuestionFilters = {}, details?: D): Promise<{ questions: (D extends true ? DetailedQuestion : ListedQuestion)[]; total: number; limit: number; offset: number }> {
    const where = this.where(filters);
    // One snapshot, so the page's rows and the total agree.
    const [questions, [count]] = await this.prisma.$transaction(
      async (tx) =>
        Promise.all([
          tx.$queryRaw<(D extends true ? DetailedQuestion : ListedQuestion)[]>`
            SELECT ${this.columns(details === true)} ${joined} WHERE ${where}
            ORDER BY q.asked_at DESC, q.id ASC LIMIT ${limit} OFFSET ${offset}`,
          tx.$queryRaw<{ total: number }[]>`SELECT count(*)::int AS total ${joined} WHERE ${where}`,
        ]),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    return { questions, total: count!.total, limit, offset };
  }

  /**
   * How many Questions match at each Location, and their tokens, by the
   * Location's name: the totals of the whole list the filters give, not of
   * one page of it. A Location with none is left out.
   */
  async totals(filters: QuestionFilters = {}): Promise<LocationQuestionTotals[]> {
    // Sums as double precision, which holds every whole number of tokens a server could count, as an integer's sum may not fit one.
    const sum = (column: string) => Prisma.sql`coalesce(sum(${Prisma.raw(`q.${column}`)}), 0)::float8`;
    return this.prisma.$queryRaw<LocationQuestionTotals[]>`
      SELECT jsonb_build_object('id', l.id, 'name', l.name, 'timeZone', l.time_zone) AS location,
        count(*)::int AS questions,
        ${sum("input_tokens")} AS "inputTokens", ${sum("output_tokens")} AS "outputTokens",
        ${sum("cache_read_tokens")} AS "cacheReadTokens", ${sum("cache_write_tokens")} AS "cacheWriteTokens"
      ${joined} WHERE ${this.where(filters)}
      GROUP BY l.id ORDER BY l.name ASC, l.id ASC`;
  }

  /**
   * A Question with how its answer was reached, and its whole Conversation,
   * itself included, oldest first, each Question with its answer.
   */
  async get(id: string): Promise<{ question: DetailedQuestion; conversation: ListedQuestion[] }> {
    const questionId = readQuestionId(id, NO_SUCH_QUESTION);
    return this.prisma.$transaction(
      async (tx) => {
        const [question] = await tx.$queryRaw<DetailedQuestion[]>`SELECT ${this.columns(true)} ${joined} WHERE q.id = ${questionId}::uuid`;
        if (!question) throw new NotFoundException(NO_SUCH_QUESTION);
        const conversation = await tx.$queryRaw<ListedQuestion[]>`
          SELECT ${this.columns(false)} ${joined} WHERE q.conversation_id = ${question.conversationId}::uuid AND q.machine_id = ${question.machine.id}::uuid
          ORDER BY q.asked_at ASC, q.id ASC`;
        return { question, conversation };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  private where(filters: QuestionFilters): Prisma.Sql {
    const { conversationId, ...record } = filters;
    const narrowed = recordFilterSql(record, "q", "asked_at");
    return conversationId === undefined ? narrowed : Prisma.sql`${narrowed} AND q.conversation_id = ${conversationId}::uuid`;
  }

  /** What is read of each Question, `questions` aliased `q` with `joined`: how it ended as it is read, overdue ones as out of time. */
  private columns(details: boolean): Prisma.Sql {
    const overdue = Prisma.sql`(q.ended IS NULL AND q.asked_at < clock_timestamp() - make_interval(secs => ${overdueAfterSeconds(this.config)}::double precision))`;
    return Prisma.sql`
      q.id::text AS id, q.conversation_id::text AS "conversationId", q.asked_at AS "askedAt", q.ended_at AS "endedAt",
      CASE WHEN ${overdue} THEN 'failed' ELSE q.ended END AS ended,
      CASE WHEN ${overdue} THEN 'timeLimit' WHEN q.ended = 'failed' THEN coalesce(q.failure, 'serverError') END AS reason,
      jsonb_build_object('id', m.id, 'name', m.name) AS machine,
      jsonb_build_object('id', l.id, 'name', l.name, 'timeZone', l.time_zone) AS location,
      q.barista, q.language, q.question, q.answer, q.model,
      q.input_tokens AS "inputTokens", q.output_tokens AS "outputTokens",
      q.cache_read_tokens AS "cacheReadTokens", q.cache_write_tokens AS "cacheWriteTokens"
      ${details ? Prisma.sql`, q.tool_calls AS "toolCalls", q.house_guidance AS "houseGuidance", q.shot_id AS "shotId"` : Prisma.empty}`;
  }
}

/** `questions` with its Machine and the Location it was asked at, which every Question has, as `l` for the filters. */
const joined = Prisma.sql`FROM questions q JOIN machines m ON m.id = q.machine_id JOIN locations l ON l.id = q.location_id`;

const NO_SUCH_QUESTION = "No such Question";
