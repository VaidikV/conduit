-- 015_workflow_search.sql: indexes for GET /workflows?search=&trigger=.
-- A substring search (ILIKE '%text%') cannot use a plain btree on name,
-- because the match can start anywhere. pg_trgm breaks each name into
-- three-character pieces and the GIN index maps pieces to rows, so a
-- substring lookup narrows to candidate rows instead of scanning all.
-- The trigger filter reads a value inside the definition JSONB, so it
-- gets an expression index on exactly that expression.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS workflows_name_trgm_idx
  ON workflows USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS workflows_trigger_type_idx
  ON workflows ((definition -> 'trigger' ->> 'type'));
-- Rows written before trigger validation tightened can carry shapes the
-- old API accepted and ran as manual: a non-object trigger, a
-- non-string or unknown type (["cron"] passed the old String(type)
-- check), or stray cron and timezone keys on a non-cron trigger. The
-- new validation rejects those shapes at run time, so normalize every
-- one of them to what it always behaved as. All three updates are
-- idempotent, so re-applying this file heals rows written later.
UPDATE workflows
SET definition = jsonb_set(definition, '{trigger}', '{"type": "manual"}')
WHERE jsonb_typeof(definition) = 'object'
  AND definition ? 'trigger'
  AND jsonb_typeof(definition -> 'trigger') <> 'object';
UPDATE workflows
SET definition = jsonb_set(
      definition, '{trigger}',
      ((definition -> 'trigger') - 'cron'::text - 'timezone'::text) || '{"type": "manual"}')
WHERE definition -> 'trigger' -> 'type' IS NOT NULL
  AND (jsonb_typeof(definition -> 'trigger' -> 'type') <> 'string'
       OR definition -> 'trigger' ->> 'type' NOT IN ('manual', 'cron', 'webhook'));
UPDATE workflows
SET definition = jsonb_set(
      definition, '{trigger}',
      (definition -> 'trigger') - 'cron'::text - 'timezone'::text)
WHERE jsonb_typeof(definition -> 'trigger') = 'object'
  AND definition -> 'trigger' ->> 'type' IS DISTINCT FROM 'cron'
  AND (definition -> 'trigger' ? 'cron'
       OR definition -> 'trigger' ? 'timezone');
