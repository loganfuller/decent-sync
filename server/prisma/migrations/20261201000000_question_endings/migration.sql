-- Ticket #772 (ADR-0039): how a Question fails, a Stop, and the answer so far.
-- Three columns of `questions`, a table the previous release never touches:
-- `failure`, why a Question that ended as failed did, `stop_asked_at`, when its
-- tablet asked for it to be stopped, both null until then, and `last_piece`,
-- the number of the last piece pushed as its answer was last written down,
-- 0 by default. No data is changed.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "questions" ADD COLUMN "failure" TEXT;
ALTER TABLE "questions" ADD COLUMN "stop_asked_at" TIMESTAMPTZ(3);
ALTER TABLE "questions" ADD COLUMN "last_piece" INTEGER NOT NULL DEFAULT 0;

COMMIT;
