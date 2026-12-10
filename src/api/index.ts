import 'dotenv/config';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool from '../lib/db.js';
import { replayDeadJob } from '../lib/queue.js';
import {
  scheduleRun,
  triggerWorkflow,
  validateDefinition,
} from '../lib/executor.js';
import {
  encryptSecretValue,
  validateSecretName,
  validateSecretValue,
  SecretsNotConfiguredError,
  type EncryptedSecret,
} from '../lib/secrets.js';

/** Compare two secrets without leaking length or content through timing. */
function secretsEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

// The webhook trigger verifies HMAC signatures over the exact request
// bytes, so the JSON parser keeps the raw buffer on the request.
interface RawBodyRequest extends express.Request {
  rawBody?: Buffer;
}

/**
 * Verify a GitHub-style HMAC signature on a webhook delivery:
 * `X-Webhook-Signature-256: sha256=<hex>`, HMAC-SHA256 of the raw request
 * body keyed by the workflow's webhook secret. The signature proves the
 * sender holds the secret without sending it, and binds the signature to
 * the exact bytes delivered, so a tampered body fails. Malformed headers
 * and non-JSON bodies (no raw bytes captured) fail closed.
 */
function verifyWebhookSignature(
  rawBody: Buffer | undefined,
  secret: string | null,
  signature: string | undefined,
): boolean {
  if (signature === undefined || secret === null || rawBody === undefined) {
    return false;
  }
  if (!signature.startsWith('sha256=')) return false;
  const provided = Buffer.from(signature.slice('sha256='.length), 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

const app = express();
app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as RawBodyRequest).rawBody = buf;
    },
  }),
);

// Control plane: the single-page UI lives in public/ at the repo root and is
// served by the API itself, so one process is the whole product. No build step.
const publicDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'public',
);
app.use(express.static(publicDir));

const JOB_STATUSES = ['queued', 'claimed', 'running', 'succeeded', 'failed', 'dead'];
const JOB_COLUMNS =
  'id, queue, kind, status, attempts, max_attempts, replay_count, payload, claimed_by, created_at, updated_at';

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, db: 'up' });
  } catch {
    res.status(503).json({ ok: false, db: 'down' });
  }
});

app.get('/workflows', async (_req, res) => {
  const { rows } = await pool.query(
    'SELECT id, name, definition, next_run_at FROM workflows ORDER BY name',
  );
  res.json(rows);
});

app.post('/workflows', async (req, res) => {
  const { name, definition, webhookSecret } = req.body ?? {};
  if (typeof name !== 'string' || name.length === 0) {
    res.status(400).json({ error: 'name is required' });
    return;
  }
  try {
    validateDefinition(definition);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'invalid definition' });
    return;
  }
  // Webhook-triggered workflows carry their own shared secret. The author
  // may supply one, or one is generated. It is returned once, here, and
  // never in list responses.
  const isWebhook = (definition as { trigger?: { type?: string } })?.trigger?.type === 'webhook';
  let secret: string | null = null;
  if (isWebhook) {
    if (webhookSecret !== undefined) {
      if (typeof webhookSecret !== 'string' || webhookSecret.length === 0 || webhookSecret.length > 255) {
        res.status(400).json({ error: 'webhookSecret must be a non-empty string of at most 255 characters' });
        return;
      }
      secret = webhookSecret;
    } else {
      secret = randomBytes(32).toString('hex');
    }
  }
  const { rows } = await pool.query(
    `INSERT INTO workflows (name, definition, webhook_secret) VALUES ($1, $2, $3)
     RETURNING id, name, definition, webhook_secret`,
    [name, JSON.stringify(definition), secret],
  );
  const wf = rows[0] as Record<string, unknown>;
  // The secret is shown once, at creation. GET /workflows never returns it.
  res.status(201).json(
    secret !== null
      ? { id: wf.id, name: wf.name, definition: wf.definition, webhook_secret: secret }
      : { id: wf.id, name: wf.name, definition: wf.definition },
  );
});

