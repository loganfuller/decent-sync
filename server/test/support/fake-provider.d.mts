/** What a request is answered with when nothing is scripted. */
export declare const DEFAULT_TEXT: string;

/** The model a turn that fell back says served it. */
export declare const FALLBACK_MODEL: string;

/** The key a test's server is given: made up, and no provider's. */
export declare const FAKE_API_KEY: string;

/** A turn of the model's, as a test scripts it (fake-provider.mjs). */
export interface Turn {
  /** What it writes, streamed in small pieces. */
  text?: string;
  /** The tools it calls, after any text. */
  tools?: { name: string; input: unknown }[];
  /** Its stop reason, where not the one its content gives. */
  stop?: string;
  /** An HTTP error in place of an answer. */
  error?: { status: number; type?: string; message?: string };
  /** An error event in place of the stream's end, after its content, as when the API is overloaded mid-answer. */
  breakOff?: { type?: string; message?: string };
  /** How long it waits before it answers. */
  delayMs?: number;
  /** It streams its content, then waits to be released before it gives its stop reason and ends. */
  hold?: boolean;
  /** The turn fell back: the requested model wrote this, then declined, and the fallback model wrote the rest after a `fallback` block. */
  fellBack?: { text?: string; tools?: { name: string; input: unknown }[] };
  /** The output tokens it reports, where not counted from its content. */
  outputTokens?: number;
}

/** A request to `/v1/messages` the fake provider received. */
export interface ReceivedRequest {
  path: string;
  /** The API key it sent, as `x-api-key` or as a bearer token, or null where it sent none. */
  apiKey: string | null;
  /** Its other headers. */
  headers: Record<string, string>;
  body: Record<string, unknown> & { messages: unknown[] };
}

export interface FakeProvider {
  /** Its address, for ANTHROPIC_BASE_URL. */
  url: string;
  /** Every request it received, oldest first. */
  requests: ReceivedRequest[];
  /** Adds turns for the requests to come, each answered with the next. */
  script(...turns: Turn[]): void;
  /** How many scripted turns no request has taken yet. */
  readonly left: number;
  /** Lets every held turn give its stop reason and end. */
  release(): void;
  /** Forgets what was scripted, what was received and what was cached, and releases every held turn. */
  reset(): void;
  close(): Promise<void>;
}

export declare function startFakeProvider(options?: { port?: number }): Promise<FakeProvider>;

/** The settings a server needs to ask a fake provider in place of Anthropic's API. */
export declare function providerEnv(provider: { url: string }): { ANTHROPIC_API_KEY: string; ANTHROPIC_BASE_URL: string };
