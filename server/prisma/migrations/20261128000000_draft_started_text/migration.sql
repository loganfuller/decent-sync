-- Ticket #736: a Draft started from a Library Profile keeps that Profile's
-- title, author and notes as it read them then, so what publishing it
-- changes of them is worked out against what it began with, whatever
-- changed the Profile in a transaction still open as it began. Null for
-- every Draft before, and for each the previous release starts, which work
-- them out from the Profile's history as before (ADR-0025). No data is
-- changed.

BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "drafts" ADD COLUMN "started_text" JSONB;
COMMIT;
