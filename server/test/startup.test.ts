import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assertBuilt } from "./support/builds.js";

// Runs the built server the way a self-hoster does, so `npm run build` first.
const main = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/main.js");
assertBuilt("protocol", "server");

function start(env: Record<string, string>, nodeOptions: string[] = []) {
  const { PATH, HOME } = process.env;
  return spawnSync(process.execPath, [...nodeOptions, main], {
    env: { PATH, HOME, ...env },
    encoding: "utf8",
    timeout: 20_000,
  });
}

describe("server startup", () => {
  it("refuses to start on a Node without Temporal, naming the version it needs", () => {
    // V8's flag stands in for a Node 26 built without Temporal, such as Homebrew's.
    const result = start({ DATABASE_URL: "postgresql://localhost:5432/decent_sync", PUBLIC_URL: "https://sync.example.com" }, [
      "--no-harmony-temporal",
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Decent Sync needs Node.js 26 or newer with Temporal");
    expect(result.stderr).toContain(`Node.js ${process.version} here lacks it`);
  });

  it("refuses to start without its required environment variables, naming each one", () => {
    const result = start({});

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Decent Sync cannot start because of its environment variables");
    expect(result.stderr).toContain("DATABASE_URL is required");
    expect(result.stderr).toContain("PUBLIC_URL is required");
  });

  it("refuses a public URL that is not an http(s) origin", () => {
    const result = start({
      DATABASE_URL: "postgresql://localhost:5432/decent_sync",
      PUBLIC_URL: "ws://sync.example.com/sync",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("PUBLIC_URL must start with http:// or https://");
    expect(result.stderr).toContain("PUBLIC_URL must be an origin only");
  });

  it("refuses a CLIENT_ADDRESS_HEADER that is not an HTTP header name, naming the variable", () => {
    const result = start({
      DATABASE_URL: "postgresql://localhost:5432/decent_sync",
      PUBLIC_URL: "https://sync.example.com",
      CLIENT_ADDRESS_HEADER: "X Forwarded For",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("CLIENT_ADDRESS_HEADER must be an HTTP header name, such as X-Forwarded-For or X-Real-IP, not X Forwarded For");
  });

  it("refuses the built-in assistant's settings it can't use, with or without a key, naming each variable and never the key (#771)", () => {
    const keys: Record<string, string>[] = [{}, { ANTHROPIC_API_KEY: "a-key-no-log-may-hold" }];
    for (const key of keys) {
      const result = start({
        DATABASE_URL: "postgresql://localhost:5432/decent_sync",
        PUBLIC_URL: "https://sync.example.com",
        ...key,
        QUESTIONS_MODEL: "claude sonnet",
        ANTHROPIC_BASE_URL: "api.anthropic.com",
        QUESTION_TOOL_CALLS: "a dozen",
        QUESTIONS_PER_HOUR: "plenty",
        QUESTION_TIME_LIMIT_SECONDS: "0",
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("QUESTIONS_MODEL must be a model's id, such as claude-sonnet-5-5");
      expect(result.stderr).toContain("ANTHROPIC_BASE_URL must be an http:// or https:// address with no query or credentials");
      expect(result.stderr).toContain("QUESTION_TOOL_CALLS must be a whole number from 0 to 100, not a dozen");
      expect(result.stderr).toContain("QUESTIONS_PER_HOUR must be a whole number from 1 to 10000, not plenty");
      expect(result.stderr).toContain("QUESTION_TIME_LIMIT_SECONDS must be a whole number of seconds from 1 to 3600, not 0");
      expect(`${result.stdout}${result.stderr}`).not.toContain("a-key-no-log-may-hold");
    }
    for (const calls of ["-1", "101", "1.5"]) {
      const result = start({ DATABASE_URL: "postgresql://localhost:5432/decent_sync", PUBLIC_URL: "https://sync.example.com", QUESTION_TOOL_CALLS: calls });
      expect(result.stderr, calls).toContain(`QUESTION_TOOL_CALLS must be a whole number from 0 to 100, not ${calls}`);
    }
    for (const seconds of ["3601", "99999999", "0.5"]) {
      const result = start({ DATABASE_URL: "postgresql://localhost:5432/decent_sync", PUBLIC_URL: "https://sync.example.com", QUESTION_TIME_LIMIT_SECONDS: seconds });
      expect(result.stderr, seconds).toContain(`QUESTION_TIME_LIMIT_SECONDS must be a whole number of seconds from 1 to 3600, not ${seconds}`);
    }
  });
});
