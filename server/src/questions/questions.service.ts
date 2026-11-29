import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { HttpException, Inject, Injectable, Logger } from "@nestjs/common";
import { MAX_PIECE_TEXT_LENGTH, type QuestionEnding, type QuestionPiece, type QuestionStep } from "@decent-sync/protocol";
import { CONFIG } from "../config.module.js";
import type { Config } from "../config.js";
import type { Prisma } from "../generated/prisma/client.js";
import { type OfferedTool, InProcessTools } from "../mcp/in-process-tools.js";
import { INSTRUCTIONS } from "../mcp/instructions.js";
import { BUILT_IN_ASSISTANT } from "../mcp/token-verifier.js";
import { PrismaService } from "../prisma.service.js";
import { BUILT_IN_INSTRUCTIONS, NOT_OFFERED, houseGuidanceBlock } from "./instructions.js";
import { type TokensUsed, type ToolAnswer, converse, providerClient } from "./provider.js";
import { reasonOf, snapshotOf } from "./snapshot.js";

// Questions (ADR-0039, ticket #771): what a barista asks on a tablet, put to
// a language model by the built-in assistant and kept with its answer. A
// Question is stored as it is asked, in the transaction that found it
// offered to its Machine, and answered after that by the instance holding
// the tablet's connection: the model is given a snapshot of the Machine and
// its Location, reads more through the read tools, called in process as a
// Viewer with no account, and its answer goes back to the tablet in pieces
// as it is written. The answer, the tokens it used and each tool call's name
// and input are stored as it ends, however it ends; what the tools returned
// never is.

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
  /** By PostgreSQL's clock. */
  askedAt: Date;
}

/** What is asked: the Question's text, with what its Skin said of the tablet. */
export interface Asking {
  machineId: string;
  tabletId: string;
  locationId: string;
  text: string;
  language: string;
  barista: string | null;
  shotId: string | null;
}

@Injectable()
export class QuestionsService {
  private readonly logger = new Logger("Questions");
  private readonly client: Anthropic | null;
  /** The Questions this instance is answering, each ended as failed where it stops first. */
  private readonly answering = new Set<AbortController>();
  /** Whether this instance is stopping: a Question stored as it began is ended as failed without asking the provider. */
  private stopped = false;
  /** The tools the built-in assistant is offered, and so the provider's cached prefix: the same for every Question. */
  private offered: { byName: Map<string, OfferedTool>; tools: Anthropic.Tool[] } | undefined;

  constructor(
    @Inject(CONFIG) private readonly config: Config,
    private readonly prisma: PrismaService,
    private readonly tools: InProcessTools,
  ) {
    this.client = config.questions && providerClient(config.questions);
  }

  /** Whether this server answers Questions at all: it has a key for the model provider. Without one, none is offered anywhere. */
  get enabled(): boolean {
    return this.client !== null;
  }

  /**
   * Stores a Question as asked, in the transaction that found it offered to
   * its Machine at that Location, with the Location's House Guidance as it
   * stands then and the model that will be asked. It starts a Conversation
   * of its own.
   */
  async store(db: Prisma.TransactionClient, asking: Asking): Promise<AskedQuestion> {
    const location = await db.location.findUniqueOrThrow({ where: { id: asking.locationId }, select: { id: true, name: true, timeZone: true, houseGuidance: true } });
    const { houseGuidance, ...at } = location;
    const stored = await db.question.create({
      data: {
        conversationId: randomUUID(),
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
    return { ...stored, machineId, location: at, barista, language, shotId, text, houseGuidance };
  }

  /**
   * Answers a stored Question, giving `push` each piece of the answer as it
   * comes, numbered from 1: a step for each tool called, the text as it is
   * written, and one end, after the Question's row holds how it ended. Any
   * failure ends it as failed, with whatever was written before. It never
   * rejects, and runs to its end whether or not anything still takes its
   * pieces.
   */
  async answer(question: AskedQuestion, push: (piece: QuestionPiece) => void): Promise<void> {
    const stop = new AbortController();
    if (this.stopped) stop.abort();
    this.answering.add(stop);
    let number = 0;
    const send = (piece: { piece: "step"; step: QuestionStep } | { piece: "text"; text: string } | { piece: "end"; ended: QuestionEnding }) => {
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
    let ended: QuestionEnding = "failed";
    try {
      ended = await this.converse(question, stop.signal, used, toolCalls, {
        text: (text) => {
          // A turn's text after another's, as after a tool call, starts a paragraph of its own.
          const written = answer !== "" && toolCalls.length > textAfter ? `\n\n${text}` : text;
          textAfter = toolCalls.length;
          answer += written;
          for (let at = 0; at < written.length; at += MAX_PIECE_TEXT_LENGTH) send({ piece: "text", text: written.slice(at, at + MAX_PIECE_TEXT_LENGTH) });
        },
        step: (step) => send({ piece: "step", step }),
      });
    } catch (error) {
      // Never the key, which no error of the provider's client holds: its status and message alone.
      this.logger.warn(`Question ${question.id} failed: ${describe(error)}`);
    }
    try {
      // The model's text and a tool call's input may hold what PostgreSQL can't store (`storable`).
      await this.prisma.$executeRaw`
        UPDATE questions
        SET answer = ${storable(answer)}, ended = ${ended}, ended_at = clock_timestamp(), tool_calls = ${JSON.stringify(storable(toolCalls))}::jsonb,
          input_tokens = ${used.input}, output_tokens = ${used.output}, cache_read_tokens = ${used.cacheRead}, cache_write_tokens = ${used.cacheWrite}
        WHERE id = ${question.id}::uuid`;
    } catch (error) {
      this.logger.error(`Could not store how Question ${question.id} ended: ${String(error)}`);
      ended = "failed";
    }
    send({ piece: "end", ended });
    this.answering.delete(stop);
  }

  /** Ends every Question this instance is answering, as it stops: each is stored as failed, with what was written. */
  stop(): void {
    this.stopped = true;
    for (const stop of this.answering) stop.abort();
  }

  private async converse(
    question: AskedQuestion,
    signal: AbortSignal,
    used: TokensUsed,
    toolCalls: { name: string; input: unknown }[],
    tell: { text(text: string): void; step(step: QuestionStep): void },
  ): Promise<QuestionEnding> {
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
  private offer(): { byName: Map<string, OfferedTool>; tools: Anthropic.Tool[] } {
    const offered = this.tools.offered(BUILT_IN_ASSISTANT);
    return {
      byName: new Map(offered.map((tool) => [tool.name, tool])),
      tools: offered.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema as Anthropic.Tool.InputSchema })),
    };
  }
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
