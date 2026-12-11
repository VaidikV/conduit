-- Dead-letter alerting (phase 4, item 3): record when a dead job has been
-- announced to the operator's webhook, so the bell path (pg_notify on
-- 'dead_letters') and the periodic sweep can share one exactly-once claim.
-- A job is claimed for alerting by setting alerted_at; a failed delivery
-- clears it again so the sweep retries.
ALTER TABLE jobs ADD COLUMN alerted_at TIMESTAMPTZ;

CREATE INDEX idx_jobs_unalerted_dead ON jobs (updated_at)
  WHERE status = 'dead' AND alerted_at IS NULL;
