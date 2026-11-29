import path from "node:path";
import { fileURLToPath } from "node:url";

// The server's deployment configuration comes only from environment variables,
// so it is the same under Docker, fly.io and a local shell. Settings for each
// Machine's plugin live in Decaid, not here.

export interface Config {
  /** PostgreSQL 14 or newer. */
  databaseUrl: string;
  /** The URL people and plugins use to reach this server. */
  publicUrl: URL;
  host: string;
  port: number;
  /** The built management interface (web/dist). */
  webDistDir: string;
  /** How long a new plugin connection has to send `hello`. */
  helloTimeoutMs: number;
  /** How often plugins send a heartbeat; a connection silent for three intervals is closed. */
  heartbeatIntervalMs: number;
  /**
   * The request header, lower-cased, whose last comma-separated entry, if an
   * IP address, is a sync connection's address instead of its socket's. Set
   * only behind a proxy that sets or overwrites it, as any client can send it.
   */
  clientAddressHeader?: string;
  /**
   * How long a stopping instance still answers requests that arrive, so a
   * proxy's routing check sees it stopping and sends them elsewhere: at least
   * the check's interval plus its timeout (`drain.ts`).
   */
  drainGraceMs: number;
  /** How long a Live View's stream goes with nothing to send before it sends a comment, so proxies don't close it as idle. */
  liveViewKeepAliveMs: number;
  /**
   * Whether assistants connect: the MCP endpoint at `/api/mcp` and the
   * authorization server Connected Apps are approved through (ADR-0026,
   * ADR-0027). Off, they and their metadata answer 404, so no Connected App's
   * token is accepted.
   */
  mcpEnabled: boolean;
  /**
   * For tests only (TEST_LOOPBACK_CLIENT_METADATA): an app's Client ID
   * Metadata Document may be fetched over plain HTTP from a loopback address,
   * as a test app serves it, rather than only over HTTPS from public ones.
   */
  loopbackClientMetadata: boolean;
  /**
   * For tests only (TEST_GITHUB_URL): the origin of a test's stand-in for
   * GitHub, over plain HTTP on a loopback address, which the server asks in
   * place of GitHub's API and its archives; null to ask GitHub.
   */
  testGithubUrl: string | null;
  /**
   * The model provider the built-in assistant answers Questions through
   * (ADR-0039), or null with no key (ANTHROPIC_API_KEY): then no Question is
   * answered and no tablet is offered Ask, whatever a Location's switch
   * says, and the server asks the provider nothing.
   */
  questions: QuestionsConfig | null;
}

/** What the server needs to put a Question to the model provider. */
export interface QuestionsConfig {
  /** The provider's API key. A secret: never logged, and sent only to the provider. */
  apiKey: string;
  /** The model asked (QUESTIONS_MODEL). */
  model: string;
  /** The provider's API, where it is not Anthropic's own (ANTHROPIC_BASE_URL), as a test's stand-in is; null for Anthropic's. */
  baseUrl: string | null;
  /** How many tool calls one Question may make (QUESTION_TOOL_CALLS), after which the model is told to answer from what it has. */
  maxToolCalls: number;
  /** How many Questions one Machine may ask in any hour (QUESTIONS_PER_HOUR), counted from the stored Questions. */
  perHour: number;
  /** How long one Question may take, from when it is asked (QUESTION_TIME_LIMIT_SECONDS), in milliseconds: past it, it ends as failed. */
  timeLimitMs: number;
}

/** How many Questions a Machine may ask in an hour unless QUESTIONS_PER_HOUR says otherwise. */
export const DEFAULT_QUESTIONS_PER_HOUR = 30;

/** How long a Question may take unless QUESTION_TIME_LIMIT_SECONDS says otherwise, in seconds. */
export const DEFAULT_QUESTION_TIME_LIMIT_SECONDS = 120;

/** The model Questions are put to unless QUESTIONS_MODEL names another. */
export const DEFAULT_QUESTIONS_MODEL = "claude-sonnet-5-5";

