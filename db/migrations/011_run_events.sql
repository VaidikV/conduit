-- Phase 3, decision 9: structured run events for observability.
CREATE TABLE run_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  workflow_id UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  step_id TEXT,
  step_index INT,
  duration_ms INT,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX run_events_workflow_idx ON run_events (workflow_id, created_at);
CREATE INDEX run_events_run_idx ON run_events (run_id, created_at);
