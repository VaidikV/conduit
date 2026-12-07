import pool from './db.js';
import type { PoolClient } from 'pg';
import {
  DEFAULT_MAX_ATTEMPTS,
  MAX_ALLOWED_ATTEMPTS,
  StepHttpError,
  isRetryable,
  retryDelayMs,
  sleep,
} from './retry.js';

// ---------------------------------------------------------------------------
// Workflow definitions (v1) and the executor that runs them (ADR-002).
//
// A definition is a versioned JSON recipe: a trigger plus a linear list of
// steps. v1 knows exactly one node type, http_request. Branching, loops, and
// more node types come later; the version field is how future code tells
// old recipes from new ones.
// ---------------------------------------------------------------------------

export interface HttpRequestConfig {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  retry?: { maxAttempts?: number };
}

export interface StepCondition {
  /** Id of an earlier step whose output this condition reads. */
  step: string;
  /** Dot-separated path into that step's output, e.g. "bodyJson.ok". */
  path: string;
  op: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'exists';
  /** Required for every op except `exists`. Compared with strict equality. */
  value?: unknown;
}

export interface StepDefinition {
  id: string;
  type: string;
  config?: Record<string, unknown>;
  /** Optional branch condition. When present and false, the step is skipped. */
  if?: StepCondition;
}

export interface WorkflowDefinition {
  version: number;
  trigger?: { type?: string; cron?: string };
  steps?: StepDefinition[];
}

const KNOWN_NODE_TYPES = new Set(['http_request']);
const KNOWN_TRIGGER_TYPES = new Set(['cron', 'manual', 'webhook']);
const CONDITION_OPS = new Set(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'exists']);
const MAX_BODY_CHARS = 32_768;
const DEFAULT_TIMEOUT_MS = 15_000;

/** Throw a human-readable error if the definition is not a valid v1 recipe. */
export function validateDefinition(def: unknown): asserts def is WorkflowDefinition {
  if (!def || typeof def !== 'object') {
    throw new Error('definition must be an object');
  }
  const d = def as Record<string, unknown>;
  if (d.version !== 1) {
    throw new Error(
      `unsupported definition version: ${JSON.stringify(d.version)} (expected 1)`,
    );
  }
  const trigger = d.trigger as Record<string, unknown> | undefined;
  if (trigger?.type !== undefined && !KNOWN_TRIGGER_TYPES.has(String(trigger.type))) {
    throw new Error(`unknown trigger type: ${String(trigger.type)}`);
  }
  if (!Array.isArray(d.steps)) {
    throw new Error('definition.steps must be an array');
  }
  for (let i = 0; i < d.steps.length; i++) {
    const s = d.steps[i];
    if (!s || typeof s !== 'object') {
      throw new Error('each step must be an object');
    }
    const step = s as Record<string, unknown>;
    if (typeof step.id !== 'string' || step.id.length === 0) {
      throw new Error('each step needs a string id');
    }
    if (!KNOWN_NODE_TYPES.has(String(step.type))) {
      throw new Error(`step "${step.id}": unknown node type "${String(step.type)}"`);
    }
    if (
      step.config !== undefined &&
      (typeof step.config !== 'object' || step.config === null)
    ) {
      throw new Error(`step "${step.id}": config must be an object`);
    }
    // Optional branch condition (phase 3, decision 1): { "step", "path", "op", "value" }.
    // The referenced step must exist and come earlier: a condition can only
    // read output that already exists when the step is reached.
    const cond = step.if as Record<string, unknown> | undefined;
    if (cond !== undefined) {
      if (typeof cond !== 'object' || cond === null || Array.isArray(cond)) {
        throw new Error(`step "${step.id}": if must be an object`);
      }
      if (typeof cond.step !== 'string' || cond.step.length === 0) {
        throw new Error(`step "${step.id}": if.step must be a step id`);
      }
      if (typeof cond.path !== 'string' || cond.path.length === 0) {
        throw new Error(`step "${step.id}": if.path must be a non-empty string`);
      }
      if (!CONDITION_OPS.has(String(cond.op))) {
        throw new Error(
          `step "${step.id}": if.op must be one of: ${[...CONDITION_OPS].join(', ')}`,
        );
      }
      if (cond.op !== 'exists' && cond.value === undefined) {
        throw new Error(`step "${step.id}": if.value is required for op "${String(cond.op)}"`);
      }
      const refIdx = (d.steps as Record<string, unknown>[]).findIndex(
        (other) => (other as Record<string, unknown>).id === cond.step,
      );
      if (refIdx === -1) {
        throw new Error(`step "${step.id}": if.step "${String(cond.step)}" does not exist`);
      }
      if (refIdx >= i) {
        throw new Error(
          `step "${step.id}": if.step "${String(cond.step)}" must come before this step`,
        );
      }
    }
    // Optional retry policy: { "maxAttempts": 3 }. Bounds keep one step from
    // wedging a worker: at least 1 (no retries), at most 10.
    const retry = (step.config as Record<string, unknown> | undefined)?.retry;
    if (retry !== undefined) {
      if (typeof retry !== 'object' || retry === null || Array.isArray(retry)) {
        throw new Error(`step "${step.id}": config.retry must be an object`);
      }
      const ma = (retry as Record<string, unknown>).maxAttempts;
      if (
        ma !== undefined &&
        (!Number.isInteger(ma) ||
          (ma as number) < 1 ||
          (ma as number) > MAX_ALLOWED_ATTEMPTS)
      ) {
        throw new Error(
          `step "${step.id}": config.retry.maxAttempts must be an integer between 1 and ${MAX_ALLOWED_ATTEMPTS}`,
        );
      }
    }
  }
}

