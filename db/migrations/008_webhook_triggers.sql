-- 008_webhook_triggers.sql: webhook triggers (phase 3, decision 5).
--
-- A webhook-triggered workflow carries its own shared secret on the
-- workflows row. The secret is returned once, at creation, and never in
-- list responses.
ALTER TABLE workflows ADD COLUMN webhook_secret TEXT;

-- Dedupe record for inbound webhook deliveries: one row per (workflow,
-- event id). The trigger endpoint inserts this in the same transaction as
-- the run it creates, so a retried delivery finds the existing row, rolls
-- its own run back, and returns the original run instead of starting a
-- second one.
CREATE TABLE webhook_deliveries (
  workflow_id UUID NOT NULL REFERENCES workflows(id),
  event_id    TEXT NOT NULL,
  run_id      UUID NOT NULL REFERENCES workflow_runs(id),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workflow_id, event_id)
);
