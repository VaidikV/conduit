-- Phase 4, item 20: metrics time window. GET /metrics?window=24h|7d|30d
-- aggregates run_events from a trailing cutoff across every workflow, so
-- the window read is by event time first, not by workflow. The included
-- columns are everything the aggregation reads, so a windowed metrics
-- query can be answered from the index alone.
CREATE INDEX run_events_created_idx
  ON run_events (created_at)
  INCLUDE (workflow_id, event_type, duration_ms);