/** Total tries allowed for a step: the author's override, or the default. */
function maxAttemptsFor(step: StepDefinition): number {
  const retry = (step.config as Record<string, unknown> | undefined)?.retry as
    | { maxAttempts?: number }
    | undefined;
  return retry?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
}

/**
 * Create the run row and enqueue its job in ONE transaction, then ring the
 * bell. Either both exist or neither does: no orphan runs, no orphan jobs.
 *
 * Pass a client to join the caller's transaction instead (phase 2,
 * decision 6: the scheduler claims the cron tick and schedules the run
 * atomically). The caller then owns COMMIT/ROLLBACK and must ring the bell
 * itself after its own commit.
 */
export async function scheduleRun(
  opts: {
    workflowId: string;
    workflowName: string;
    trigger: string;
    queue?: string;
    input?: unknown;
  },
  client?: PoolClient,
): Promise<{ runId: string; jobId: string }> {
  const queue = opts.queue ?? 'default';
  const c = client ?? (await pool.connect());
  const managed = client === undefined;
  try {
    if (managed) await c.query('BEGIN');
    const run = await c.query(
      `INSERT INTO workflow_runs (workflow_id, trigger) VALUES ($1, $2) RETURNING id`,
      [opts.workflowId, opts.trigger],
    );
    const runId = run.rows[0].id as string;
    const job = await c.query(
      `INSERT INTO jobs (queue, kind, payload)
       VALUES ($1, 'workflow_run', $2) RETURNING id`,
      [
        queue,
        {
          runId,
          workflowId: opts.workflowId,
          workflowName: opts.workflowName,
          trigger: opts.trigger,
          input: opts.input ?? {},
        },
      ],
    );
    const jobId = job.rows[0].id as string;
    if (managed) await c.query('COMMIT');
    // Notify only after the commit: no bell for a run that was rolled back.
    if (managed) await pool.query(`SELECT pg_notify('jobs', $1)`, [queue]);
    return { runId, jobId };
  } catch (err) {
    if (managed) await c.query('ROLLBACK');
    throw err;
  } finally {
    if (managed) c.release();
  }
}

/**
 * Branch conditions (phase 3, decision 1).
 *
 * A condition reads one earlier step's output from the ledger. The rules
 * are deliberately boring:
 * - A missing step output or a missing path means the condition is false
 *   for every op. Never an error: a typo in a path skips the step, it does
 *   not crash the run.
 * - `exists` is true exactly when the path resolves (even to null).
 * - `eq`/`ne` use strict equality on JSON scalars; objects compare by
 *   identity, so they are never equal.
 * - Comparisons are numeric only; a non-number on either side is false.
 */
export function resolvePath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const seg of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

export function evaluateCondition(
  cond: StepCondition,
  outputs: Map<string, unknown>,
): boolean {
  const output = outputs.get(cond.step);
  if (output === undefined) return false;
  const actual = resolvePath(output, cond.path);
  if (actual === undefined) return false;
  switch (cond.op) {
    case 'exists':
      return true;
    case 'eq':
      return actual === cond.value;
    case 'ne':
      return actual !== cond.value;
    case 'gt':
      return (
        typeof actual === 'number' && typeof cond.value === 'number' && actual > cond.value
      );
    case 'gte':
      return (
        typeof actual === 'number' && typeof cond.value === 'number' && actual >= cond.value
      );
    case 'lt':
      return (
        typeof actual === 'number' && typeof cond.value === 'number' && actual < cond.value
      );
    case 'lte':
      return (
        typeof actual === 'number' && typeof cond.value === 'number' && actual <= cond.value
      );
    default:
      return false;
  }
}

