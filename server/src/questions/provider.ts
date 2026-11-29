import Anthropic from "@anthropic-ai/sdk";
import type { QuestionFailure } from "@decent-sync/protocol";
import type { QuestionsConfig } from "../config.js";
import { NO_TOOL_CALLS_LEFT, TOOL_CALLS_USED } from "./instructions.js";

// The model provider (ADR-0039): Anthropic's Messages API, through its SDK,
// with the tool loop run here, as the tools run in this process against this
// database. One Question is one conversation with the model: the earlier
// Questions of its Conversation, each as its text and its answer's and
// nothing else (ticket #772), its snapshot and text, then, for as long as
// the model calls tools, its turn and their results, sent again whole each
// time, as the API keeps nothing between requests.
//
// - Every request is streamed, so the answer's text is passed on as it is
//   written.
// - The tool definitions and the system prompt never change between
//   requests, and the caller marks the end of the system prompt for the
//   provider's cache, which covers the tools before it. The last block of
//   the last message is marked too, on every request, so each turn of the
//   loop reads what the turn before sent from the cache and writes only what
//   it adds.
// - Tool choice is left to the model, as the current models refuse a forced
//   one; only once the Question has made every tool call it may is it asked
//   for none, so it answers.
// - Thinking can't be switched off on the default model and counts toward
//   the output ceiling, so the ceiling is sized for thinking and the reply
//   together. The length of the reply is asked for in the prompt.
// - A decline arrives as a normal response whose stop reason is `refusal`,
//   which is checked before anything of its content is read.
// - The provider's server-side refusal fallback is asked for on every
//   request, in its `default` form (ticket #772): where the configured model
//   has one, a request its safety classifiers decline is run again by the
//   provider on the model it recommends for that kind of decline, within the
//   same request, and a model that has none runs alone, a decline staying a
//   decline. It is a beta of the API, so requests go through the SDK's beta
//   namespace with its header. A turn that fell back holds a `fallback`
//   block where one model's output gave way to the next's: sent back, the
//   block stays where it was, and the thinking and tool calls before it,
//   the declined model's, are left out, as the API requires.

/** The most output tokens one request may use: thinking at this effort, a tool call's input and a reply of some 150 words fit several times over. */
export const MAX_OUTPUT_TOKENS = 16_000;

/** How much effort the model is asked for, tuned by measurement: where the provider suggests starting for work with several tool calls. */
export const EFFORT = "medium";

/** The beta of the Messages API that takes `fallbacks: "default"`. */
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** The requests one Question may make beyond one for each tool call: its first, and the answer after the last tool call. */
const SPARE_REQUESTS = 2;

