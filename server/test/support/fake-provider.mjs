import { createHash } from "node:crypto";
import http from "node:http";
import { pathToFileURL } from "node:url";

// A scripted stand-in for the model provider (ADR-0039, ticket #771), on a
// loopback address, which a server is pointed at with ANTHROPIC_BASE_URL in
// place of Anthropic's API. It answers `POST /v1/messages` as the Messages
// API streams one, with whatever a test told it to: text, tool calls, a stop
// reason, an HTTP error or an error part-way through the stream. It keeps every request it receives, so a test
// reads what the server sent. No test calls a real model.
//
// What it checks of a request, answering 400 as the API does: that it has
// at most four cache marks, that its thinking is adaptive or left out, that
// it forces no tool, and that each tool result answers a tool call of the
// turn before it. It counts tokens as a quarter of the characters sent, and
// reports as read from its cache whatever a request repeats, to a cache
// mark, of what an earlier request marked: the same bytes, in the order the
// API renders them (tools, system, messages), so a prefix that changes
// between requests reads nothing, as with the real cache.
//
// Plain JavaScript with no dependencies, apart from Vitest, so it can be
// started on its own, as another repository's tests do beside a server:
//
//   node server/test/support/fake-provider.mjs [port]
//
// It then prints its address, and is scripted and read over HTTP:
// `POST /fake/script` with a JSON list of turns adds them, `GET
// /fake/requests` gives the requests received, `POST /fake/release` lets
// every held turn end, and `DELETE /fake` forgets what was scripted and
// received. With nothing scripted it answers each request with DEFAULT_TEXT.

/** What a request is answered with when nothing is scripted. */
export const DEFAULT_TEXT = "This is the fake provider's answer.";

/**
 * A turn of the model's, as a test scripts it:
 *
 * - `text`: what it writes, streamed in small pieces;
 * - `tools`: the tools it calls, each `{ name, input }`, after any text;
 * - `stop`: its stop reason, where not the one its content gives (`tool_use`
 *   with tools, `end_turn` without), such as `refusal` or `max_tokens`;
 * - `error`: an HTTP error in place of an answer, `{ status, type, message }`;
 * - `breakOff`: an error event in place of the stream's end, after its
 *   content, as when the API is overloaded mid-answer, `{ type, message }`;
 * - `delayMs`: how long it waits before it answers;
 * - `hold`: it streams its content, then waits to be released (`release()`,
 *   or `POST /fake/release`) before it gives its stop reason and ends, so a
 *   test acts while an answer is part-written without waiting on a clock;
 * - `fellBack`: the turn is one the provider's server-side refusal fallback
 *   served: the requested model wrote `fellBack.text` and called
 *   `fellBack.tools`, if any, then declined, and the fallback model wrote the
 *   rest, a `fallback` block marking where one gave way to the other;
 * - `outputTokens`: the output tokens it reports, where not counted from its content.
 *
 * @typedef {{ text?: string; tools?: { name: string; input: unknown }[]; stop?: string; error?: { status: number; type?: string; message?: string }; breakOff?: { type?: string; message?: string }; delayMs?: number; hold?: boolean; fellBack?: { text?: string; tools?: { name: string; input: unknown }[] }; outputTokens?: number }} Turn
 */

/**
 * @param {{ port?: number }} [options]
 */
