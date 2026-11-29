// What the Questions page says of a Question (#773): how it ended, and its
// tokens. Pure, so it is tested without a page.

/** A Question's tokens, as the model provider counted them: its input in three parts, and its output. */
export interface QuestionTokens {
  /** Input neither read from the provider's cache nor written to it. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export type QuestionEnding = "finished" | "stopped" | "failed";

/** Why a Question failed, as the server names it (QUESTION_FAILURES in protocol/), and as the page says it. */
const FAILURES: Record<string, string> = {
  providerError: "the model provider could not be reached or returned an error",
  providerDeclined: "the model provider declined to answer",
  timeLimit: "it was still being answered when its time was up",
  incomplete: "the model stopped without an answer",
  interrupted: "the server stopped while it was answering",
  serverError: "something went wrong in the server",
};

/** How a Question ended, in a word: Running while it is still being answered. */
export function endingLabel(ended: string | null): string {
  if (ended === null) return "Running";
  if (ended === "finished") return "Finished";
  if (ended === "stopped") return "Stopped";
  return "Failed";
}

/** Why a Question failed, as a clause, such as "the model provider declined to answer"; undefined for one that did not. A reason this page has no words for is given as the server names it. */
export function failureText(ended: string | null, reason: string | null): string | undefined {
  if (ended !== "failed") return undefined;
  return reason === null ? FAILURES.serverError : (FAILURES[reason] ?? reason);
}

/** Every input token of a Question or a total: those read from the provider's cache and written to it among them. */
export function tokensIn(tokens: QuestionTokens): number {
  return tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens;
}

/** A count of tokens, with its thousands grouped, such as 12,480. */
export function tokenCount(count: number): string {
  return count.toLocaleString("en-US");
}

/** The sum of several Locations' totals, for the row under them. */
export function sumOf<T extends QuestionTokens & { questions: number }>(totals: readonly T[]): QuestionTokens & { questions: number } {
  const sum = { questions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const each of totals) {
    sum.questions += each.questions;
    sum.inputTokens += each.inputTokens;
    sum.outputTokens += each.outputTokens;
    sum.cacheReadTokens += each.cacheReadTokens;
    sum.cacheWriteTokens += each.cacheWriteTokens;
  }
  return sum;
}
