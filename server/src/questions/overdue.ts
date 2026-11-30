import { type Config, DEFAULT_QUESTION_TIME_LIMIT_SECONDS } from "../config.js";

/**
 * How long past its time limit a Question's row is left to the instance
 * answering it before any instance ends it (`endOverdue` in
 * questions.service.ts): that instance's own limit is counted from a little
 * after the row's `asked_at`, once the transaction storing it has committed.
 */
export const OVERDUE_GRACE_MS = 5_000;

/**
 * How many seconds after it was asked a Question left with no end is
 * overdue: past its time limit and `OVERDUE_GRACE_MS`, so whichever instance
 * was answering it has died.
 */
export function overdueAfterSeconds(config: Config): number {
  return ((config.questions?.timeLimitMs ?? DEFAULT_QUESTION_TIME_LIMIT_SECONDS * 1000) + OVERDUE_GRACE_MS) / 1000;
}
