-- 018_dead_letter_pagination.sql: index for keyset paging of GET
-- /jobs?cursor= (ADR-024). A cursor is an (updated_at, id) position,
-- and the page after it is the rows strictly below that position in
-- updated_at DESC, id DESC order, inside one status. The status-only
-- index from 005 finds the pile but cannot seek to the cursor, so a
-- deep page would walk the pile from the top discarding rows above
-- the cursor. With updated_at and id in the index, Postgres seeks
-- straight to the position and reads one page. The new index has the
-- 005 index as a prefix, so the old one is dropped: keeping both
-- would tax every job insert for a second copy of the same order.
-- The unfiltered list (no status) still sorts, as it did before: it
-- is a diagnostic view, and the dead-letter queue is the paged one.
CREATE INDEX IF NOT EXISTS jobs_status_updated_idx
  ON jobs (status, updated_at DESC, id DESC);
DROP INDEX IF EXISTS jobs_status_idx;
