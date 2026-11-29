-- Ticket #771 (ADR-0039): Questions, which a barista asks on a tablet and the
-- built-in assistant answers. `locations.answers_questions`, whether a
-- Location answers them, off by default, and `locations.house_guidance`, its
-- own text added to every Question asked there, empty by default: both are
-- columns the previous release neither reads nor writes, each with a default,
-- so its writes go on as they are (ADR-0025). `questions`, each Question with
-- its answer, is a new table it never touches. No data is changed.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "locations" ADD COLUMN "answers_questions" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "locations" ADD COLUMN "house_guidance" TEXT NOT NULL DEFAULT '';

CREATE TABLE "questions" (
    "id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "machine_id" UUID NOT NULL,
    "tablet_id" UUID NOT NULL,
    "location_id" UUID NOT NULL,
    "barista" TEXT,
    "language" TEXT NOT NULL,
    "shot_id" TEXT,
    "question" TEXT NOT NULL,
    "answer" TEXT NOT NULL DEFAULT '',
    "ended" TEXT,
    "model" TEXT NOT NULL,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "cache_read_tokens" INTEGER NOT NULL DEFAULT 0,
    "cache_write_tokens" INTEGER NOT NULL DEFAULT 0,
    "house_guidance" TEXT NOT NULL,
    "tool_calls" JSONB NOT NULL DEFAULT '[]',
    "asked_at" TIMESTAMPTZ(3) NOT NULL DEFAULT transaction_timestamp(),
    "ended_at" TIMESTAMPTZ(3),

    CONSTRAINT "questions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "questions_machine_id_asked_at_idx" ON "questions"("machine_id", "asked_at");

CREATE INDEX "questions_conversation_id_asked_at_idx" ON "questions"("conversation_id", "asked_at");

ALTER TABLE "questions" ADD CONSTRAINT "questions_machine_id_fkey" FOREIGN KEY ("machine_id") REFERENCES "machines"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "questions" ADD CONSTRAINT "questions_location_id_fkey" FOREIGN KEY ("location_id") REFERENCES "locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
