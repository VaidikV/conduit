import { createHmac } from 'node:crypto';
import pool from './db.js';
import { payloadRunId } from './queue.js';

/**
 * Dead-letter alerting hook (phase 4, item 3).
 *
 * The reaper already rings a bell when it retires a job to dead: it sends
 * pg_notify on the 'dead_letters' channel with the job id. A bell alone
 * helps nobody, so this module wires it to a configured outbound POST: when
 * CONDUIT_DEAD_LETTER_WEBHOOK_URL is set, every worker LISTENs on
 * 'dead_letters' and POSTs a JSON alert for each dead job to that URL.
 * Without the URL, nothing changes: dead jobs just sit in the dead-letter
 * queue until a human replays them.
 *
 * Delivery uses the same bell-plus-poll pattern as the job queue itself
 * (phase 2, decision 7), because bells are fire-and-forget:
 * - Fast path: a worker that hears the bell claims the alert and POSTs.
 * - Safety net: every worker sweeps for dead jobs with alerted_at IS NULL
 *   once a minute, so a dropped LISTEN connection or a failed delivery
 *   still gets announced, a minute late instead of never.
 *
 * Exactly-once claim: the claim is one conditional UPDATE
 * (status='dead' AND alerted_at IS NULL). Row locking serializes racers,
 * so with any number of workers listening, exactly one POSTs per death.
 * The claim is set before the POST; if the POST fails after its retries,
 * the claim is cleared so the next sweep retries. If a worker dies
 * mid-POST, the claim stays set and that alert is lost: the dead job is
 * still visible in GET /jobs?status=dead, and the log line is the record.
 * That is the honest boundary, same class of tradeoff as the rest of the
 * system (at-least-once execution, best-effort alerting).
 *
 * Optional signing: when CONDUIT_DEAD_LETTER_WEBHOOK_SECRET is set, the
 * POST carries X-Conduit-Signature-256, HMAC-SHA256 of the exact JSON body,
 * the same GitHub-style scheme as the webhook trigger auth (ADR-010). The
 * receiver can prove the alert came from Conduit without the secret ever
 * crossing the wire.
 */
const ALERT_URL = process.env.CONDUIT_DEAD_LETTER_WEBHOOK_URL?.trim() ?? '';
const ALERT_SECRET = process.env.CONDUIT_DEAD_LETTER_WEBHOOK_SECRET?.trim() ?? '';

const POST_TIMEOUT_MS = 5_000;
const POST_ATTEMPTS = 3;
const SWEEP_INTERVAL_MS = 60_000;
const SWEEP_LIMIT = 10;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface DeadLetterAlert {
  event: 'job.dead';
  jobId: string;
  queue: string;
  runId: string | null;
  workflowId: string | null;
  workflowName: string | null;
  attempts: number;
  maxAttempts: number;
  replayCount: number;
  deadAt: string;
}

function sign(body: string): string | null {
  if (!ALERT_SECRET) return null;
  return `sha256=${createHmac('sha256', ALERT_SECRET).update(body).digest('hex')}`;
}

