-- Ticket #773 (ADR-0039): the Questions page lists every Question newest
-- first, and narrows them and totals their tokens by Location and time. Two
-- indexes of `questions`, a table the previous release never touches and
-- that holds at most a few Questions a Machine an hour: by when each was
-- asked, and by its Location and then. No data is changed.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE INDEX "questions_asked_at_idx" ON "questions"("asked_at");
CREATE INDEX "questions_location_id_asked_at_idx" ON "questions"("location_id", "asked_at");

COMMIT;
