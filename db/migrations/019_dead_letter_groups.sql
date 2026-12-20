-- 019_dead_letter_groups.sql: index for dead-letter grouping (ADR-026).
-- A group is one workflow plus one last error, and the last error is the
-- newest step error on the job's run. Grouping reads that error for
-- every dead job, not just one page, so the lateral lookup needs to
-- land on the newest error row directly instead of walking the run's
-- steps. The partial index holds only error rows, in the exact order
-- the lookup reads them: finished_at descending, nulls last, then
-- step_index descending. It also serves the flat list's last_error.
CREATE INDEX IF NOT EXISTS step_executions_last_error_idx
  ON step_executions (run_id, finished_at DESC NULLS LAST, step_index DESC)
  WHERE error IS NOT NULL;