/** A reason the server cannot start that its message fully explains. */
export class StartupError extends Error {
  override name = "StartupError";
}

class ConfigError extends StartupError {
  override name = "ConfigError";

  constructor(public readonly problems: string[]) {
    super(
      [
        "Decent Sync cannot start because of its environment variables:",
        ...problems.map((problem) => `  - ${problem}`),
      ].join("\n"),
    );
  }
}

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const problems: string[] = [];

  const databaseUrl = env.DATABASE_URL?.trim() ?? "";
  if (!databaseUrl) {
    problems.push(
      "DATABASE_URL is required: the PostgreSQL connection URL, for example postgresql://decent_sync:password@localhost:5432/decent_sync",
    );
  } else if (!/^postgres(ql)?:\/\//.test(databaseUrl)) {
    problems.push("DATABASE_URL must start with postgresql:// or postgres://");
  }

  const publicUrl = parsePublicUrl(env.PUBLIC_URL, problems);

  const port = parsePort(env.PORT, problems);
  const helloTimeoutMs = parseSeconds("SYNC_HELLO_TIMEOUT_SECONDS", env.SYNC_HELLO_TIMEOUT_SECONDS, 10, problems);
  const heartbeatIntervalMs = parseSeconds("SYNC_HEARTBEAT_SECONDS", env.SYNC_HEARTBEAT_SECONDS, 30, problems);
  const clientAddressHeader = parseHeaderName("CLIENT_ADDRESS_HEADER", env.CLIENT_ADDRESS_HEADER, problems);
  // fly.io's routing check every 10 s, with a timeout of 5 s.
  const drainGraceMs = parseSeconds("DRAIN_GRACE_SECONDS", env.DRAIN_GRACE_SECONDS, 15, problems, { zero: true });
  const liveViewKeepAliveMs = parseSeconds("LIVE_VIEW_KEEP_ALIVE_SECONDS", env.LIVE_VIEW_KEEP_ALIVE_SECONDS, 15, problems);
  const mcpEnabled = parseBoolean("MCP_ENABLED", env.MCP_ENABLED, true, problems);
  const loopbackClientMetadata = parseBoolean("TEST_LOOPBACK_CLIENT_METADATA", env.TEST_LOOPBACK_CLIENT_METADATA, false, problems);

  const testGithubUrl = env.TEST_GITHUB_URL?.trim() || null;
  if (testGithubUrl !== null && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(testGithubUrl)) {
    problems.push("TEST_GITHUB_URL is for tests only: a stand-in for GitHub on a loopback address, such as http://127.0.0.1:4010");
  }

  const questions = parseQuestions(env, problems);

  if (problems.length > 0) throw new ConfigError(problems);

  return {
    databaseUrl,
    publicUrl: publicUrl!,
    host: env.HOST?.trim() || "0.0.0.0",
    port,
    webDistDir: path.resolve(env.WEB_DIST_DIR?.trim() || path.join(serverDir, "../web/dist")),
    helloTimeoutMs,
    heartbeatIntervalMs,
    clientAddressHeader,
    drainGraceMs,
    liveViewKeepAliveMs,
    mcpEnabled,
    loopbackClientMetadata,
    testGithubUrl,
    questions,
  };
}

/**
 * The built-in assistant's settings. The model, the provider's address, the
 * tool calls, the Questions an hour and a Question's time limit are checked whether or not a key is set, so a mistake in
 * one shows as the server starts rather than once a key is added.
 */
