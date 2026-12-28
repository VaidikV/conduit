-- Phase 4, items 27 and 28: Run dialog prefill and pausing a schedule.
-- The prefill reads the newest hand-started run (manual or re-run) for
-- one workflow, so the index is partial on exactly those triggers and
-- carries the input the dialog shows.
CREATE INDEX IF NOT EXISTS workflow_runs_last_manual_input_idx
  ON workflow_runs (workflow_id, started_at DESC, id DESC)
  INCLUDE (input, trigger)
  WHERE trigger IN ('manual', 'rerun');

-- Pausing is a property of the schedule, not the definition: the cron
-- expression stays put, the scheduler simply never claims a tick while
-- this is true. Manual runs and webhook deliveries are unaffected.
ALTER TABLE workflows
  ADD COLUMN IF NOT EXISTS schedule_paused BOOLEAN NOT NULL DEFAULT false;
