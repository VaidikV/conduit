-- 013_run_cancellation.sql: run cancellation (phase 4, item 8) needs a
-- 'cancelled' state everywhere a run's work can sit: the run itself, its
-- jobs (queued, claimed, or running when the operator cancels), the step
-- that was in flight, and a parallel join still waiting on branches.
-- Cancelled is terminal and distinct from failed: nobody's code broke,
-- a human said stop, and metrics and replay treat it that way.
ALTER TABLE workflow_runs DROP CONSTRAINT IF EXISTS workflow_runs_status_check;
ALTER TABLE workflow_runs ADD CONSTRAINT workflow_runs_status_check
  CHECK (status IN ('running', 'succeeded', 'failed', 'cancelled'));

ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_status_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_status_check
  CHECK (status IN ('queued', 'claimed', 'running', 'succeeded', 'failed', 'dead', 'cancelled'));

ALTER TABLE step_executions DROP CONSTRAINT IF EXISTS step_executions_status_check;
ALTER TABLE step_executions ADD CONSTRAINT step_executions_status_check
  CHECK (status IN ('running', 'succeeded', 'failed', 'skipped', 'cancelled'));

ALTER TABLE parallel_joins DROP CONSTRAINT IF EXISTS parallel_joins_status_check;
ALTER TABLE parallel_joins ADD CONSTRAINT parallel_joins_status_check
  CHECK (status IN ('waiting', 'succeeded', 'failed', 'cancelled'));
