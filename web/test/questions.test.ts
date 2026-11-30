import { describe, expect, it } from "vitest";
import { endingLabel, failureText, sumOf, tokenCount, tokensIn } from "../src/lib/questions.js";

describe("what the Questions page says of a Question", () => {
  it("names how it ended, and Running while it has no end", () => {
    expect([null, "finished", "stopped", "failed"].map(endingLabel)).toEqual(["Running", "Finished", "Stopped", "Failed"]);
  });

  it("says why one failed, and nothing for one that did not", () => {
    expect(failureText("failed", "providerDeclined")).toBe("the model provider declined to answer");
    expect(failureText("failed", "timeLimit")).toBe("it was still being answered when its time was up");
    // A reason a later server names is given as it names it, and one with none as the server's own failure.
    expect(failureText("failed", "somethingNew")).toBe("somethingNew");
    expect(failureText("failed", null)).toBe("something went wrong in the server");
    expect(failureText("finished", null)).toBeUndefined();
    expect(failureText(null, null)).toBeUndefined();
  });

  it("counts every input token as tokens in, those read from and written to the cache among them", () => {
    expect(tokensIn({ inputTokens: 120, outputTokens: 40, cacheReadTokens: 9_000, cacheWriteTokens: 300 })).toBe(9_420);
    expect(tokenCount(9_420)).toBe("9,420");
    expect(tokenCount(0)).toBe("0");
  });

  it("sums the Locations' totals", () => {
    const lab = { questions: 2, inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 };
    const uptown = { questions: 1, inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 };
    expect(sumOf([lab, uptown])).toEqual({ questions: 3, inputTokens: 11, outputTokens: 22, cacheReadTokens: 33, cacheWriteTokens: 44 });
    expect(sumOf([])).toEqual({ questions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });
});