/** The tokens a Question used, added up over its requests. */
export interface TokensUsed {
  /** Input neither read from the provider's cache nor written to it. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** What a tool call is answered with: its result as text, or why it was not run or failed. */
export interface ToolAnswer {
  content: string;
  isError: boolean;
}

/** How a Question's conversation with the model ended: with its answer, or failed, and why, with what the log is told of it. */
export type Conversed = { ended: "finished" } | { ended: "failed"; reason: QuestionFailure; detail?: string };

export interface Conversation {
  /** The system prompt, in blocks, its cache marks set by the caller. */
  system: Anthropic.Beta.BetaTextBlockParam[];
  tools: Anthropic.Beta.BetaTool[];
  /** The earlier Questions of the Conversation, oldest first, each as the text asked and the text answered. */
  earlier: { question: string; answer: string }[];
  /** The Question's own message: the snapshot, then the Question. */
  user: Anthropic.Beta.BetaTextBlockParam[];
  /** Ends the request under way, and the Question with it. */
  signal: AbortSignal;
  /** The tokens used, added to as each request ends, so they are known however the Question ends. */
  used: TokensUsed;
  /** Called with the answer's text as it is written. */
  onText(text: string): void;
  /** Runs a tool the model called, within the limit. It never rejects. */
  runTool(name: string, input: unknown): Promise<ToolAnswer>;
  /** Told of a call not run, as the limit was reached. */
  onRefusedTool(name: string, input: unknown): void;
}

/** The client for the provider, with the server's key, at Anthropic's API or the address configured in its place. */
export function providerClient(config: QuestionsConfig): Anthropic {
  return new Anthropic({ apiKey: config.apiKey, ...(config.baseUrl !== null && { baseURL: config.baseUrl }) });
}

/**
 * Puts a Question to the model and runs its tool calls until it answers.
 * Resolves with how it ended: `finished` when the model ended its turn with
 * its answer, and `failed`, with why, when the provider declined
 * (`providerDeclined`), when a request failed, as when the provider can't be
 * reached, is overloaded or refuses the key (`providerError`), and when the
 * model ran out of output or stopped for any other reason (`incomplete`).
 * It rejects only when `signal` ends it.
 */
export async function converse(client: Anthropic, config: QuestionsConfig, conversation: Conversation): Promise<Conversed> {
  const { system, tools, signal, used } = conversation;
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    ...conversation.earlier.flatMap(({ question, answer }): Anthropic.Beta.BetaMessageParam[] => [
      { role: "user", content: [{ type: "text", text: earlierQuestion(question) }] },
      { role: "assistant", content: [{ type: "text", text: answer }] },
    ]),
    { role: "user", content: conversation.user },
  ];
  let calls = 0;
  for (let request = 0; request < config.maxToolCalls + SPARE_REQUESTS; request++) {
    const stream = client.beta.messages.stream(
      {
        model: config.model,
        betas: [FALLBACK_BETA],
        fallbacks: "default",
        max_tokens: MAX_OUTPUT_TOKENS,
        thinking: { type: "adaptive" },
        output_config: { effort: EFFORT },
        system,
        tools,
        tool_choice: calls >= config.maxToolCalls ? { type: "none" } : { type: "auto" },
        messages: cachedToEnd(messages),
      },
      { signal },
    );
    stream.on("text", (text) => conversation.onText(text));
    // Counted however the request ends: one that breaks off, or is ended, counts what the provider had said it used.
    let message: Anthropic.Beta.BetaMessage;
    try {
      message = await stream.finalMessage();
      count(used, message.usage);
    } catch (error) {
      count(used, stream.currentMessage?.usage);
      // Ended by its Question, which says why; otherwise the request failed. Never the key, which no error of the
      // provider's client holds: its kind and message alone.
      if (signal.aborted) throw error;
      return { ended: "failed", reason: "providerError", detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
    }

    // A decline, before its content is read: what it wrote, if anything, is no answer. With the fallback asked for,
    // every model the provider tried declined.
    if (message.stop_reason === "refusal") return { ended: "failed", reason: "providerDeclined", detail: `category ${message.stop_details?.category ?? "none"}` };
    if (message.stop_reason === "end_turn") return { ended: "finished" };
    // Out of output, or a stop this loop doesn't know: a tool call cut short is never run.
    if (message.stop_reason !== "tool_use") return { ended: "failed", reason: "incomplete", detail: `stop reason ${message.stop_reason}` };
    // Where the turn fell back, only what the model that finished it wrote is its own: the declined model's thinking
    // and tool calls before the last `fallback` block are neither sent back nor run.
    const fellBackAt = message.content.map((block) => block.type).lastIndexOf("fallback");
    const turn = message.content.filter((block, index) => index >= fellBackAt || (block.type !== "thinking" && block.type !== "redacted_thinking" && block.type !== "tool_use"));
    const uses = turn.filter((block): block is Anthropic.Beta.BetaToolUseBlock => block.type === "tool_use");
    if (uses.length === 0) return { ended: "failed", reason: "incomplete", detail: "a tool_use stop with no tool call" };

    // The turn as it came, its thinking included, which the model reads back.
    messages.push({ role: "assistant", content: turn as Anthropic.Beta.BetaContentBlockParam[] });
    const results: Anthropic.Beta.BetaContentBlockParam[] = [];
    for (const use of uses) {
      if (calls >= config.maxToolCalls) {
        conversation.onRefusedTool(use.name, use.input);
        results.push({ type: "tool_result", tool_use_id: use.id, content: NO_TOOL_CALLS_LEFT, is_error: true });
        continue;
      }
      calls++;
      const answer = await conversation.runTool(use.name, use.input);
      results.push({ type: "tool_result", tool_use_id: use.id, content: answer.content, ...(answer.isError && { is_error: true }) });
    }
    // Every result of a turn in one message, then the word that no more may be called.
    if (calls >= config.maxToolCalls) results.push({ type: "text", text: TOOL_CALLS_USED });
    messages.push({ role: "user", content: results });
  }
  return { ended: "failed", reason: "incomplete", detail: "no answer within the requests a Question may make" };
}

/** An earlier Question of the Conversation, as the model is given it again: its text alone, marked as the Question's own is. */
function earlierQuestion(text: string): string {
  return `An earlier Question of this Conversation, which you answered:\n\n<question>\n${text}\n</question>`;
}

/** Adds a request's usage, as far as the provider reported it, to the Question's. */
function count(used: TokensUsed, usage: Anthropic.Beta.BetaUsage | undefined): void {
  if (!usage) return;
  used.input += usage.input_tokens;
  used.output += usage.output_tokens;
  used.cacheRead += usage.cache_read_input_tokens ?? 0;
  used.cacheWrite += usage.cache_creation_input_tokens ?? 0;
}

/**
 * The messages with the last block of the last one marked for the provider's
 * cache, and no other: the mark moves on with each request, and what an
 * earlier request marked is still read from the cache. The messages kept
 * are never changed, so each request repeats the last one's exactly, then
 * adds to it.
 */
function cachedToEnd(messages: readonly Anthropic.Beta.BetaMessageParam[]): Anthropic.Beta.BetaMessageParam[] {
  const last = messages.at(-1);
  // The last message is always the user's: the Question, or a turn's tool results.
  if (!last || last.role !== "user" || typeof last.content === "string" || last.content.length === 0) return [...messages];
  const blocks = last.content;
  const marked = { ...blocks.at(-1)!, cache_control: { type: "ephemeral" } } as Anthropic.Beta.BetaContentBlockParam;
  return [...messages.slice(0, -1), { role: "user", content: [...blocks.slice(0, -1), marked] }];
}
