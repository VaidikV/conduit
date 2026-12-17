-- 017_run_pagination.sql: index for keyset paging of GET
-- /workflows/:id/runs?cursor=. A cursor is a (started_at, id)
-- position, and the page after it is the rows strictly below that
-- position in started_at DESC, id DESC order. The original index
-- from 002 stops at started_at, so a deep page would walk the
-- workflow's runs from the top discarding rows above the cursor.
-- With id in the index, Postgres seeks straight to the cursor
-- position and reads one page. The new index has the old one as a
-- prefix, so the old one is dropped: keeping both would tax every
-- run insert for a second copy of the same order. Filtered paging
-- already has its index from 016, which carries status first.
CREATE INDEX IF NOT EXISTS workflow_runs_workflow_started_idx
  ON workflow_runs (workflow_id, started_at DESC, id DESC);
DROP INDEX IF EXISTS workflow_runs_workflow_idx;
