import Anthropic from "@anthropic-ai/sdk";
import type { QuestionEnding } from "@decent-sync/protocol";
import type { QuestionsConfig } from "../config.js";
import { NO_TOOL_CALLS_LEFT, TOOL_CALLS_USED } from "./instructions.js";

// The model provider (ADR-0039): Anthropic's Messages API, through its SDK,
// with the tool loop run here, as the tools run in this process against this
// database. One Question is one conversation with the model: its snapshot and
// text, then, for as long as the model calls tools, its turn and their
// results, sent again whole each time, as the API keeps nothing between
// requests.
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

/** The most output tokens one request may use: thinking at this effort, a tool call's input and a reply of some 150 words fit several times over. */
export const MAX_OUTPUT_TOKENS = 16_000;

/** How much effort the model is asked for, tuned by measurement: where the provider suggests starting for work with several tool calls. */
export const EFFORT = "medium";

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

export interface Conversation {
  /** The system prompt, in blocks, its cache marks set by the caller. */
  system: Anthropic.TextBlockParam[];
  tools: Anthropic.Tool[];
  /** The first message: the snapshot, then the Question. */
  user: Anthropic.TextBlockParam[];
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
 * its answer, and `failed` when it declined, ran out of output or stopped
 * for any other reason. It rejects where a request fails, as when the
 * provider can't be reached or refuses the key, and when `signal` ends it.
 */
export async function converse(client: Anthropic, config: QuestionsConfig, conversation: Conversation): Promise<QuestionEnding> {
  const { system, tools, signal, used } = conversation;
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: conversation.user }];
  let calls = 0;
  for (let request = 0; request < config.maxToolCalls + SPARE_REQUESTS; request++) {
    const stream = client.messages.stream(
      {
        model: config.model,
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
    const message = await stream.finalMessage().then(
      (whole) => (count(used, whole.usage), whole),
      (error: unknown) => {
        count(used, stream.currentMessage?.usage);
        throw error;
      },
    );

    // A decline, before its content is read: what it wrote, if anything, is no answer.
    if (message.stop_reason === "refusal") return "failed";
    if (message.stop_reason === "end_turn") return "finished";
    // Out of output, or a stop this loop doesn't know: a tool call cut short is never run.
    if (message.stop_reason !== "tool_use") return "failed";
    const uses = message.content.filter((block): block is Anthropic.ToolUseBlock => block.type === "tool_use");
    if (uses.length === 0) return "failed";

    // The turn as it came, its thinking included, which the model reads back.
    messages.push({ role: "assistant", content: message.content });
    const results: Anthropic.ContentBlockParam[] = [];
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
  return "failed";
}

/** Adds a request's usage, as far as the provider reported it, to the Question's. */
function count(used: TokensUsed, usage: Anthropic.Usage | undefined): void {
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
function cachedToEnd(messages: readonly Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  const last = messages.at(-1);
  // The last message is always the user's: the Question, or a turn's tool results.
  if (!last || last.role !== "user" || typeof last.content === "string" || last.content.length === 0) return [...messages];
  const blocks = last.content;
  const marked = { ...blocks.at(-1)!, cache_control: { type: "ephemeral" } } as Anthropic.ContentBlockParam;
  return [...messages.slice(0, -1), { role: "user", content: [...blocks.slice(0, -1), marked] }];
}
