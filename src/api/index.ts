import 'dotenv/config';
import { randomBytes, timingSafeEqual } from 'node:crypto';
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

/** Compare two secrets without leaking length or content through timing. */
function secretsEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

const app = express();
app.use(express.json());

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

// Webhook trigger: the outside world starts a run. Authenticates with the
// workflow's shared secret (X-Webhook-Secret header, or a Bearer token),
// and deduplicates retried deliveries by event id (X-Event-Id header, or
// Idempotency-Key). A repeat returns the original run instead of starting
// a second one. The request body becomes the run's input.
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
  if (
    headerSecret === undefined ||
    storedSecret === null ||
    !secretsEqual(headerSecret, storedSecret)
  ) {
    res.status(401).json({ error: 'invalid webhook secret' });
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