export async function startFakeProvider({ port = 0 } = {}) {
  /** @type {Turn[]} */
  const turns = [];
  /** @type {{ path: string; apiKey: string | null; headers: Record<string, string>; body: Record<string, any> }[]} */
  const requests = [];
  /** The prefixes earlier requests marked for the cache, by their hash. */
  const cached = new Set();
  let answered = 0;
  /** What ends each held turn, once it is released. */
  const held = [];
  const release = () => {
    for (const end of held.splice(0)) end();
  };

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const json = (status, body) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (url.pathname === "/fake/script" && request.method === "POST") {
        turns.push(...JSON.parse(text));
        return json(200, { scripted: turns.length });
      }
      if (url.pathname === "/fake/requests" && request.method === "GET") return json(200, { requests });
      if (url.pathname === "/fake" && request.method === "DELETE") {
        turns.length = 0;
        requests.length = 0;
        cached.clear();
        release();
        return json(200, {});
      }
      if (url.pathname === "/fake/release" && request.method === "POST") {
        release();
        return json(200, {});
      }
      if (url.pathname !== "/v1/messages" || request.method !== "POST") return json(404, apiError("not_found_error", `No such route: ${request.method} ${url.pathname}`));

      let body;
      try {
        body = JSON.parse(text);
      } catch {
        return json(400, apiError("invalid_request_error", "The body is not JSON"));
      }
      // The key as either header the API takes it in: the SDK sends it as a bearer token.
      const { "x-api-key": named, authorization, ...others } = request.headers;
      const bearer = typeof authorization === "string" ? /^Bearer (.+)$/.exec(authorization)?.[1] : undefined;
      const apiKey = typeof named === "string" ? named : (bearer ?? null);
      const headers = Object.fromEntries(Object.entries(others).flatMap(([name, value]) => (typeof value === "string" ? [[name, value]] : [])));
      requests.push({ path: url.pathname, apiKey, headers, body });
      if (apiKey === null) return json(401, apiError("authentication_error", "An API key is required, as x-api-key or as a bearer token"));
      const problem = problemWith(body);
      if (problem) return json(400, apiError("invalid_request_error", problem));

      const turn = turns.shift() ?? { text: DEFAULT_TEXT };
      const usage = usageOf(body, cached);
      const answer = () => {
        if (turn.error) return json(turn.error.status, apiError(turn.error.type ?? "api_error", turn.error.message ?? "The fake provider was told to fail"));
        const message = messageOf(body, turn, usage, ++answered);
        if (body.stream !== true) return json(200, message);
        response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
        const events = eventsOf(message);
        // Its stop reason and end replaced by an error, which the API sends with a 200 already given.
        if (turn.breakOff) events.splice(-2, 2, ["error", apiError(turn.breakOff.type ?? "overloaded_error", turn.breakOff.message ?? "The fake provider was told to break off")]);
        const write = (some) => {
          for (const [event, data] of some) response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        if (!turn.hold) {
          write(events);
          return response.end();
        }
        // Its content now, its stop reason and end once released: one whose request was ended meanwhile, as a
        // Question stopped is, writes no more.
        write(events.slice(0, -2));
        held.push(() => {
          if (response.destroyed) return;
          write(events.slice(-2));
          response.end();
        });
      };
      if (turn.delayMs) setTimeout(answer, turn.delayMs);
      else answer();
    });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(undefined)));
  const address = server.address();
  const listening = typeof address === "object" && address !== null ? address.port : port;

  return {
    /** Its address, for ANTHROPIC_BASE_URL. */
    url: `http://127.0.0.1:${listening}`,
    /** Every request to `/v1/messages` it received, oldest first: its API key, its other headers and its body. */
    requests,
    /** Adds turns for the requests to come, each answered with the next. */
    script(/** @type {Turn[]} */ ...scripted) {
      turns.push(...scripted);
    },
    /** How many scripted turns no request has taken yet. */
    get left() {
      return turns.length;
    },
    /** Lets every held turn give its stop reason and end. */
    release,
    /** Forgets what was scripted, what was received and what was cached, and releases every held turn. */
    reset() {
      turns.length = 0;
      requests.length = 0;
      cached.clear();
      release();
    },
    close() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
}

/** The settings a server needs to ask a fake provider in place of Anthropic's API, with a key no provider knows. */
export function providerEnv(provider) {
  return { ANTHROPIC_API_KEY: FAKE_API_KEY, ANTHROPIC_BASE_URL: provider.url };
}

/** The model a turn that fell back says served it. */
export const FALLBACK_MODEL = "claude-fake-fallback";

/** The key a test's server is given: made up, and no provider's. */
export const FAKE_API_KEY = "fake-provider-key-for-tests";

function apiError(type, message) {
  return { type: "error", error: { type, message } };
}

/** Why the API would refuse a request, as far as this checks it; undefined for one it takes. */
function problemWith(body) {
  if (typeof body.model !== "string" || !Number.isInteger(body.max_tokens) || !Array.isArray(body.messages) || body.messages.length === 0) {
    return "model, max_tokens and messages are required";
  }
  if (body.thinking !== undefined && body.thinking?.type !== "adaptive") return 'thinking: only {"type": "adaptive"} is supported for this model';
  if (body.tool_choice?.type === "any" || body.tool_choice?.type === "tool") return 'tool_choice: type "tool" and "any" are not supported for this model.';
  const marks = [...(body.tools ?? []), ...blocksOf(body.system), ...body.messages.flatMap((message) => blocksOf(message.content))].filter((block) => block?.cache_control);
  if (marks.length > 4) return `A maximum of 4 blocks with cache_control may be provided. Found ${marks.length}.`;
  if (body.messages[0].role !== "user") return "messages: first message must use the user role";
  for (const [index, message] of body.messages.entries()) {
    const results = blocksOf(message.content).filter((block) => block.type === "tool_result");
    if (results.length === 0) continue;
    const before = index > 0 ? body.messages[index - 1] : undefined;
    const called = before?.role === "assistant" ? blocksOf(before.content).filter((block) => block.type === "tool_use").map((block) => block.id) : [];
    const answered = results.map((block) => block.tool_use_id);
    if (message.role !== "user" || called.length !== answered.length || called.some((id) => !answered.includes(id))) {
      return `messages.${index}: each tool_use of the turn before must have one tool_result here, and no other`;
    }
  }
  return undefined;
}

function blocksOf(content) {
  return typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
}

/**
 * The tokens a request is counted as: what it reads from the cache, the
 * longest prefix ending at one of its cache marks that an earlier request
 * marked; what it writes, the rest up to its last mark; and the rest as
 * plain input. Each mark's prefix is then cached.
 */