// Workflow update (phase 4, item 2): a workflow can be changed after
// creation without recreating it and losing its id and history. Any of
// name, definition, and webhookSecret may be updated; at least one must be
// present. A definition replace is validated exactly like creation,
// including the cron expression. The executor reads the definition live
// from the workflows table when a run starts (and again on resume), so an
// update takes effect for the next run and for any queued run that has not
// started yet; a run already executing keeps the definition it loaded.
// Changing the definition resets next_run_at: the old schedule is
// meaningless under the new trigger, and the scheduler treats NULL as due
// and computes the next occurrence from now. Changing away from a webhook
// trigger clears the stored secret; changing to one keeps the existing
// secret, or generates one (returned once, like creation) when there is
// none. A stored secret is never returned, only a newly set one.
app.patch('/workflows/:id', async (req, res) => {
  const { name, definition, webhookSecret } = req.body ?? {};
  const hasName = name !== undefined;
  const hasDefinition = definition !== undefined;
  const hasSecret = webhookSecret !== undefined;
  if (!hasName && !hasDefinition && !hasSecret) {
    res.status(400).json({ error: 'nothing to update: pass name, definition, or webhookSecret' });
    return;
  }
  if (hasName && (typeof name !== 'string' || name.length === 0)) {
    res.status(400).json({ error: 'name must be a non-empty string' });
    return;
  }
  if (hasDefinition) {
    try {
      validateDefinition(definition);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'invalid definition' });
      return;
    }
  }
  if (
    hasSecret &&
    (typeof webhookSecret !== 'string' ||
      webhookSecret.length === 0 ||
      webhookSecret.length > 255)
  ) {
    res.status(400).json({ error: 'webhookSecret must be a non-empty string of at most 255 characters' });
    return;
  }
  const { rows } = await pool.query(
    'SELECT id, name, definition, webhook_secret FROM workflows WHERE id = $1',
    [req.params.id],
  );
  if (rows.length === 0) {
    res.status(404).json({ error: 'workflow not found' });
    return;
  }
  const wf = rows[0] as Record<string, unknown>;
  const newDefinition = (hasDefinition ? definition : wf.definition) as {
    trigger?: { type?: string };
  };
  const newTrigger = newDefinition.trigger?.type;
  const oldTrigger = (wf.definition as { trigger?: { type?: string } }).trigger?.type;
  if (hasSecret && newTrigger !== 'webhook') {
    res.status(400).json({ error: 'webhookSecret only applies to webhook-triggered workflows' });
    return;
  }
  let secret: string | null = wf.webhook_secret as string | null;
  let secretIsNew = false;
  if (newTrigger === 'webhook') {
    if (hasSecret) {
      secret = webhookSecret as string;
      secretIsNew = true;
    } else if (secret === null) {
      secret = randomBytes(32).toString('hex');
      secretIsNew = true;
    }
  } else if (oldTrigger === 'webhook') {
    secret = null;
  }
  const { rows: urows } = await pool.query(
    `UPDATE workflows
     SET name = $2,
         definition = $3,
         webhook_secret = $4,
         next_run_at = CASE WHEN $5 THEN NULL ELSE next_run_at END,
         updated_at = now()
     WHERE id = $1
     RETURNING id, name, definition, next_run_at`,
    [
      req.params.id,
      hasName ? name : wf.name,
      JSON.stringify(newDefinition),
      secret,
      hasDefinition,
    ],
  );
  const updated = urows[0] as Record<string, unknown>;
  res.json(
    secretIsNew
      ? { ...updated, webhook_secret: secret }
      : updated,
  );
});

app.post('/workflows/:id/run', async (req, res) => {
  const { rows } = await pool.query('SELECT id, name FROM workflows WHERE id = $1', [
    req.params.id,
  ]);
  if (rows.length === 0) {
    res.status(404).json({ error: 'workflow not found' });
    return;
  }
  const { runId, jobId } = await scheduleRun({
    workflowId: req.params.id,
    workflowName: rows[0].name as string,
    trigger: 'manual',
    input: req.body ?? {},
  });
  res.status(202).json({ runId, jobId, workflowId: req.params.id });
});