/**
 * Run every step of a run in order, recording each step execution.
 * First failing step stops the run.
 *
 * Resumable (phase 2): steps already recorded as succeeded are skipped, so
 * calling executeRun again after a crash continues where the run stopped
 * instead of starting over. Each (run, step) owns exactly one ledger row
 * (see 003_step_identity.sql); a stale row left behind by a crashed worker
 * is reset and the step re-executed. A second call for a finished run is
 * still a no-op: finished runs are never executed twice.
 */
export async function executeRun(runId: string): Promise<void> {
  const { rows } = await pool.query(
    `SELECT r.id, r.status, w.definition
     FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id
     WHERE r.id = $1`,
    [runId],
  );
  if (rows.length === 0) {
    throw new Error(`run not found: ${runId}`);
  }
  if (rows[0].status !== 'running') {
    return; // Already finished. Never execute a run twice.
  }
  const def = rows[0].definition as unknown;
  validateDefinition(def);

  // Prior step outputs, read from the ledger (not memory): on resume, the
  // steps that already succeeded did so in an earlier life, and conditions
  // on later steps still need their outputs. Succeeded steps only; a failed
  // or skipped step has no output to branch on.
  const outputs = new Map<string, unknown>();
  const { rows: orows } = await pool.query(
    `SELECT step_id, output FROM step_executions
     WHERE run_id = $1 AND status = 'succeeded'`,
    [runId],
  );
  for (const o of orows) {
    outputs.set(o.step_id as string, o.output as unknown);
  }

  for (let i = 0; i < (def.steps ?? []).length; i++) {
    const step = (def.steps as StepDefinition[])[i];
    // Branching: a false condition records the step as skipped and moves on.
    // The skip is a ledger row, not an absence, so resume, replay, and the
    // API all see the decision. A skipped receipt is final for its step id,
    // like a succeeded one: changing the condition text does not invalidate
    // it (change the step id to force a re-evaluation).
    if (step.if !== undefined && !evaluateCondition(step.if, outputs)) {
      await pool.query(
        `INSERT INTO step_executions (run_id, step_id, step_index, input, status, started_at, finished_at)
         VALUES ($1, $2, $3, $4, 'skipped', now(), now())
         ON CONFLICT (run_id, step_index) DO UPDATE
           SET step_id = EXCLUDED.step_id,
               status = 'skipped',
               input = EXCLUDED.input,
               output = NULL,
               error = NULL,
               started_at = now(),
               finished_at = now()
           WHERE step_executions.status NOT IN ('succeeded', 'skipped')
              OR step_executions.step_id <> EXCLUDED.step_id`,
        [runId, step.id, i, JSON.stringify(step.config ?? {})],
      );
      continue;
    }
    const maxAttempts = maxAttemptsFor(step);
    // Retry loop. Each iteration claims the ledger row: insert it fresh, or
    // reset a stale one left by an earlier attempt. If the row is already
    // succeeded for the same step id, the WHERE clause matches nothing and
    // we get zero rows back: the step is done, skip it without re-firing.
    // A succeeded row with a *different* step id means the definition
    // changed mid-run, so the old receipt is for a different step and we
    // re-run.
    //
    // The attempt number comes from the ledger row (RETURNING attempt), not
    // from a local counter, so a worker that crashes mid-backoff and resumes
    // still honors the same attempt budget: the ledger is the source of
    // truth, not memory.
    for (;;) {
      const { rows: srows } = await pool.query(
        `INSERT INTO step_executions (run_id, step_id, step_index, input)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (run_id, step_index) DO UPDATE
           SET step_id = EXCLUDED.step_id,
               status = 'running',
               attempt = step_executions.attempt + 1,
               input = EXCLUDED.input,
               output = NULL,
               error = NULL,
               started_at = now(),
               finished_at = NULL
           WHERE step_executions.status NOT IN ('succeeded', 'skipped')
              OR step_executions.step_id <> EXCLUDED.step_id
         RETURNING id, attempt`,
        [runId, step.id, i, JSON.stringify(step.config ?? {})],
      );
      if (srows.length === 0) {
        break; // Already succeeded or skipped. Never re-fire a completed step.
      }
      const stepExecId = srows[0].id as string;
      const attempt = srows[0].attempt as number;
      try {
        const output = await runStep(runId, i, step);
        await pool.query(
          `UPDATE step_executions
           SET status = 'succeeded', output = $2, finished_at = now()
           WHERE id = $1`,
          [stepExecId, JSON.stringify(output)],
        );
        outputs.set(step.id, output);
        break;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const giveUp = attempt >= maxAttempts || !isRetryable(err);
        // Record the failed attempt before deciding. If the worker crashes
        // during the backoff sleep below, resume finds a 'failed' row and
        // re-claims it: the retry is not lost, and the attempt was counted.
        await pool.query(
          `UPDATE step_executions
           SET status = 'failed', error = $2, finished_at = now()
           WHERE id = $1`,
          [
            stepExecId,
            giveUp
              ? message
              : `${message} (attempt ${attempt}/${maxAttempts}, retrying)`,
          ],
        );
        if (giveUp) {
          await pool.query(
            `UPDATE workflow_runs SET status = 'failed', finished_at = now() WHERE id = $1`,
            [runId],
          );
          throw new Error(
            `step "${step.id}" failed after ${attempt} attempt(s): ${message}`,
          );
        }
        await sleep(retryDelayMs(err, attempt));
      }
    }
  }

  await pool.query(
    `UPDATE workflow_runs SET status = 'succeeded', finished_at = now() WHERE id = $1`,
    [runId],
  );
}