async function postAlert(alert: DeadLetterAlert): Promise<void> {
  const body = JSON.stringify(alert);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const signature = sign(body);
  if (signature) headers['x-conduit-signature-256'] = signature;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= POST_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(ALERT_URL, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(POST_TIMEOUT_MS),
      });
      if (res.ok) return;
      lastErr = new Error(`alert endpoint returned ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt < POST_ATTEMPTS) await sleep(attempt * 1000);
  }
  throw lastErr instanceof Error ? lastErr : new Error('alert delivery failed');
}

async function buildAlert(job: {
  id: string;
  queue: string;
  payload: Record<string, unknown> | null;
  attempts: number;
  max_attempts: number;
  replay_count: number;
  updated_at: Date | string;
}): Promise<DeadLetterAlert> {
  // A malformed runId is no run: alerting must not throw a cast error and
  // retry this job forever at the head of the sweep.
  const runId = payloadRunId(job.payload);
  let workflowId: string | null = null;
  let workflowName: string | null = null;
  if (runId) {
    const { rows } = await pool.query(
      `SELECT r.workflow_id, w.name
       FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id
       WHERE r.id = $1`,
      [runId],
    );
    if (rows.length > 0) {
      workflowId = rows[0].workflow_id as string;
      workflowName = rows[0].name as string;
    }
  }
  return {
    event: 'job.dead',
    jobId: job.id,
    queue: job.queue,
    runId,
    workflowId,
    workflowName,
    attempts: job.attempts,
    maxAttempts: job.max_attempts,
    replayCount: job.replay_count,
    deadAt: new Date(job.updated_at).toISOString(),
  };
}

/**
 * Claim one dead job for alerting and deliver its alert. Returns true when
 * an alert was sent. Returns false when another worker already claimed it
 * (0 rows updated) or the delivery failed after retries (claim cleared, so
 * the sweep retries it).
 */
export async function alertDeadJob(jobId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `UPDATE jobs SET alerted_at = now()
     WHERE id = $1 AND status = 'dead' AND alerted_at IS NULL
     RETURNING id, queue, payload, attempts, max_attempts, replay_count, updated_at`,
    [jobId],
  );
  if (rows.length === 0) return false;
  const job = rows[0] as {
    id: string;
    queue: string;
    payload: Record<string, unknown> | null;
    attempts: number;
    max_attempts: number;
    replay_count: number;
    updated_at: Date | string;
  };
  try {
    const alert = await buildAlert(job);
    await postAlert(alert);
    console.log(`[alerts] dead-letter alert sent for job ${job.id}`);
    return true;
  } catch (err) {
    console.error(
      `[alerts] dead-letter alert failed for job ${job.id}, will retry on next sweep`,
      err,
    );
    await pool.query(`UPDATE jobs SET alerted_at = NULL WHERE id = $1`, [jobId]);
    return false;
  }
}

let sweeping = false;

/** Announce every dead job that has never been announced, oldest first. */
export async function sweepUnalertedDeadJobs(): Promise<void> {
  if (!ALERT_URL || sweeping) return;
  sweeping = true;
  try {
    const { rows } = await pool.query(
      `SELECT id FROM jobs
       WHERE status = 'dead' AND alerted_at IS NULL
       ORDER BY updated_at ASC LIMIT $1`,
      [SWEEP_LIMIT],
    );
    for (const row of rows) {
      await alertDeadJob(row.id as string);
    }
  } catch (err) {
    console.error('[alerts] dead-letter sweep failed', err);
  } finally {
    sweeping = false;
  }
}

/**
 * Start listening for dead-letter bells in this worker. No-op when no
 * alert URL is configured: the reaper's notify then has no listener, which
 * is the same as before this change.
 */
export async function startDeadLetterAlerts(workerId: string): Promise<void> {
  if (!ALERT_URL) {
    console.log(
      `[${workerId}] dead-letter alerts disabled (CONDUIT_DEAD_LETTER_WEBHOOK_URL not set)`,
    );
    return;
  }
  const client = await pool.connect();
  client.on('notification', (msg) => {
    if (msg.channel === 'dead_letters' && typeof msg.payload === 'string') {
      // Log, never crash the worker on an unhandled rejection; the sweep
      // retries any alert this bell missed.
      alertDeadJob(msg.payload).catch((err) =>
        console.error('[alerts] dead-letter alert failed', err),
      );
    }
  });
  client.on('error', (err) => {
    console.error('[alerts] listen connection error', err);
  });
  await client.query('LISTEN dead_letters');
  // Intentionally not released: this connection stays subscribed.
  setInterval(() => {
    void sweepUnalertedDeadJobs();
  }, SWEEP_INTERVAL_MS);
  console.log(`[${workerId}] dead-letter alerts on, POST ${ALERT_URL}`);
}
