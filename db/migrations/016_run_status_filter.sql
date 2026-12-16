-- 016_run_status_filter.sql: index for GET /workflows/:id/runs?status=.
-- The filter applies before the LIMIT 20, so asking for failed runs
-- finds the 20 most recent failures even when newer successes fill the
-- unfiltered page. Without this index that query walks the workflow's
-- runs newest first and discards non-matching rows until it has 20,
-- which is a long walk when failures are rare. With status in the
-- index, Postgres seeks straight to the matching slice, already in
-- started_at order. The id tiebreak matches the ORDER BY, so runs
-- started in the same instant list in a stable order.
CREATE INDEX IF NOT EXISTS workflow_runs_workflow_status_idx
  ON workflow_runs (workflow_id, status, started_at DESC, id DESC);