function parseQuestions(env: NodeJS.ProcessEnv, problems: string[]): QuestionsConfig | null {
  const apiKey = env.ANTHROPIC_API_KEY?.trim() ?? "";
  const model = env.QUESTIONS_MODEL?.trim() || DEFAULT_QUESTIONS_MODEL;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/.test(model)) problems.push("QUESTIONS_MODEL must be a model's id, such as claude-sonnet-5-5");

  const rawUrl = env.ANTHROPIC_BASE_URL?.trim() ?? "";
  let baseUrl: string | null = null;
  if (rawUrl) {
    const url = URL.canParse(rawUrl) ? new URL(rawUrl) : undefined;
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.search || url.hash || url.username || url.password) {
      problems.push("ANTHROPIC_BASE_URL must be an http:// or https:// address with no query or credentials, such as https://api.anthropic.com");
    } else baseUrl = rawUrl;
  }

  const rawCalls = env.QUESTION_TOOL_CALLS?.trim();
  const maxToolCalls = rawCalls ? Number(rawCalls) : 12;
  if (!Number.isInteger(maxToolCalls) || maxToolCalls < 0 || maxToolCalls > 100) problems.push(`QUESTION_TOOL_CALLS must be a whole number from 0 to 100, not ${rawCalls}`);

  const rawPerHour = env.QUESTIONS_PER_HOUR?.trim();
  const perHour = rawPerHour ? Number(rawPerHour) : DEFAULT_QUESTIONS_PER_HOUR;
  if (!Number.isInteger(perHour) || perHour < 1 || perHour > 10_000) problems.push(`QUESTIONS_PER_HOUR must be a whole number from 1 to 10000, not ${rawPerHour}`);

  // Whole seconds, and at most an hour: a timer refuses a longer wait, and fires at once instead.
  const rawTimeLimit = env.QUESTION_TIME_LIMIT_SECONDS?.trim();
  const timeLimit = rawTimeLimit ? Number(rawTimeLimit) : DEFAULT_QUESTION_TIME_LIMIT_SECONDS;
  if (!Number.isInteger(timeLimit) || timeLimit < 1 || timeLimit > 3600) {
    problems.push(`QUESTION_TIME_LIMIT_SECONDS must be a whole number of seconds from 1 to 3600, not ${rawTimeLimit}`);
  }
  const timeLimitMs = timeLimit * 1000;

  return apiKey ? { apiKey, model, baseUrl, maxToolCalls, perHour, timeLimitMs } : null;
}

function parsePublicUrl(value: string | undefined, problems: string[]): URL | undefined {
  const raw = value?.trim() ?? "";
  if (!raw) {
    problems.push(
      "PUBLIC_URL is required: the http:// or https:// address people and plugins use to reach this server, for example https://sync.example.com",
    );
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push(`PUBLIC_URL is not a valid URL: ${raw}`);
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    problems.push(`PUBLIC_URL must start with http:// or https://, not ${url.protocol}//`);
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    problems.push("PUBLIC_URL must be an origin only, with no path, query or credentials");
  }
  return url;
}

function parsePort(value: string | undefined, problems: string[]): number {
  const raw = value?.trim();
  if (!raw) return 3000;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    problems.push(`PORT must be a whole number from 1 to 65535, not ${raw}`);
  }
  return port;
}

/** A positive number of seconds, or with `zero` also 0, possibly fractional, in milliseconds. */
function parseSeconds(
  name: string,
  value: string | undefined,
  defaultSeconds: number,
  problems: string[],
  { zero = false }: { zero?: boolean } = {},
): number {
  const raw = value?.trim();
  if (!raw) return defaultSeconds * 1000;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0 || (seconds === 0 && !zero)) {
    problems.push(`${name} must be a ${zero ? "non-negative" : "positive"} number of seconds, not ${raw}`);
  }
  return Math.round(seconds * 1000);
}

/** `true` or `false`, in any case, or the default when blank. */
function parseBoolean(name: string, value: string | undefined, defaultValue: boolean, problems: string[]): boolean {
  const raw = value?.trim().toLowerCase();
  if (!raw) return defaultValue;
  if (raw === "true") return true;
  if (raw === "false") return false;
  problems.push(`${name} must be true or false, not ${value!.trim()}`);
  return defaultValue;
}

/** An HTTP header name (a token, RFC 9110), lower-cased, or undefined when blank. */
function parseHeaderName(name: string, value: string | undefined, problems: string[]): string | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(raw)) {
    problems.push(`${name} must be an HTTP header name, such as X-Forwarded-For or X-Real-IP, not ${raw}`);
  }
  return raw.toLowerCase();
}