// Webhook trigger: the outside world starts a run. Authenticates either
// with the workflow's shared secret (X-Webhook-Secret header, or a Bearer
// token) or with an HMAC signature over the raw body
// (X-Webhook-Signature-256: sha256=<hex>), which proves the sender holds
// the secret without sending it and fails on a tampered body. Deliveries
// are deduplicated by event id (X-Event-Id header, or Idempotency-Key).
// A repeat returns the original run instead of starting a second one.
// The request body becomes the run's input.
app.post('/workflows/:id/trigger', async (req, res) => {
  const { rows } = await pool.query(
    'SELECT id, name, definition, webhook_secret FROM workflows WHERE id = $1',
    [req.params.id],
  );
  if (rows.length === 0) {
    res.status(404).json({ error: 'workflow not found' });
    return;
  }
  const wf = rows[0] as Record<string, unknown>;
  const triggerType = (wf.definition as { trigger?: { type?: string } })?.trigger?.type;
  if (triggerType !== 'webhook') {
    res.status(400).json({ error: 'workflow is not webhook-triggered' });
    return;
  }
  const headerSecret =
    req.header('x-webhook-secret') ??
    req.header('authorization')?.replace(/^Bearer /i, '');
  const storedSecret = wf.webhook_secret as string | null;
  const bearerOk =
    headerSecret !== undefined &&
    storedSecret !== null &&
    secretsEqual(headerSecret, storedSecret);
  const signatureOk = verifyWebhookSignature(
    (req as RawBodyRequest).rawBody,
    storedSecret,
    req.header('x-webhook-signature-256'),
  );
  if (!bearerOk && !signatureOk) {
    res.status(401).json({ error: 'invalid webhook secret or signature' });
    return;
  }
  const eventId =
    req.header('x-event-id') ?? req.header('idempotency-key') ?? undefined;
  if (eventId !== undefined && (eventId.length === 0 || eventId.length > 255)) {
    res.status(400).json({ error: 'event id must be 1 to 255 characters' });
    return;
  }
  const result = await triggerWorkflow({
    workflowId: req.params.id,
    workflowName: wf.name as string,
    eventId,
    input: req.body ?? {},
  });
  res.status(result.deduped ? 200 : 202).json({
    runId: result.runId,
    jobId: result.jobId,
    workflowId: req.params.id,
    deduped: result.deduped,
  });
});

// Secrets (phase 3, decision 7): named values encrypted at rest with
// envelope encryption, interpolated as {{ secrets.NAME }} at execution time
// only. The value is accepted here and never returned by any endpoint: list
// responses carry names and timestamps only, and the workflow responses
// never include secrets at all.
app.post('/workflows/:id/secrets', async (req, res) => {
  const { rows } = await pool.query('SELECT id FROM workflows WHERE id = $1', [
    req.params.id,
  ]);
  if (rows.length === 0) {
    res.status(404).json({ error: 'workflow not found' });
    return;
  }
  const { name, value } = req.body ?? {};
  try {
    validateSecretName(name);
    validateSecretValue(value);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'invalid secret' });
    return;
  }
  let encrypted: EncryptedSecret;
  try {
    encrypted = encryptSecretValue(value as string);
  } catch (err) {
    if (err instanceof SecretsNotConfiguredError) {
      res.status(503).json({ error: err.message });
      return;
    }
    throw err;
  }
  const { rows: srows } = await pool.query(
    `INSERT INTO secrets (workflow_id, name, iv, ciphertext, wrapped_dek, wrapped_dek_iv)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (workflow_id, name) DO UPDATE
       SET iv = EXCLUDED.iv,
           ciphertext = EXCLUDED.ciphertext,
           wrapped_dek = EXCLUDED.wrapped_dek,
           wrapped_dek_iv = EXCLUDED.wrapped_dek_iv,
           updated_at = now()
     RETURNING name, created_at, updated_at`,
    [req.params.id, name, encrypted.iv, encrypted.ciphertext, encrypted.wrappedDek, encrypted.wrappedDekIv],
  );
  res.status(201).json(srows[0]);
});

