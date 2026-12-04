-- Ticket #782 (ADR-0037): a weight a tablet's record of a batch holds that is
-- lower than the one known, and that no stored Shot of that tablet explains
-- as DYE2's own subtraction of a dose, is held back until a Shot explains it
-- or ten seconds pass. `weight_held_back` holds that weight and what an entry
-- of it needs; null, as for every row now, while none is held back. The
-- previous release neither reads nor writes it. No data is changed.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "tablet_bean_batches" ADD COLUMN "weight_held_back" JSONB;

COMMIT;