async function runStep(runId: string, stepIndex: number, step: StepDefinition): Promise<unknown> {
  switch (step.type) {
    case 'http_request':
      return runHttpRequest(
        runId,
        stepIndex,
        step.id,
        (step.config ?? {}) as unknown as HttpRequestConfig,
      );
    default:
      // Unreachable: validateDefinition rejects unknown types first.
      // Kept as a backstop so a bad row can never silently do nothing.
      throw new Error(`step "${step.id}": unknown node type "${step.type}"`);
  }
}

async function runHttpRequest(
  runId: string,
  stepIndex: number,
  stepId: string,
  config: HttpRequestConfig,
): Promise<unknown> {
  const url = config.url;
  if (!url || typeof url !== 'string') {
    throw new Error(`http_request "${stepId}": config.url is required`);
  }
  const method = (config.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = { ...(config.headers ?? {}) };
  // Deterministic idempotency key: a retried attempt of the same step sends
  // the same key, so a receiver that honors it dedupes instead of applying
  // the request twice. This covers the crash window where the response came
  // back but the success row was never written. An author-supplied key wins.
  const hasIdempotencyKey = Object.keys(headers).some(
    (k) => k.toLowerCase() === 'idempotency-key',
  );
  if (!hasIdempotencyKey) {
    headers['idempotency-key'] = `${runId}:${stepIndex}`;
  }
  let body: string | undefined;
  if (config.body !== undefined && method !== 'GET' && method !== 'HEAD') {
    body = typeof config.body === 'string' ? config.body : JSON.stringify(config.body);
    const hasContentType = Object.keys(headers).some(
      (k) => k.toLowerCase() === 'content-type',
    );
    if (!hasContentType) {
      headers['content-type'] = 'application/json';
    }
  }

  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (err) {
    // No response at all: network error, DNS failure, or timeout.
    // Always retryable; StepHttpError with no status says so.
    throw new StepHttpError(
      `http_request "${stepId}": request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const text = await res.text();
  const truncated = text.length > MAX_BODY_CHARS;
  const respHeaders: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    respHeaders[key] = value;
  });

  if (res.status < 200 || res.status >= 300) {
    throw new StepHttpError(`http_request "${stepId}": unexpected status ${res.status}`, {
      status: res.status,
      headers: respHeaders,
    });
  }

  // A parsed view of the body when it is JSON, so branch conditions can
  // read fields (bodyJson.ok) instead of string-matching raw text. Absent
  // when the body is not JSON. Parsed from the full response text, not the
  // truncated stored copy.
  let bodyJson: unknown;
  try {
    bodyJson = JSON.parse(text);
  } catch {
    bodyJson = undefined;
  }

  return {
    status: res.status,
    headers: respHeaders,
    body: truncated ? text.slice(0, MAX_BODY_CHARS) : text,
    ...(bodyJson !== undefined ? { bodyJson } : {}),
    truncated,
    durationMs: Date.now() - started,
  };
}