app.get('/workflows/:id/secrets', async (req, res) => {
  const { rows } = await pool.query('SELECT id FROM workflows WHERE id = $1', [
    req.params.id,
  ]);
  if (rows.length === 0) {
    res.status(404).json({ error: 'workflow not found' });
    return;
  }
  const { rows: srows } = await pool.query(
    `SELECT name, created_at, updated_at FROM secrets
     WHERE workflow_id = $1 ORDER BY name`,
    [req.params.id],
  );
  res.json(srows);
});

app.delete('/workflows/:id/secrets/:name', async (req, res) => {
  const { rowCount } = await pool.query(
    `DELETE FROM secrets WHERE workflow_id = $1 AND name = $2`,
    [req.params.id, req.params.name],
  );
  if (rowCount === 0) {
    res.status(404).json({ error: 'secret not found' });
    return;
  }
  res.json({ deleted: req.params.name });
});

// Observability (phase 3, decision 9): per-workflow counts, durations, and
// failure rates, aggregated from the run_events table. A workflow with no
// runs appears with zeros. Optional ?workflowId= narrows to one workflow.
app.get('/metrics', async (req, res) => {
  const workflowId =
    typeof req.query.workflowId === 'string' && req.query.workflowId.length > 0
      ? req.query.workflowId
      : null;
  const where = workflowId ? 'WHERE w.id = $1' : '';
  const params = workflowId ? [workflowId] : [];
  const { rows } = await pool.query(
    `SELECT w.id AS workflow_id, w.name AS workflow_name,
       COUNT(*) FILTER (WHERE e.event_type = 'run_succeeded') AS runs_succeeded,
       COUNT(*) FILTER (WHERE e.event_type = 'run_failed') AS runs_failed,
       COUNT(*) FILTER (WHERE e.event_type IN ('step_succeeded', 'step_failed', 'step_skipped', 'step_timeout')) AS steps,
       COUNT(*) FILTER (WHERE e.event_type = 'step_failed') AS step_failures,
       COUNT(*) FILTER (WHERE e.event_type = 'step_timeout') AS timeouts,
       COUNT(*) FILTER (WHERE e.event_type = 'step_skipped') AS steps_skipped,
       ROUND(AVG(e.duration_ms) FILTER (WHERE e.event_type IN ('run_succeeded', 'run_failed')))::int AS avg_duration_ms,
       ROUND(percentile_cont(0.95) WITHIN GROUP (ORDER BY e.duration_ms) FILTER (WHERE e.event_type IN ('run_succeeded', 'run_failed')))::int AS p95_duration_ms
     FROM workflows w
     LEFT JOIN run_events e ON e.workflow_id = w.id
     ${where}
     GROUP BY w.id, w.name
     ORDER BY w.name`,
    params,
  );
  const dwhere = workflowId
    ? `WHERE workflow_id = $1 AND event_type IN ('run_succeeded', 'run_failed')`
    : `WHERE event_type IN ('run_succeeded', 'run_failed')`;
  const { rows: drows } = await pool.query(
    `SELECT ROUND(AVG(duration_ms))::int AS avg_ms,
       ROUND(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms))::int AS p95_ms
     FROM run_events
     ${dwhere}`,
    params,
  );
  const workflows = rows.map((r) => {
    const succeeded = Number(r.runs_succeeded);
    const failed = Number(r.runs_failed);
    const runs = succeeded + failed;
    return {
      workflowId: r.workflow_id,
      workflowName: r.workflow_name,
      runs,
      succeeded,
      failed,
      failureRate: runs === 0 ? 0 : failed / runs,
      avgDurationMs: r.avg_duration_ms === null ? null : Number(r.avg_duration_ms),
      p95DurationMs: r.p95_duration_ms === null ? null : Number(r.p95_duration_ms),
      steps: Number(r.steps),
      stepFailures: Number(r.step_failures),
      timeouts: Number(r.timeouts),
      stepsSkipped: Number(r.steps_skipped),
    };
  });
  const totals = workflows.reduce(
    (acc, w) => ({
      runs: acc.runs + w.runs,
      succeeded: acc.succeeded + w.succeeded,
      failed: acc.failed + w.failed,
      steps: acc.steps + w.steps,
      stepFailures: acc.stepFailures + w.stepFailures,
      timeouts: acc.timeouts + w.timeouts,
    }),
    { runs: 0, succeeded: 0, failed: 0, steps: 0, stepFailures: 0, timeouts: 0 },
  );
  res.json({
    generatedAt: new Date().toISOString(),
    workflows,
    totals: {
      ...totals,
      failureRate: totals.runs === 0 ? 0 : totals.failed / totals.runs,
      avgDurationMs: drows[0].avg_ms === null ? null : Number(drows[0].avg_ms),
      p95DurationMs: drows[0].p95_ms === null ? null : Number(drows[0].p95_ms),
    },
  });
});