function usageOf(body, cached) {
  const { cache_control: _, ...unmarked } = { tools: body.tools ?? [] };
  // The positions of a prompt, in the order the API renders them, each without its mark, and whether it carries one.
  const positions = [
    { text: JSON.stringify(unmarked.tools.map(({ cache_control: __, ...tool }) => tool)), marked: (body.tools ?? []).some((tool) => tool.cache_control) },
    ...blocksOf(body.system).map(position),
    ...body.messages.flatMap((message) => blocksOf(message.content).map((block) => position({ role: message.role, ...block }))),
  ];
  const tokens = (text) => Math.ceil(text.length / 4);
  let prefix = "";
  let total = 0;
  let read = 0;
  let marked = 0;
  const marks = [];
  for (const { text, marked: isMarked } of positions) {
    prefix += `${text}\n`;
    total += tokens(text);
    if (!isMarked) continue;
    const key = createHash("sha256").update(prefix).digest("hex");
    if (cached.has(key)) read = total;
    marked = total;
    marks.push(key);
  }
  for (const key of marks) cached.add(key);
  return { input_tokens: total - marked, cache_creation_input_tokens: marked - read, cache_read_input_tokens: read };
}

function position({ cache_control: mark, ...block }) {
  return { text: JSON.stringify(block), marked: Boolean(mark) };
}

/** The message a turn answers with, as the API gives one whole. */
function messageOf(body, turn, usage, number) {
  const content = [{ type: "thinking", thinking: "", signature: `fake-signature-${number}` }];
  if (turn.fellBack) {
    // What the requested model wrote before it declined, then where the fallback model took over, with its thinking.
    if (turn.fellBack.text) content.push({ type: "text", text: turn.fellBack.text });
    for (const [index, tool] of (turn.fellBack.tools ?? []).entries()) content.push({ type: "tool_use", id: `toolu_fake_${number}_declined_${index + 1}`, name: tool.name, input: tool.input ?? {} });
    content.push({ type: "fallback", from: { model: body.model }, to: { model: FALLBACK_MODEL }, trigger: { type: "refusal", category: "cyber" } });
    content.push({ type: "thinking", thinking: "", signature: `fake-signature-${number}-fallback` });
  }
  if (turn.text) content.push({ type: "text", text: turn.text });
  for (const [index, tool] of (turn.tools ?? []).entries()) content.push({ type: "tool_use", id: `toolu_fake_${number}_${index + 1}`, name: tool.name, input: tool.input ?? {} });
  const stop = turn.stop ?? ((turn.tools ?? []).length > 0 ? "tool_use" : "end_turn");
  const output = turn.outputTokens ?? Math.ceil(JSON.stringify(content).length / 4);
  return {
    id: `msg_fake_${number}`,
    type: "message",
    role: "assistant",
    model: turn.fellBack ? FALLBACK_MODEL : body.model,
    content,
    stop_reason: stop,
    stop_sequence: null,
    ...(stop === "refusal" && { stop_details: { type: "refusal", category: null, explanation: "The fake provider was told to decline" } }),
    usage: { ...usage, output_tokens: output },
  };
}

/** A message as the API streams it: its start, each block opened, written in pieces and closed, then its stop reason and end. */
function eventsOf(message) {
  const events = [["message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 0 } } }]];
  for (const [index, block] of message.content.entries()) {
    const delta = (value) => events.push(["content_block_delta", { type: "content_block_delta", index, delta: value }]);
    if (block.type === "thinking") {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } }]);
      delta({ type: "signature_delta", signature: block.signature });
    } else if (block.type === "fallback") {
      // As a server tool's block: whole in its start, with no deltas.
      events.push(["content_block_start", { type: "content_block_start", index, content_block: block }]);
    } else if (block.type === "text") {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }]);
      for (const piece of piecesOf(block.text, 12)) delta({ type: "text_delta", text: piece });
    } else {
      events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } }]);
      for (const piece of piecesOf(JSON.stringify(block.input), 20)) delta({ type: "input_json_delta", partial_json: piece });
    }
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
  }
  const { stop_reason, stop_sequence, stop_details } = message;
  events.push(["message_delta", { type: "message_delta", delta: { stop_reason, stop_sequence, ...(stop_details && { stop_details }) }, usage: { output_tokens: message.usage.output_tokens } }]);
  events.push(["message_stop", { type: "message_stop" }]);
  return events;
}

/** Text in pieces of at most `size` characters, never splitting a surrogate pair. */
function piecesOf(text, size) {
  const pieces = [];
  for (let at = 0; at < text.length; ) {
    let end = Math.min(text.length, at + size);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end++;
    pieces.push(text.slice(at, end));
    at = end;
  }
  return pieces;
}

// Started on its own.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const provider = await startFakeProvider({ port: Number(process.argv[2] ?? 0) });
  console.log(`The fake model provider is listening at ${provider.url}. Set ANTHROPIC_BASE_URL to it, and ANTHROPIC_API_KEY to any value.`);
}
