-- Optimistic concurrency for workflow edits (ADR-038): the edit
-- dialog loads a version and PATCH can require it, so a save from a
-- stale editor conflicts loudly instead of overwriting another tab.
ALTER TABLE workflows ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1;