app.get('/workflows/:id/runs', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, workflow_id, trigger, status, started_at, finished_at, deadline_at
     FROM workflow_runs WHERE workflow_id = $1 ORDER BY started_at DESC LIMIT 20`,
    [req.params.id],
  );
  res.json(rows);
});

app.get('/runs/:id', async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM workflow_runs WHERE id = $1', [
    req.params.id,
  ]);
  if (rows.length === 0) {
    res.status(404).json({ error: 'run not found' });
    return;
  }
  const steps = await pool.query(
    `SELECT id, step_id, step_index, status, attempt, input, output, error,
            started_at, finished_at
     FROM step_executions WHERE run_id = $1 ORDER BY step_index`,
    [req.params.id],
  );
  res.json({ ...rows[0], steps: steps.rows });
});

app.get('/jobs/:id', async (req, res) => {
  const { rows } = await pool.query(
    'SELECT id, kind, status, attempts, claimed_by, created_at, updated_at FROM jobs WHERE id = $1',
    [req.params.id],
  );
  if (rows.length === 0) {
    res.status(404).json({ error: 'job not found' });
    return;
  }
  res.json(rows[0]);
});

// Dead-letter visibility: list jobs, optionally filtered by status.
// GET /jobs?status=dead is the dead-letter queue.
app.get('/jobs', async (req, res) => {
  const status = req.query.status;
  if (
    status !== undefined &&
    (typeof status !== 'string' || !JOB_STATUSES.includes(status))
  ) {
    res.status(400).json({ error: `status must be one of: ${JOB_STATUSES.join(', ')}` });
    return;
  }
  const { rows } =
    status === undefined
      ? await pool.query(
          `SELECT ${JOB_COLUMNS} FROM jobs ORDER BY updated_at DESC LIMIT 100`,
        )
      : await pool.query(
          `SELECT ${JOB_COLUMNS} FROM jobs WHERE status = $1 ORDER BY updated_at DESC LIMIT 100`,
          [status],
        );
  res.json(rows);
});

// Dead-letter replay: a human fixed the cause, give the job fresh budgets.
// The run resumes from its step ledger instead of restarting.
app.post('/jobs/:id/replay', async (req, res) => {
  const result = await replayDeadJob(req.params.id);
  if (!result.ok) {
    if (result.reason === 'not_found') {
      res.status(404).json({ error: 'job not found' });
      return;
    }
    res.status(400).json({ error: 'only dead jobs can be replayed' });
    return;
  }
  const { rows } = await pool.query(
    `SELECT ${JOB_COLUMNS} FROM jobs WHERE id = $1`,
    [req.params.id],
  );
  res.json(rows[0]);
});

const port = Number(process.env.PORT ?? process.env.API_PORT ?? 3000);
app.listen(port, () => {
  console.log(`[api] listening on :${port}`);
});
