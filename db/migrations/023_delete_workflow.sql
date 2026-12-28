-- Delete a workflow (phase 4, item 31): history belongs to the
-- workflow, so removing the workflow removes its runs, webhook
-- deliveries, and parallel joins with it. Secrets, step receipts,
-- and run events already cascade. Jobs carry no foreign key (the
-- payload names the run), so the delete transaction removes those
-- explicitly, dead letters included.
ALTER TABLE workflow_runs
  DROP CONSTRAINT workflow_runs_workflow_id_fkey,
  ADD CONSTRAINT workflow_runs_workflow_id_fkey
    FOREIGN KEY (workflow_id) REFERENCES workflows(id) ON DELETE CASCADE;

ALTER TABLE webhook_deliveries
  DROP CONSTRAINT webhook_deliveries_workflow_id_fkey,
  ADD CONSTRAINT webhook_deliveries_workflow_id_fkey
    FOREIGN KEY (workflow_id) REFERENCES workflows(id) ON DELETE CASCADE,
  DROP CONSTRAINT webhook_deliveries_run_id_fkey,
  ADD CONSTRAINT webhook_deliveries_run_id_fkey
    FOREIGN KEY (run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE;

ALTER TABLE parallel_joins
  DROP CONSTRAINT parallel_joins_run_id_fkey,
  ADD CONSTRAINT parallel_joins_run_id_fkey
    FOREIGN KEY (run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE;

-- Delete finds a workflow's jobs by the run id in the payload, the
-- same expression cancel and batch replay match on. Index it so
-- none of them scans the whole jobs table as history grows.
CREATE INDEX IF NOT EXISTS jobs_payload_run_id_idx
  ON jobs ((lower(payload->>'runId')));
