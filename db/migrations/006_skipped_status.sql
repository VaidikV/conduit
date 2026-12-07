-- 006_skipped_status.sql: branching (ADR-009) needs a 'skipped' ledger state.
--
-- A step whose `if` condition is false is recorded as skipped, not absent:
-- the ledger stays the complete record of what the run decided. Widen the
-- status CHECK on step_executions only; workflow_runs never skips.

ALTER TABLE step_executions DROP CONSTRAINT IF EXISTS step_executions_status_check;
ALTER TABLE step_executions ADD CONSTRAINT step_executions_status_check
  CHECK (status IN ('running', 'succeeded', 'failed', 'skipped'));
