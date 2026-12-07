-- 009_run_deadline.sql: run deadlines (phase 3, decision 6).
--
-- A run may carry an overall deadline, set from the workflow definition's
-- deadlineSeconds when execution first starts. The executor checks it
-- before each step; the reaper enforces it for jobs stuck past it.
ALTER TABLE workflow_runs ADD COLUMN deadline_at TIMESTAMPTZ;
