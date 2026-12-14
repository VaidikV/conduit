-- 014_run_rerun.sql: re-running a finished run (phase 4, item 9).
--
-- A run's input used to live only in its job payload. Jobs are the
-- delivery mechanism and get cleaned up; the run is the audit log, so
-- the input belongs on the run row, where a re-run can copy it long
-- after the job is gone. Existing runs are backfilled from the earliest
-- workflow_run job that carried their input.
-- IF NOT EXISTS throughout: the migration runner records a file as
-- applied in a separate query after running it, so a crash in between
-- re-applies this file on next boot and it must not fail or block
-- every later migration behind it.
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS input JSONB NOT NULL DEFAULT '{}'::jsonb;

UPDATE workflow_runs r
SET input = j.payload->'input'
FROM (
  SELECT DISTINCT ON (lower(payload->>'runId'))
         lower(payload->>'runId') AS rid, payload
  FROM jobs
  WHERE kind = 'workflow_run'
    AND payload ? 'input'
  ORDER BY lower(payload->>'runId'), created_at, id
) j
WHERE r.id::text = j.rid
  AND r.input = '{}'::jsonb;

-- Lineage: a re-run points at the run it copies, so a chain of retries
-- by hand reads as a chain, not as unrelated runs. SET NULL keeps the
-- re-run if the original is ever deleted.
ALTER TABLE workflow_runs
  ADD COLUMN IF NOT EXISTS rerun_of UUID REFERENCES workflow_runs(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS workflow_runs_rerun_of_idx
  ON workflow_runs (rerun_of) WHERE rerun_of IS NOT NULL;

-- A re-run is its own trigger kind: the original trigger (cron, manual,
-- webhook) stays visible through the rerun_of chain, and the new run
-- does not pretend a webhook delivered it again.
ALTER TABLE workflow_runs DROP CONSTRAINT IF EXISTS workflow_runs_trigger_check;
ALTER TABLE workflow_runs ADD CONSTRAINT workflow_runs_trigger_check
  CHECK (trigger IN ('cron', 'manual', 'webhook', 'rerun'));
