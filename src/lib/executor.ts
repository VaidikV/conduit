import pool, { retryOnDeadlock } from './db.js';
import type { PoolClient } from 'pg';
import { isValidTimezone, nextCronDate } from './cron.js';
import {
  DEFAULT_MAX_ATTEMPTS,
  MAX_ALLOWED_ATTEMPTS,
  StepHttpError,
  StepTimeoutError,
  isRetryable,
  retryDelayMs,
} from './retry.js';
import { interpolateConfig, stepOutputRefs } from './interpolate.js';
import {
  loadSecretsForRun,
  loadSecretsForWorkflow,
  scrubSecrets,
  scrubValue,
} from './secrets.js';
import { emitEvent } from './events.js';

// ---------------------------------------------------------------------------
// Workflow definitions (v1) and the executor that runs them (ADR-002).
//
// A definition is a versioned JSON recipe: a trigger plus a linear list of
// steps. v1 knows two node types: http_request and wait (phase 3, decision
// 3). The version field is how future code tells old recipes from new ones.
export interface WaitConfig {
  /** Seconds to pause. Positive, at most MAX_WAIT_SECONDS (one day). */
  seconds: number;
}

export const MAX_WAIT_SECONDS = 86_400;

/** Per-step time budget in seconds: 1s minimum, 1h maximum. */
export const MAX_STEP_TIMEOUT_SECONDS = 3_600;
/** Overall run deadline in seconds: 1s minimum, 1 day maximum. */
export const MAX_RUN_DEADLINE_SECONDS = 86_400;

/** A parallel step fans out into branches, each a list of steps. */
export interface ParallelConfig {
  branches: { steps: StepDefinition[] }[];
}

/** How long the parent job sleeps between join checks (seconds). */
export const JOIN_POLL_SECONDS = 5;

/** Caps keep a fan-out bounded: at most 20 branches, 50 steps each. */
export const MAX_BRANCHES = 20;
export const MAX_BRANCH_STEPS = 50;

/**
 * Branch steps share the step_executions ledger with main steps, under
 * derived indices far above any main step index, so the UNIQUE
 * (run_id, step_index) constraint still gives each branch step exactly one
 * row. Layout: base + parallel step index * 10000 + branch * 100 + sub-step.
 * Supports 100 parallel steps per run, 100 branches each, 100 steps each;
 * validation caps it well below that.
 */
export const BRANCH_INDEX_BASE = 1_000_000;
export const BRANCH_STEP_SPAN = 10_000;
export const BRANCH_SPAN = 100;

export function branchLedgerIndex(
  parallelStepIndex: number,
  branchIndex: number,
  subStepIndex: number,
): number {
  return (
    BRANCH_INDEX_BASE +
    parallelStepIndex * BRANCH_STEP_SPAN +
    branchIndex * BRANCH_SPAN +
    subStepIndex
  );
}

/** What executeRun reports back: finished, paused on a wait, or cancelled. */
export type RunOutcome =
  | { kind: 'completed' }
  | { kind: 'waiting'; resumeAt: Date }
  | { kind: 'cancelled' };

/**
 * The run was cancelled by an operator (phase 4, item 8). Distinct from a
 * failure: it is never retried, never recorded as failed, and the worker
 * finishes the job as cancelled instead of failed.
 */
export class RunCancelledError extends Error {
  readonly cancelled = true as const;

  constructor(runId: string) {
    super(`run ${runId} was cancelled`);
    this.name = 'RunCancelledError';
  }
}

/** How often a running execution checks whether its run was cancelled. */
export const CANCEL_POLL_MS = 500;

interface Cancellation {
  signal: AbortSignal;
  cancelled: () => boolean;
  stop: () => void;
}

/**
 * Cooperative cancellation (phase 4, item 8).
 *
 * Cancelling is a status flip in one transaction (see cancelRun): the run
 * row becomes 'cancelled' and its queued, claimed, and running jobs become
 * 'cancelled' with it, so nothing new is ever claimed for the run. Work
 * already in flight inside a worker cannot be killed from the database,
 * so the executor cooperates: this watcher polls the run row every
 * CANCEL_POLL_MS and aborts an AbortSignal when it sees 'cancelled'. The
 * signal is threaded into the in-flight fetch and the retry backoff
 * sleep, so a slow step stops within about half a second instead of
 * running to its timeout, and checks before each step and each attempt
 * stop anything the abort could not reach. Polling one primary-key row
 * per executing run is the simple version; a LISTEN/NOTIFY channel would
 * remove the poll at the cost of a dedicated connection per execution.
 * A failed poll is logged and retried on the next tick: a DB blip must
 * not fail (or falsely cancel) a healthy run.
 */
function startCancellationWatcher(runId: string): Cancellation {
  const controller = new AbortController();
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped || controller.signal.aborted) return;
    pool
      .query(`SELECT status FROM workflow_runs WHERE id = $1`, [runId])
      .then(({ rows }) => {
        if (rows[0]?.status === 'cancelled') controller.abort();
      })
      .catch((err) => console.error(`[cancel] poll failed for run ${runId}`, err));
  }, CANCEL_POLL_MS);
  timer.unref?.();
  return {
    signal: controller.signal,
    cancelled: () => controller.signal.aborted,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/** Sleep that rejects with RunCancelledError the moment the run is cancelled. */
function sleepUnlessCancelled(
  ms: number,
  runId: string,
  cancellation: Cancellation,
): Promise<void> {
  if (cancellation.cancelled()) return Promise.reject(new RunCancelledError(runId));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RunCancelledError(runId));
    };
    const timer = setTimeout(() => {
      cancellation.signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    cancellation.signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function isRunCancelled(runId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT status FROM workflow_runs WHERE id = $1`,
    [runId],
  );
  return rows[0]?.status === 'cancelled';
}

/** Throw RunCancelledError when the run row already says cancelled. */
async function throwIfRunCancelled(runId: string): Promise<void> {
  const { rows } = await pool.query(
    `SELECT status FROM workflow_runs WHERE id = $1`,
    [runId],
  );
  if (rows[0]?.status === 'cancelled') throw new RunCancelledError(runId);
}

export type CancelResult =
  | { ok: true; alreadyCancelled: boolean; cancelledJobIds: string[] }
  | { ok: false; reason: 'not_found' | 'already_finished'; status?: string };

/**
 * Cancel a run (phase 4, item 8): stop a queued or running run and every
 * job that belongs to it, in one transaction.
 *
 * The run row is locked FOR UPDATE first, so a cancel racing the run's own
 * finish serializes: whoever flips the status first wins, and the loser
 * sees a terminal run. A run that already succeeded or failed cannot be
 * cancelled (400 at the API); cancelling an already-cancelled run is a
 * no-op success, so a double click or a retried request is harmless.
 *
 * Jobs are matched by the payload runId as lowercased text, the same
 * poison-payload-safe match as batch replay: no cast can throw, an
 * uppercase runId still matches. Queued jobs (never claimed, parked on a
 * wait, blocked by a concurrency cap, or a parallel parent polling its
 * join) and claimed/running jobs (a worker holds them right now) all
 * become 'cancelled' with their leases cleared, so the claim query, the
 * reaper, and the heartbeat all leave them alone from here on. The worker
 * holding a running job notices through its cancellation watcher and
 * aborts the in-flight step; its finishJob is conditional on the job
 * still being claimed/running, so it cannot overwrite the cancellation.
 * Steps already succeeded keep their receipts, the step in flight is
 * recorded 'cancelled', and a waiting parallel join is cancelled so no
 * branch outcome can revive it. Dead jobs are left dead: replaying one
 * whose run is cancelled is refused in queue.ts instead.
 */
export async function cancelRun(runId: string): Promise<CancelResult> {
  // The reaper locks job rows before run rows; this locks the run first.
  // A cancel landing mid-sweep can deadlock, and the operator must not
  // see a 500 for it: retry the transaction (see retryOnDeadlock).
  return retryOnDeadlock(() => cancelRunOnce(runId));
}

async function cancelRunOnce(runId: string): Promise<CancelResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT status, workflow_id, started_at FROM workflow_runs
       WHERE id = $1 FOR UPDATE`,
      [runId],
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'not_found' };
    }
    const status = rows[0].status as string;
    if (status === 'cancelled') {
      const { rows: jrows } = await client.query(
        `SELECT id FROM jobs
         WHERE lower(payload->>'runId') = $1 AND status = 'cancelled'
         ORDER BY created_at, id`,
        [runId.toLowerCase()],
      );
      await client.query('COMMIT');
      return {
        ok: true,
        alreadyCancelled: true,
        cancelledJobIds: jrows.map((j) => j.id as string),
      };
    }
    if (status !== 'running') {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'already_finished', status };
    }
    await client.query(
      `UPDATE workflow_runs SET status = 'cancelled', finished_at = now()
       WHERE id = $1 AND status = 'running'`,
      [runId],
    );
    const { rows: jrows } = await client.query(
      `UPDATE jobs
       SET status = 'cancelled', lease_expires_at = NULL, updated_at = now()
       WHERE lower(payload->>'runId') = $1
         AND status IN ('queued', 'claimed', 'running')
       RETURNING id, queue`,
      [runId.toLowerCase()],
    );
    await client.query(
      `UPDATE step_executions
       SET status = 'cancelled', error = 'run cancelled', finished_at = now()
       WHERE run_id = $1 AND status = 'running'`,
      [runId],
    );
    await client.query(
      `UPDATE parallel_joins
       SET status = 'cancelled', finished_at = now()
       WHERE run_id = $1 AND status = 'waiting'`,
      [runId],
    );
    // A cancelled run may have freed a concurrency slot: ring the bell so
    // a queued run of the same workflow is claimed at once. Inside the
    // transaction, delivered on commit.
    const queues = [...new Set([...jrows.map((j) => j.queue as string), 'default'])];
    for (const qn of queues) {
      await client.query(`SELECT pg_notify('jobs', $1)`, [qn]);
    }
    await client.query('COMMIT');
    await emitEvent({
      runId,
      workflowId: rows[0].workflow_id as string,
      type: 'run_cancelled',
      durationMs: Date.now() - new Date(rows[0].started_at as string).getTime(),
    });
    return {
      ok: true,
      alreadyCancelled: false,
      cancelledJobIds: jrows.map((j) => j.id as string),
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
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
  /**
   * Id of an earlier step whose output this condition reads, or "input"
   * to read the run input. The step id "input" is reserved at creation,
   * so the two never collide in a new definition.
   */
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
  trigger?: { type?: string; cron?: string; timezone?: string };
  steps?: StepDefinition[];
  /** Overall run deadline in seconds from when execution first starts. */
  deadlineSeconds?: number;
  /** Max runs of this workflow executing at once (phase 3, decision 8). */
  maxConcurrentRuns?: number;
}

const KNOWN_NODE_TYPES = new Set(['http_request', 'wait', 'parallel']);
const KNOWN_TRIGGER_TYPES = new Set(['cron', 'manual', 'webhook']);
const CONDITION_OPS = new Set(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'exists']);
const MAX_BODY_CHARS = 32_768;
const DEFAULT_TIMEOUT_MS = 15_000;

/** Throw a human-readable error if the definition is not a valid v1 recipe. */
export const MAX_JSON_DEPTH = 100;

/**
 * True when a JSON value nests deeper than `max`. Iterative, so checking
 * a hostile 5000-deep input cannot overflow the stack it protects.
 * Applied to definitions, run inputs, and step outputs: all three are
 * walked recursively somewhere (interpolation, scrubbing, stringifying).
 */
export function jsonDepthExceeds(value: unknown, max: number): boolean {
  const stack: Array<[unknown, number]> = [[value, 0]];
  while (stack.length > 0) {
    const [v, depth] = stack.pop() as [unknown, number];
    if (depth > max) return true;
    if (Array.isArray(v)) {
      for (const x of v) stack.push([x, depth + 1]);
    } else if (v !== null && typeof v === 'object') {
      for (const x of Object.values(v)) stack.push([x, depth + 1]);
    }
  }
  return false;
}

/**
 * Why a caller-supplied run input cannot be stored, or null when it
 * can. One rule for manual, webhook, and edited re-run
 * inputs, because all three land in the same jsonb column: past the
 * depth bound stringifying overflows, a number past the double range
 * (1e999) parses to Infinity and would silently store as null, and
 * a lone surrogate or NUL makes Postgres reject the insert as a 500.
 * Each is a clear 400 instead, so an input never looks accepted
 * while storing something else. Iterative for the depth reason.
 */
export function runInputError(value: unknown): string | null {
  const stack: Array<[unknown, number]> = [[value, 0]];
  while (stack.length > 0) {
    const [v, depth] = stack.pop() as [unknown, number];
    if (depth > MAX_JSON_DEPTH) {
      return `input is nested too deeply (over ${MAX_JSON_DEPTH} levels)`;
    }
    if (typeof v === 'number' && !Number.isFinite(v)) {
      return 'input numbers must be finite';
    }
    if (typeof v === 'string') {
      for (let i = 0; i < v.length; i++) {
        const c = v.charCodeAt(i);
        if (c === 0) return 'input strings cannot contain NUL';
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = v.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) {
            return 'input strings cannot contain lone surrogates';
          }
          i++;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          return 'input strings cannot contain lone surrogates';
        }
      }
    }
    if (Array.isArray(v)) {
      for (const x of v) stack.push([x, depth + 1]);
    } else if (v !== null && typeof v === 'object') {
      // Keys are strings jsonb must hold too: a lone surrogate or NUL
      // in a key rejects the insert exactly like one in a value.
      for (const k of Object.keys(v)) stack.push([k, depth + 1]);
      for (const x of Object.values(v)) stack.push([x, depth + 1]);
    }
  }
  return null;
}

export function validateDefinition(
  def: unknown,
  opts: { allowReservedStepIds?: boolean } = {},
): asserts def is WorkflowDefinition {
  if (!def || typeof def !== 'object') {
    throw new Error('definition must be an object');
  }
  const d = def as Record<string, unknown>;
  if (d.version !== 1) {
    throw new Error(
      `unsupported definition version: ${JSON.stringify(d.version)} (expected 1)`,
    );
  }
  // A definition nested thousands of levels deep would overflow the stack
  // in interpolation at execution time. Reject it here, where the author
  // can see the error, with a depth no real workflow approaches.
  if (jsonDepthExceeds(def, MAX_JSON_DEPTH)) {
    throw new Error(`definition is nested too deeply (over ${MAX_JSON_DEPTH} levels)`);
  }
  // A missing trigger, or a trigger with no type, means manual: that is
  // how the scheduler, the executor, and the UI already read it, and the
  // workflow search filter counts those rows as manual. A trigger that
  // is present must be an object with a string type, though: a string,
  // array, or null trigger, or a type like ["cron"], used to be accepted
  // and then silently never scheduled, never webhook-triggered, and
  // invisible to every trigger filter.
  if (
    d.trigger !== undefined &&
    (d.trigger === null || typeof d.trigger !== 'object' || Array.isArray(d.trigger))
  ) {
    throw new Error('trigger must be an object');
  }
  const trigger = d.trigger as Record<string, unknown> | undefined;
  if (
    trigger?.type !== undefined &&
    (typeof trigger.type !== 'string' || !KNOWN_TRIGGER_TYPES.has(trigger.type))
  ) {
    throw new Error(`unknown trigger type: ${JSON.stringify(trigger.type)}`);
  }
  // A cron trigger needs a parseable expression. Before this check, a bad
  // cron was accepted at creation and then silently skipped by the
  // scheduler on every tick, so the workflow looked fine and never fired.
  if (trigger?.type === 'cron') {
    const cron = trigger.cron;
    if (typeof cron !== 'string' || cron.length === 0) {
      throw new Error('cron trigger requires a cron expression');
    }
    // Optional IANA timezone (phase 4): the expression reads on that
    // zone's wall clock instead of the server's. Validated here for the
    // same reason as the expression itself: a bad zone accepted now would
    // silently never fire, or fire at the wrong hour, later.
    const timezone = trigger.timezone;
    if (timezone !== undefined && !isValidTimezone(timezone)) {
      throw new Error(
        `invalid timezone: ${JSON.stringify(timezone)} (expected an IANA name like "America/Los_Angeles")`,
      );
    }
    try {
      // Compute one occurrence, not just parse: a zone the runtime accepts
      // but the cron engine cannot use must fail here, not in the scheduler.
      nextCronDate(cron, timezone as string | undefined);
    } catch {
      throw new Error(`invalid cron expression: ${JSON.stringify(cron)}`);
    }
  } else if (trigger?.timezone !== undefined) {
    // A timezone on a manual or webhook trigger would be silently ignored,
    // which reads as "scheduled in my zone" while doing nothing. Say so.
    throw new Error('timezone only applies to cron triggers');
  } else if (trigger?.cron !== undefined) {
    // Same silent-ignore class: a cron expression on a manual or webhook
    // trigger reads as scheduled and never fires.
    throw new Error('cron expression only applies to cron triggers');
  }
  // Overall run deadline (phase 3, decision 6): seconds from when execution
  // first starts, at most one day.
  if (d.deadlineSeconds !== undefined) {
    if (
      typeof d.deadlineSeconds !== 'number' ||
      !Number.isFinite(d.deadlineSeconds) ||
      d.deadlineSeconds <= 0 ||
      d.deadlineSeconds > MAX_RUN_DEADLINE_SECONDS
    ) {
      throw new Error(
        `deadlineSeconds must be a number between 0 and ${MAX_RUN_DEADLINE_SECONDS}`,
      );
    }
  }
  // Concurrency limit (phase 3, decision 8): max runs executing at once.
  // A whole number from 1 to 100; unset means no limit.
  if (d.maxConcurrentRuns !== undefined) {
    if (
      typeof d.maxConcurrentRuns !== 'number' ||
      !Number.isInteger(d.maxConcurrentRuns) ||
      d.maxConcurrentRuns < 1 ||
      d.maxConcurrentRuns > 100
    ) {
      throw new Error('maxConcurrentRuns must be a whole number between 1 and 100');
    }
  }
  if (!Array.isArray(d.steps)) {
    throw new Error('definition.steps must be an array');
  }
  // Step ids are unique across the whole workflow, main steps and branch
  // steps alike: conditions address steps by id, and the ledger keys branch
  // steps by their parent's id, so a collision would be ambiguous.
  const allIds = new Set<string>();
  const collectIds = (s: unknown): void => {
    const step = s as Record<string, unknown>;
    if (typeof step?.id === 'string') {
      // "input" is reserved: conditions read the run input by that name, so
      // a step with the same id would make every later condition ambiguous
      // (and a branch step named input would hijack main conditions).
      // Execution passes allowReservedStepIds so a definition stored before
      // the reservation keeps running; creation and PATCH reject it.
      if (step.id === 'input' && !opts.allowReservedStepIds) {
        throw new Error('step id "input" is reserved for the run input');
      }
      if (allIds.has(step.id)) {
        throw new Error(`duplicate step id: "${step.id}"`);
      }
      allIds.add(step.id);
    }
    if (step?.type === 'parallel') {
      const branches = (step.config as Record<string, unknown> | undefined)?.branches;
      if (Array.isArray(branches)) {
        for (const b of branches) {
          const steps = (b as Record<string, unknown> | undefined)?.steps;
          if (Array.isArray(steps)) {
            for (const bs of steps) collectIds(bs);
          }
        }
      }
    }
  };
  for (const s of d.steps) collectIds(s);

  const earlier = new Set<string>();
  for (const s of d.steps as StepDefinition[]) {
    validateStep(s, earlier, earlier);
    const beforeParallel = new Set(earlier);
    earlier.add(s.id);
    // Parallel steps (phase 3, decision 4): branches are lists of steps.
    // A branch step may read main steps that come before the parallel step,
    // or earlier steps in its own branch. No nested parallel steps.
    if (s.type === 'parallel') {
      const branches = (s.config as unknown as ParallelConfig | undefined)?.branches;
      if (!Array.isArray(branches) || branches.length === 0 || branches.length > MAX_BRANCHES) {
        throw new Error(
          `step "${s.id}": config.branches must be an array of 1 to ${MAX_BRANCHES} branches`,
        );
      }
      for (const b of branches) {
        const bsteps = (b as { steps?: unknown } | undefined)?.steps;
        if (!Array.isArray(bsteps) || bsteps.length === 0 || bsteps.length > MAX_BRANCH_STEPS) {
          throw new Error(
            `step "${s.id}": each branch needs 1 to ${MAX_BRANCH_STEPS} steps`,
          );
        }
        const branchEarlier = new Set<string>(earlier);
        // Step output references in a branch see main steps before the
        // parallel step plus earlier steps in the same branch. The
        // parallel step itself has no output while its branches run, and
        // another branch may not have run at all, so neither is visible:
        // a reference to either would be a race dressed as data flow.
        const branchRefs = new Set<string>(beforeParallel);
        for (const bs of bsteps as StepDefinition[]) {
          if (bs?.type === 'parallel') {
            throw new Error(`step "${s.id}": nested parallel steps are not supported`);
          }
          validateStep(bs, branchEarlier, branchRefs);
          branchEarlier.add(bs.id);
          branchRefs.add(bs.id);
        }
      }
    }
  }
}

/**
 * Validate one step against the set of steps that already ran before it.
 * `earlierIds` is what its `if` condition may read: main steps so far for a
 * main step, plus its own branch's earlier steps for a branch step.
 */
function validateStep(
  step: StepDefinition,
  earlierIds: Set<string>,
  refIds: Set<string>,
): void {
  const s = step as unknown as Record<string, unknown>;
  if (!s || typeof s !== 'object') {
    throw new Error('each step must be an object');
  }
  if (typeof s.id !== 'string' || s.id.length === 0) {
    throw new Error('each step needs a string id');
  }
  if (!KNOWN_NODE_TYPES.has(String(s.type))) {
    throw new Error(`step "${s.id}": unknown node type "${String(s.type)}"`);
  }
  if (s.config !== undefined && (typeof s.config !== 'object' || s.config === null)) {
    throw new Error(`step "${s.id}": config must be an object`);
  }
  // Optional branch condition (phase 3, decision 1): { "step", "path", "op", "value" }.
  // The referenced step must already have run: a condition can only read
  // output that exists when the step is reached.
  const cond = s.if as Record<string, unknown> | undefined;
  if (cond !== undefined) {
    if (typeof cond !== 'object' || cond === null || Array.isArray(cond)) {
      throw new Error(`step "${s.id}": if must be an object`);
    }
    if (typeof cond.step !== 'string' || cond.step.length === 0) {
      throw new Error(`step "${s.id}": if.step must be a step id`);
    }
    if (typeof cond.path !== 'string' || cond.path.length === 0) {
      throw new Error(`step "${s.id}": if.path must be a non-empty string`);
    }
    if (!CONDITION_OPS.has(String(cond.op))) {
      throw new Error(
        `step "${s.id}": if.op must be one of: ${[...CONDITION_OPS].join(', ')}`,
      );
    }
    if (cond.op !== 'exists' && cond.value === undefined) {
      throw new Error(`step "${s.id}": if.value is required for op "${String(cond.op)}"`);
    }
    if (!earlierIds.has(cond.step as string) && cond.step !== 'input') {
      throw new Error(
        `step "${s.id}": if.step "${String(cond.step)}" must be an earlier step or "input"`,
      );
    }
  }
  // Step output references (phase 4, item 11): {{ steps.<id>.path }} in a
  // config string may only read a step that is guaranteed to have run
  // before this one, the same visibility rule as conditions. Unlike a
  // missing input path, this is knowable at creation, so a forward, self,
  // unknown, or cross-branch reference is a 400 here instead of a failed
  // run later. A parallel step's own config excludes its branches: branch
  // configs resolve in the branch job, against branch visibility.
  const refConfig =
    s.type === 'parallel' && s.config !== undefined
      ? Object.fromEntries(
          Object.entries(s.config as Record<string, unknown>).filter(
            ([k]) => k !== 'branches',
          ),
        )
      : s.config;
  for (const refId of stepOutputRefs(refConfig)) {
    if (!refIds.has(refId)) {
      throw new Error(
        `step "${s.id}": config references "steps.${refId}", which must be an earlier step`,
      );
    }
  }
  // Wait steps (phase 3, decision 3): config.seconds must be a positive
  // number, at most one day. No upper bound on usefulness, but a bound
  // keeps a typo (seconds: 999999999) from parking a run for decades.
  if (s.type === 'wait') {
    const seconds = (s.config as Record<string, unknown> | undefined)?.seconds;
    if (
      typeof seconds !== 'number' ||
      !Number.isFinite(seconds) ||
      seconds <= 0 ||
      seconds > MAX_WAIT_SECONDS
    ) {
      throw new Error(
        `step "${s.id}": config.seconds must be a number between 0 and ${MAX_WAIT_SECONDS}`,
      );
    }
  }
  // Per-step time budget (phase 3, decision 6): the total wall time for
  // the step, all attempts included. Bounds the whole step, not one try.
  const timeoutSeconds = (s.config as Record<string, unknown> | undefined)?.timeoutSeconds;
  if (timeoutSeconds !== undefined) {
    if (
      typeof timeoutSeconds !== 'number' ||
      !Number.isFinite(timeoutSeconds) ||
      timeoutSeconds <= 0 ||
      timeoutSeconds > MAX_STEP_TIMEOUT_SECONDS
    ) {
      throw new Error(
        `step "${s.id}": config.timeoutSeconds must be a number between 0 and ${MAX_STEP_TIMEOUT_SECONDS}`,
      );
    }
  }
  // Per-attempt fetch timeout (phase 3, decision 6): milliseconds, at
  // most one hour. An invalid value (0, negative) aborts every fetch at
  // once and burns the whole retry budget on a config error, so reject it
  // at creation instead of failing the run slowly.
  if (s.type === 'http_request') {
    const timeoutMs = (s.config as Record<string, unknown> | undefined)?.timeoutMs;
    if (timeoutMs !== undefined) {
      if (
        typeof timeoutMs !== 'number' ||
        !Number.isFinite(timeoutMs) ||
        timeoutMs <= 0 ||
        timeoutMs > 3_600_000
      ) {
        throw new Error(
          `step "${s.id}": config.timeoutMs must be a number between 0 and 3600000`,
        );
      }
    }
  }
  // Optional retry policy: { "maxAttempts": 3 }. Bounds keep one step from
  // wedging a worker: at least 1 (no retries), at most 10.
  const retry = (s.config as Record<string, unknown> | undefined)?.retry;
  if (retry !== undefined) {
    if (typeof retry !== 'object' || retry === null || Array.isArray(retry)) {
      throw new Error(`step "${s.id}": config.retry must be an object`);
    }
    const ma = (retry as Record<string, unknown>).maxAttempts;
    if (
      ma !== undefined &&
      (!Number.isInteger(ma) ||
        (ma as number) < 1 ||
        (ma as number) > MAX_ALLOWED_ATTEMPTS)
    ) {
      throw new Error(
        `step "${s.id}": config.retry.maxAttempts must be an integer between 1 and ${MAX_ALLOWED_ATTEMPTS}`,
      );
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

export class WorkflowNotFoundError extends Error {
  constructor() {
    super('workflow not found');
    this.name = 'WorkflowNotFoundError';
  }
}

/**
 * Create the run row and enqueue its job in ONE transaction, then ring the
 * bell. Either both exist or neither does: no orphan runs, no orphan jobs.
 *
 * Pass a client to join the caller's transaction instead (phase 2,
 * decision 6: the scheduler claims the cron tick and schedules the run
 * atomically). The caller then owns COMMIT/ROLLBACK. Either way the bell
 * is rung inside the transaction: Postgres delivers pg_notify on commit
 * and discards it on rollback, so no bell for a rolled-back run, and no
 * post-commit notify that can throw after the run is durable and turn a
 * created run into a 500 the client retries into a duplicate.
 */
export async function scheduleRun(
  opts: {
    workflowId: string;
    workflowName: string;
    trigger: string;
    queue?: string;
    input?: unknown;
    /** The finished run this one copies, when trigger is 'rerun'. */
    rerunOf?: string;
  },
  client?: PoolClient,
): Promise<{ runId: string; jobId: string }> {
  const queue = opts.queue ?? 'default';
  const c = client ?? (await pool.connect());
  const managed = client === undefined;
  try {
    if (managed) await c.query('BEGIN');
    // Hold the workflow row shared for the length of the transaction.
    // Delete takes it exclusively, so a start and a delete serialize:
    // either the run exists first and delete refuses it as active, or
    // delete commits first and this start answers workflow not found
    // instead of dying on the foreign key.
    const { rows: wfRows } = await c.query(
      'SELECT id FROM workflows WHERE id = $1 FOR SHARE',
      [opts.workflowId],
    );
    if (wfRows.length === 0) throw new WorkflowNotFoundError();
    // The input is recorded on the run row, not only in the job payload
    // (phase 4, item 9): jobs are the delivery mechanism and get cleaned
    // up, the run is the audit log, and a re-run copies its input from
    // here. Stringified explicitly so an array or scalar input lands as
    // JSON, not as a Postgres array literal.
    const run = await c.query(
      `INSERT INTO workflow_runs (workflow_id, trigger, input, rerun_of)
       VALUES ($1, $2, $3::jsonb, $4) RETURNING id`,
      [
        opts.workflowId,
        opts.trigger,
        JSON.stringify(opts.input === undefined ? {} : opts.input),
        opts.rerunOf ?? null,
      ],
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
          input: opts.input === undefined ? {} : opts.input,
        },
      ],
    );
    const jobId = job.rows[0].id as string;
    await c.query(`SELECT pg_notify('jobs', $1)`, [queue]);
    if (managed) await c.query('COMMIT');
    return { runId, jobId };
  } catch (err) {
    if (managed) await c.query('ROLLBACK');
    throw err;
  } finally {
    if (managed) c.release();
  }
}

export interface TriggerResult {
  runId: string;
  /** Null when deduped: the original run (and its job) already exists. */
  jobId: string | null;
  deduped: boolean;
}

/**
 * Start a run from an inbound webhook delivery, deduplicated by event id.
 *
 * With no event id there is nothing to dedupe on, so every delivery starts
 * a run. With one, the run and its dedupe record are created in one
 * transaction: a retried delivery finds the existing record, rolls its own
 * run back, and returns the original run instead of starting a second one.
 * Two racing deliveries with the same event id serialize on the unique
 * (workflow_id, event_id) key, so exactly one run survives.
 */
export async function triggerWorkflow(opts: {
  workflowId: string;
  workflowName: string;
  eventId?: string;
  input?: unknown;
}): Promise<TriggerResult> {
  if (opts.eventId === undefined) {
    const { runId, jobId } = await scheduleRun({
      workflowId: opts.workflowId,
      workflowName: opts.workflowName,
      trigger: 'webhook',
      input: opts.input,
    });
    return { runId, jobId, deduped: false };
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { runId, jobId } = await scheduleRun(
      {
        workflowId: opts.workflowId,
        workflowName: opts.workflowName,
        trigger: 'webhook',
        input: opts.input,
      },
      client,
    );
    const { rows: drows } = await client.query(
      `INSERT INTO webhook_deliveries (workflow_id, event_id, run_id)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING run_id`,
      [opts.workflowId, opts.eventId, runId],
    );
    if (drows.length === 0) {
      await client.query('ROLLBACK');
      const { rows: erows } = await pool.query(
        `SELECT run_id FROM webhook_deliveries WHERE workflow_id = $1 AND event_id = $2`,
        [opts.workflowId, opts.eventId],
      );
      // A workflow delete can commit between the rollback above and
      // this read, taking the original delivery with it. That is a
      // workflow that no longer exists, not a server error.
      if (erows.length === 0) throw new WorkflowNotFoundError();
      return { runId: erows[0].run_id as string, jobId: null, deduped: true };
    }
    await client.query('COMMIT');
    return { runId, jobId, deduped: false };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export type RerunResult =
  | { ok: true; runId: string; jobId: string; workflowId: string; rerunOf: string }
  | { ok: false; reason: 'not_found' | 'still_running'; status?: string };

/**
 * Re-run a finished run (phase 4, item 9): a fresh run of the same
 * workflow with the same input, for the fix-then-retry loop. Replay
 * (ADR-006) resumes a dead job from its step ledger, so succeeded steps
 * never re-fire; a re-run is the opposite tool, a brand new run whose
 * every step fires again, with new idempotency keys (they embed the run
 * id), because the operator asked for the whole workflow again.
 *
 * Only a finished run (succeeded, failed, cancelled) can be re-run.
 * Re-running a running run would silently duplicate work already in
 * flight, so that is a 400: cancel it first, or wait. The original row
 * is locked FOR UPDATE, so a re-run racing a dead-letter replay of the
 * same run serializes on the lock replay takes: if replay goes first it
 * flips the run back to running and the re-run is refused. If the
 * re-run goes first, replay still succeeds afterwards, because the
 * original is still failed and replay only refuses cancelled runs.
 * That is two explicit operator actions on two different things, the
 * fresh run and the original job, and both firing is what asking for
 * both means, the same as re-running twice. A cancel racing a re-run
 * of a running run is the same shape: cancel first and the re-run
 * proceeds from the cancelled run, re-run first and it is refused.
 *
 * The input is copied from the original run row (migration 014), not
 * from a job payload that may already be cleaned up, unless the
 * operator edited it in the re-run confirm (phase 4, item 25): an
 * override replaces the copy whole, null and scalars included, which
 * is why it rides in a wrapper object instead of a bare value that
 * could not tell "no edit" from "edited to null". The original row
 * is never rewritten either way, so the chain still shows what each
 * run actually ran with. The definition is
 * read live at execution like every run, so a re-run after a PATCH uses
 * the fixed definition: that is the point. A webhook original does not
 * touch webhook_deliveries: no event id is reused, so dedupe never
 * blocks a re-run, and a redelivery of the original event still dedupes
 * to the original run. The new run's trigger is 'rerun' and rerun_of
 * points at the original, so a chain of hand retries reads as a chain.
 * Concurrency caps and run deadlines apply to the new run as usual.
 */
export async function rerunRun(
  runId: string,
  override?: { input: unknown },
): Promise<RerunResult> {
  return retryOnDeadlock(() => rerunRunOnce(runId, override));
}

async function rerunRunOnce(
  rawRunId: string,
  override?: { input: unknown },
): Promise<RerunResult> {
  // UUIDs are case-insensitive on the way in; normalize once so the
  // response and the stored rerun_of agree byte for byte.
  const runId = rawRunId.toLowerCase();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT r.status, r.workflow_id, r.input, w.name AS workflow_name
       FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id
       WHERE r.id = $1 FOR UPDATE OF r`,
      [runId],
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'not_found' };
    }
    const status = rows[0].status as string;
    if (status === 'running') {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'still_running', status };
    }
    const { runId: newRunId, jobId } = await scheduleRun(
      {
        workflowId: rows[0].workflow_id as string,
        workflowName: rows[0].workflow_name as string,
        trigger: 'rerun',
        input: override === undefined ? rows[0].input : override.input,
        rerunOf: runId,
      },
      client,
    );
    await client.query('COMMIT');
    return {
      ok: true,
      runId: newRunId,
      jobId,
      workflowId: rows[0].workflow_id as string,
      rerunOf: runId,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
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
    // Own properties only, same rule as input placeholders: a condition on
    // "constructor" or "toString" is a missing path (false), never a
    // prototype-chain read a payload could branch on without sending it.
    if (
      cur === null ||
      typeof cur !== 'object' ||
      !Object.prototype.hasOwnProperty.call(cur, seg)
    ) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

export function evaluateCondition(
  cond: StepCondition,
  outputs: Map<string, unknown>,
  runInput?: unknown,
): boolean {
  // "input" reads the run input, so a webhook payload can branch a run
  // before any step has produced output. An earlier step actually named
  // "input" wins over the run input: its output is in the map.
  const output =
    cond.step === 'input' && !outputs.has('input')
      ? runInput
      : outputs.get(cond.step);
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
 *
 * Waiting (phase 3, decision 3): a `wait` step does not sleep in the worker.
 * It records itself succeeded with a resumeAt, requeues its job with
 * run_at in the future, and returns a 'waiting' outcome. The worker then
 * moves on without finishing the job, and the queue's poll (or a bell)
 * picks the job up when it is due. The run stays 'running' throughout.
 *
 * Parallel (phase 3, decision 4): a `parallel` step fans out into child
 * jobs (one per branch) and polls a durable join row in parallel_joins,
 * requeueing the parent job a few seconds out between checks, until every
 * branch has counted itself in or one has failed.
 */
export interface ExecutingJob {
  jobId: string;
  workerId: string;
}

export async function executeRun(
  runId: string,
  executingJob?: ExecutingJob,
): Promise<RunOutcome> {
  const { rows } = await pool.query(
    `SELECT r.id, r.status, r.deadline_at, r.workflow_id, r.started_at, r.input, w.definition
     FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id
     WHERE r.id = $1`,
    [runId],
  );
  if (rows.length === 0) {
    throw new Error(`run not found: ${runId}`);
  }
  if (rows[0].status === 'cancelled') {
    return { kind: 'cancelled' }; // Cancelled before pickup. Never execute it.
  }
  if (rows[0].status !== 'running') {
    return { kind: 'completed' }; // Already finished. Never execute a run twice.
  }
  const def = rows[0].definition as unknown;
  const workflowId = rows[0].workflow_id as string;
  // Run duration is measured from when the run was created, so it covers
  // queue time and waits, not just the final execution segment.
  const runStartedAt = new Date(rows[0].started_at as string).getTime();
  // Observability (phase 3, decision 9): every execution entry is an
  // event. The catch below is the backstop that guarantees a failed run
  // is recorded failed (with a run_failed event) no matter which step or
  // check threw, instead of leaving the run stuck in 'running'.
  await emitEvent({ runId, workflowId, type: 'run_started' });
  const cancellation = startCancellationWatcher(runId);
  let outcome: RunOutcome;
  try {
    outcome = await executeRunBody(
      runId,
      def,
      workflowId,
      runStartedAt,
      rows[0].deadline_at as string | null,
      cancellation,
      rows[0].input as unknown,
      executingJob,
    );
  } catch (err) {
    // Cancellation is not a failure: cancelRun already recorded the run
    // cancelled and emitted run_cancelled. The same holds when a step
    // failure races a cancel and the cancel landed first: the conditional
    // flip below matches nothing, and the run's truth is cancelled.
    if (err instanceof RunCancelledError || cancellation.cancelled()) {
      return { kind: 'cancelled' };
    }
    const { rowCount } = await pool.query(
      `UPDATE workflow_runs SET status = 'failed', finished_at = now()
       WHERE id = $1 AND status = 'running'`,
      [runId],
    );
    if ((rowCount ?? 0) === 0) {
      const { rows: srows } = await pool.query(
        `SELECT status FROM workflow_runs WHERE id = $1`,
        [runId],
      );
      if (srows[0]?.status === 'cancelled') return { kind: 'cancelled' };
    }
    await emitEvent({
      runId,
      workflowId,
      type: 'run_failed',
      durationMs: Date.now() - runStartedAt,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  } finally {
    cancellation.stop();
  }
  // A waiting run is paused, not done: no success event, and the outcome
  // propagates so the worker leaves the requeued job alone. A cancelled
  // run likewise gets no success event: cancelRun emitted run_cancelled.
  if (outcome.kind !== 'completed') return outcome;
  await emitEvent({
    runId,
    workflowId,
    type: 'run_succeeded',
    durationMs: Date.now() - runStartedAt,
  });
  return outcome;
}

async function executeRunBody(
  runId: string,
  def: unknown,
  workflowId: string,
  runStartedAt: number,
  initialDeadlineAt: string | null,
  cancellation: Cancellation,
  runInput: unknown,
  executingJob?: ExecutingJob,
): Promise<RunOutcome> {
  validateDefinition(def, { allowReservedStepIds: true });

  // Secrets (phase 3, decision 7): loaded once per run and passed to every
  // step, so {{ secrets.NAME }} is interpolated at execution time only.
  // The run input (phase 4) rides along the same way, so steps can read
  // {{ input.path }} and conditions can branch on the trigger payload.
  // A workflow with no stored secrets loads nothing and needs no key. A
  // missing key with stored secrets fails the run (the outer catch in
  // executeRun records it failed) instead of leaving it stuck in 'running'.
  const secrets = await loadSecretsForWorkflow(workflowId);

  // Run deadline (phase 3, decision 6): set once, when execution first
  // starts, from the definition's deadlineSeconds. Queue time does not
  // count; the clock starts when the run starts running. Stored on the run
  // so the reaper can enforce it for jobs stuck past it.
  let runDeadline: number | undefined;
  const deadlineSeconds = (def as WorkflowDefinition).deadlineSeconds;
  if (deadlineSeconds !== undefined) {
    if (initialDeadlineAt === null) {
      const { rows: drows } = await pool.query(
        `UPDATE workflow_runs
         SET deadline_at = now() + make_interval(secs => $2)
         WHERE id = $1 AND deadline_at IS NULL
         RETURNING deadline_at`,
        [runId, deadlineSeconds],
      );
      runDeadline = new Date(drows[0].deadline_at as string).getTime();
    } else {
      runDeadline = new Date(initialDeadlineAt).getTime();
    }
  }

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

  // Steps already recorded succeeded or skipped stay done on resume: the
  // run deadline must not fail a run for work that is already finished.
  // Without this, a run resumed after its deadline (the crash window
  // between the last step succeeding and the run row updating) was marked
  // failed even though every step had completed.
  const { rows: crows } = await pool.query(
    `SELECT step_id FROM step_executions
     WHERE run_id = $1 AND status IN ('succeeded', 'skipped')`,
    [runId],
  );
  const completedSteps = new Set(crows.map((r) => r.step_id as string));
  // Skipped producers have no output to read. The set rides along so a
  // {{ steps.<id> }} read of one fails naming the skip instead of a
  // generic missing output, on resume exactly as on first execution.
  const { rows: skrows } = await pool.query(
    `SELECT step_id FROM step_executions
     WHERE run_id = $1 AND status = 'skipped'`,
    [runId],
  );
  const skippedSteps = new Set(skrows.map((r) => r.step_id as string));

  for (let i = 0; i < (def.steps ?? []).length; i++) {
    const step = (def.steps as StepDefinition[])[i];
    if (cancellation.cancelled()) throw new RunCancelledError(runId);
    await throwIfRunCancelled(runId);
    // The run deadline is checked before every step: no step starts once
    // the run is out of time. The step itself enforces the earlier of its
    // own timeout and this deadline while it runs. The timeout is recorded
    // on the step that never got to run, so the ledger shows the reason
    // instead of a bare failed run.
    if (runDeadline !== undefined && Date.now() > runDeadline && !completedSteps.has(step.id)) {
      if (await isRunCancelled(runId)) throw new RunCancelledError(runId);
      const message = `run deadline exceeded after ${deadlineSeconds}s (step "${step.id}" never started)`;
      await pool.query(
        `INSERT INTO step_executions (run_id, step_id, step_index, input, status, error, started_at, finished_at)
         VALUES ($1, $2, $3, $4, 'failed', $5, now(), now())
         ON CONFLICT (run_id, step_index) DO UPDATE
           SET step_id = EXCLUDED.step_id,
               status = 'failed',
               input = EXCLUDED.input,
               error = EXCLUDED.error,
               finished_at = now()
           WHERE step_executions.status NOT IN ('succeeded', 'skipped', 'cancelled')`,
        [runId, step.id, i, JSON.stringify(step.config ?? {}), message],
      );
      await pool.query(
        `UPDATE workflow_runs SET status = 'failed', finished_at = now() WHERE id = $1 AND status = 'running'`,
        [runId],
      );
      await emitEvent({
        runId,
        workflowId,
        type: 'step_timeout',
        stepId: step.id,
        stepIndex: i,
        error: message,
      });
      throw new StepTimeoutError(message);
    }
    if (step.type === 'parallel') {
      // A parallel step is not an executeOneStep step, so its event is
      // emitted here: succeeded when the join completes, failed when a
      // branch failure (or a timeout) throws out of the join.
      const parallelStarted = Date.now();
      let outcome: RunOutcome | 'skipped' | null;
      try {
        outcome = await runParallelStep(runId, i, step, outputs, skippedSteps, runDeadline, cancellation, secrets, workflowId, runInput, executingJob);
      } catch (err) {
        if (err instanceof RunCancelledError) throw err;
        if (err instanceof StepTimeoutError && (await isRunCancelled(runId))) {
          throw new RunCancelledError(runId);
        }
        await emitEvent({
          runId,
          workflowId,
          type: err instanceof StepTimeoutError ? 'step_timeout' : 'step_failed',
          stepId: step.id,
          stepIndex: i,
          durationMs: Date.now() - parallelStarted,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
      if (outcome === 'skipped') continue; // runParallelStep recorded and emitted the skip
      if (outcome !== null) return outcome;
      await emitEvent({
        runId,
        workflowId,
        type: 'step_succeeded',
        stepId: step.id,
        stepIndex: i,
        durationMs: Date.now() - parallelStarted,
      });
      continue;
    }
    const outcome = await executeOneStep(runId, step, i, outputs, skippedSteps, false, runDeadline, secrets, workflowId, cancellation, runInput, executingJob);
    if (outcome !== 'done' && outcome !== 'skipped') return outcome;
  }

  const { rows: frows } = await pool.query(
    `UPDATE workflow_runs SET status = 'succeeded', finished_at = now() WHERE id = $1 AND status = 'running' RETURNING id`,
    [runId],
  );
  if (frows.length === 0) {
    const { rows: srows } = await pool.query(
      `SELECT status FROM workflow_runs WHERE id = $1`,
      [runId],
    );
    if (srows[0]?.status === 'cancelled') return { kind: 'cancelled' };
  }
  return { kind: 'completed' };
}

/**
 * Execute one non-parallel step: its `if` condition, its wait behavior, or
 * its retry loop. Shared by the main flow and by parallel branches, which
 * is what makes a branch step behave exactly like a main step (same claim,
 * same retries, same receipts), just under a derived ledger index.
 * Returns 'done' or 'skipped', or a 'waiting' outcome when a wait step
 * requeued the job. Throws when the step fails its whole attempt budget.
 */
async function executeOneStep(
  runId: string,
  step: StepDefinition,
  ledgerIndex: number,
  outputs: Map<string, unknown>,
  skippedSteps: Set<string>,
  isBranch: boolean,
  runDeadline: number | undefined,
  secrets: Map<string, string>,
  workflowId: string,
  cancellation: Cancellation,
  runInput: unknown,
  executingJob?: ExecutingJob,
): Promise<'done' | 'skipped' | RunOutcome> {
  if (cancellation.cancelled()) throw new RunCancelledError(runId);
  await throwIfRunCancelled(runId);
  const stepStarted = Date.now();
  const eventBase = {
    runId,
    workflowId,
    stepId: step.id,
    stepIndex: ledgerIndex,
  } as const;
  // The step's effective deadline is the earlier of its own timeout and
  // the run deadline. Both bound total wall time, all attempts included.
  // A timeout is a budget failure, never retried (see StepTimeoutError).
  const timeoutSeconds = (step.config as Record<string, unknown> | undefined)
    ?.timeoutSeconds as number | undefined;
  const stepDeadline =
    timeoutSeconds !== undefined ? Date.now() + timeoutSeconds * 1000 : undefined;
  const deadline =
    stepDeadline !== undefined && runDeadline !== undefined
      ? Math.min(stepDeadline, runDeadline)
      : (stepDeadline ?? runDeadline);
  const deadlineLabel =
    deadline === runDeadline && runDeadline !== undefined
      ? 'run deadline'
      : 'step timeout';
  // A skipped receipt is final for its step id, for every step type:
  // check it before the condition, the wait config, or anything else is
  // re-judged on resume. A PATCH that flips the condition or adds a bad
  // placeholder during a park must not resurrect or fail a skipped step.
  // (Change the step id to force re-evaluation.)
  const { rows: skippedReceipt } = await pool.query(
    `SELECT status FROM step_executions
     WHERE run_id = $1 AND step_index = $2 AND step_id = $3 AND status = 'skipped'`,
    [runId, ledgerIndex, step.id],
  );
  if (skippedReceipt.length > 0) {
    skippedSteps.add(step.id);
    return 'skipped';
  }
  // Branching: a false condition records the step as skipped and moves on.
  // The skip is a ledger row, not an absence, so resume, replay, and the
  // API all see the decision. A skipped receipt is final for its step id,
  // like a succeeded one: changing the condition text does not invalidate
  // it (change the step id to force a re-evaluation).
  if (step.if !== undefined && !evaluateCondition(step.if, outputs, runInput)) {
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
         WHERE step_executions.status NOT IN ('succeeded', 'skipped', 'cancelled')
            OR step_executions.step_id <> EXCLUDED.step_id`,
      [runId, step.id, ledgerIndex, JSON.stringify(step.config ?? {})],
    );
    skippedSteps.add(step.id);
    await emitEvent({ ...eventBase, type: 'step_skipped', durationMs: Date.now() - stepStarted });
    return 'skipped';
  }
  // Wait steps pause the run durably instead of sleeping in the worker.
  // runWaitStep returns a 'waiting' outcome when it requeues the job
  // (the caller returns it at once), or null when the wait was already
  // recorded and this is the resume after it elapsed. A wait that would
  // end past the deadline times out instead of starting. The wait is
  // recorded succeeded when it requeues, so its event fires on the
  // 'waiting' outcome; the resume pass emits nothing (already recorded).
  if (step.type === 'wait') {
    let outcome: RunOutcome | null;
    try {
      outcome = await runWaitStep(runId, ledgerIndex, step, outputs, skippedSteps, deadline, deadlineLabel, isBranch, cancellation, secrets, runInput, executingJob);
    } catch (err) {
      if (err instanceof RunCancelledError) throw err;
      if (err instanceof StepTimeoutError && (await isRunCancelled(runId))) {
        throw new RunCancelledError(runId);
      }
      await emitEvent({
        ...eventBase,
        type: err instanceof StepTimeoutError ? 'step_timeout' : 'step_failed',
        durationMs: Date.now() - stepStarted,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    if (outcome !== null) {
      await emitEvent({ ...eventBase, type: 'step_succeeded', durationMs: Date.now() - stepStarted });
      return outcome;
    }
    return 'done';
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
  let lastStepExecId: string | null = null;
  for (;;) {
    if (cancellation.cancelled() || (await isRunCancelled(runId))) {
      if (lastStepExecId !== null) {
        await pool.query(
          `UPDATE step_executions
           SET status = 'cancelled', error = 'run cancelled', finished_at = now()
           WHERE id = $1 AND status IN ('running', 'failed')`,
          [lastStepExecId],
        );
      }
      throw new RunCancelledError(runId);
    }
    const { rows: srows } = await pool.query(
      `INSERT INTO step_executions (run_id, step_id, step_index, input)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (run_id, step_index) DO UPDATE
         SET step_id = EXCLUDED.step_id,
             status = 'running',
             attempt = CASE WHEN step_executions.attempt < 2147483647 THEN step_executions.attempt + 1 ELSE step_executions.attempt END,
             input = EXCLUDED.input,
             output = NULL,
             error = NULL,
             started_at = now(),
             finished_at = NULL
         WHERE step_executions.status NOT IN ('succeeded', 'skipped', 'cancelled')
            OR step_executions.step_id <> EXCLUDED.step_id
       RETURNING id, attempt`,
      [runId, step.id, ledgerIndex, JSON.stringify(step.config ?? {})],
    );
    if (srows.length === 0) {
      // Already succeeded or skipped: never re-fire a completed step. A
      // cancelled receipt also lands here, and that is not done, it is stop.
      await throwIfRunCancelled(runId);
      return 'done';
    }
    const stepExecId = srows[0].id as string;
    lastStepExecId = stepExecId;
    const attempt = srows[0].attempt as number;
    // Out of time before this attempt starts: the step fails as a timeout,
    // with no further tries and no backoff sleep.
    if (deadline !== undefined && Date.now() > deadline) {
      const message = `${deadlineLabel} exceeded for step "${step.id}"`;
      await pool.query(
        `UPDATE step_executions
         SET status = 'failed', error = $2, finished_at = now()
         WHERE id = $1`,
        [stepExecId, message],
      );
      if (!isBranch) {
        await pool.query(
          `UPDATE workflow_runs SET status = 'failed', finished_at = now() WHERE id = $1 AND status = 'running'`,
          [runId],
        );
      }
      await emitEvent({ ...eventBase, type: 'step_timeout', durationMs: Date.now() - stepStarted, error: message });
      throw new StepTimeoutError(message);
    }
    try {
      // Secrets, run input, and earlier step outputs are interpolated
      // into a copy of the step, at execution time only: the ledger input
      // recorded above keeps the raw config with its placeholders, so no
      // secret value is ever stored, the input lives only on the run row,
      // and an output lives only on its producer's row. One pass for all
      // kinds (see interpolate.ts): a webhook payload or a downstream
      // response containing the literal text {{ secrets.NAME }} stays
      // text, it never pulls the secret in. An unknown reference fails
      // the step (not retried: it would fail identically) with the name
      // or path in the error, never a value.
      const execStep: StepDefinition = {
        ...step,
        config: interpolateConfig(step.config, {
          secrets,
          input: runInput,
          outputs,
          skippedSteps,
        }) as Record<string, unknown>,
      };
      const output = await runStep(runId, ledgerIndex, execStep, deadline, cancellation);
      if (jsonDepthExceeds(output, MAX_JSON_DEPTH)) {
        throw new Error(
          `step "${step.id}": output is nested too deeply (over ${MAX_JSON_DEPTH} levels)`,
        );
      }
      // Scrub the output before recording it: an endpoint that echoes a
      // header or a query param back would otherwise leak the secret value
      // into the ledger. The in-memory output is scrubbed too, so later
      // steps and conditions only ever see the redacted form.
      const scrubbedOutput = scrubValue(output, secrets);
      const { rowCount: doneCount } = await pool.query(
        `UPDATE step_executions
         SET status = 'succeeded', output = $2, finished_at = now()
         WHERE id = $1 AND status = 'running'`,
        [stepExecId, JSON.stringify(scrubbedOutput)],
      );
      if ((doneCount ?? 0) === 0) {
        await throwIfRunCancelled(runId);
        throw new Error(`step "${step.id}" receipt changed while it ran`);
      }
      outputs.set(step.id, scrubbedOutput);
      await emitEvent({ ...eventBase, type: 'step_succeeded', durationMs: Date.now() - stepStarted });
      return 'done';
    } catch (err) {
      if (
        err instanceof RunCancelledError ||
        cancellation.cancelled() ||
        (err instanceof StepTimeoutError && (await isRunCancelled(runId)))
      ) {
        await pool.query(
          `UPDATE step_executions
           SET status = 'cancelled', error = 'run cancelled', finished_at = now()
           WHERE id = $1 AND status IN ('running', 'failed')`,
          [stepExecId],
        );
        throw new RunCancelledError(runId);
      }
      // Scrub the error too: a failing URL can carry a secret in a query
      // param, and the message must never reach the ledger or a log raw.
      const message = scrubSecrets(err instanceof Error ? err.message : String(err), secrets);
      const giveUp = attempt >= maxAttempts || !isRetryable(err);
      // Record the failed attempt before deciding. If the worker crashes
      // during the backoff sleep below, resume finds a 'failed' row and
      // re-claims it: the retry is not lost, and the attempt was counted.
      await pool.query(
        `UPDATE step_executions
         SET status = 'failed', error = $2, finished_at = now()
         WHERE id = $1 AND status = 'running'`,
        [
          stepExecId,
          giveUp
            ? message
            : `${message} (attempt ${attempt}/${maxAttempts}, retrying)`,
        ],
      );
      if (giveUp) {
        // A main step failing fails the run at once. A branch step failing
        // does not: the join barrier owns that decision, and the parent
        // fails the run (and the parallel step) when it polls the join.
        // If a branch marked the run failed directly, the parent's resume
        // would see a finished run and return before ever processing the
        // failed join, leaving the parallel step stuck at 'running'.
        if (!isBranch) {
          await pool.query(
            `UPDATE workflow_runs SET status = 'failed', finished_at = now() WHERE id = $1 AND status = 'running'`,
            [runId],
          );
        }
        await emitEvent({
          ...eventBase,
          type: err instanceof StepTimeoutError ? 'step_timeout' : 'step_failed',
          durationMs: Date.now() - stepStarted,
          error: message,
        });
        throw new Error(
          `step "${step.id}" failed after ${attempt} attempt(s): ${message}`,
        );
      }
      // Do not sleep past the deadline: if the next attempt could not
      // start in time, the step times out now instead of after a useless
      // backoff. The failed attempt is already recorded above.
      const delay = retryDelayMs(err, attempt);
      if (deadline !== undefined && Date.now() + delay > deadline) {
        const message = `${deadlineLabel} exceeded for step "${step.id}"`;
        await pool.query(
          `UPDATE step_executions
           SET status = 'failed', error = $2, finished_at = now()
           WHERE id = $1`,
          [stepExecId, message],
        );
        if (!isBranch) {
          await pool.query(
            `UPDATE workflow_runs SET status = 'failed', finished_at = now() WHERE id = $1 AND status = 'running'`,
            [runId],
          );
        }
        await emitEvent({ ...eventBase, type: 'step_timeout', durationMs: Date.now() - stepStarted, error: message });
        throw new StepTimeoutError(message);
      }
      try {
        await sleepUnlessCancelled(delay, runId, cancellation);
      } catch (err) {
        await pool.query(
          `UPDATE step_executions
           SET status = 'cancelled', error = 'run cancelled', finished_at = now()
           WHERE id = $1 AND status IN ('running', 'failed')`,
          [stepExecId],
        );
        throw err;
      }
    }
  }
}

/**
 * Requeue the job executing this code with a future run_at. Used by wait
 * steps and by the parallel join poll. The worker passes its job identity
 * through, and that exact row, still owned by that worker, is the one
 * requeued. Guessing by runId is wrong with more than one worker: branch
 * jobs carry the same runId as the parent and are newer, so a join poll
 * requeued the still-running branch instead of the parent, the branch
 * fired again, and the parent lease expired until the run dead-lettered.
 * The guess remains only for direct calls with no job identity, which
 * production never makes. Returns false when no live job was requeued.
 * Takes an optional client so the requeue can join the caller's transaction.
 */
async function requeueJobForRun(
  runId: string,
  runAt: Date,
  client?: PoolClient,
  executingJob?: ExecutingJob,
): Promise<boolean> {
  const c = client ?? pool;
  if (executingJob !== undefined) {
    const { rowCount } = await c.query(
      `UPDATE jobs
       SET status = 'queued',
           claimed_by = NULL,
           claimed_at = NULL,
           lease_expires_at = NULL,
           run_at = $2,
           updated_at = now()
       WHERE id = $1 AND claimed_by = $3 AND status IN ('claimed', 'running')`,
      [executingJob.jobId, runAt, executingJob.workerId],
    );
    return (rowCount ?? 0) > 0;
  }
  const { rowCount } = await c.query(
    `UPDATE jobs
     SET status = 'queued',
         claimed_by = NULL,
         claimed_at = NULL,
         lease_expires_at = NULL,
         run_at = $2,
         updated_at = now()
     WHERE id = (
       SELECT id FROM jobs
       WHERE payload->>'runId' = $1 AND status IN ('claimed', 'running')
       ORDER BY created_at DESC LIMIT 1
     )`,
    [runId, runAt],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Execute a `parallel` step: fan out into child jobs, then join.
 *
 * First encounter: one transaction claims the step row, creates the join
 * barrier, enqueues one child job per branch, and requeues the parent job
 * a few seconds out. The parent then returns 'waiting' and the worker
 * moves on; the children run on any worker, each recording its branch
 * steps in the ledger under derived indices.
 *
 * Later encounters (the parent job resumed after its short sleep): read
 * the join row. Still waiting means requeue again. Succeeded means mark
 * the step succeeded with a branch summary and continue the run. Failed
 * (any branch failed) means mark the step failed, fail the run, and throw.
 * Branches are not cancelled when one fails: they finish on their own and
 * their results stay in the ledger, but the run fails as soon as the first
 * failure is known, it does not wait for the rest.
 */
async function runParallelStep(
  runId: string,
  stepIndex: number,
  step: StepDefinition,
  outputs: Map<string, unknown>,
  skippedSteps: Set<string>,
  runDeadline: number | undefined,
  cancellation: Cancellation,
  secrets: Map<string, string>,
  workflowId: string,
  runInput: unknown,
  executingJob?: ExecutingJob,
): Promise<RunOutcome | 'skipped' | null> {
  if (cancellation.cancelled()) throw new RunCancelledError(runId);
  await throwIfRunCancelled(runId);
  const branches = (step.config as unknown as ParallelConfig).branches;
  const { rows: jrows } = await pool.query(
    `SELECT branch_count, succeeded_count, failed_count, status FROM parallel_joins
     WHERE run_id = $1 AND step_index = $2`,
    [runId, stepIndex],
  );
  if (jrows.length === 0) {
    // A skipped receipt is final for its step id, join row or not: a
    // skipped parallel step has no join row, so without this check a
    // resume after a PATCH flipped the condition would fan out anyway
    // while the receipt stayed skipped. Same rule the http sibling honors.
    const { rows: receipt } = await pool.query(
      `SELECT status FROM step_executions
       WHERE run_id = $1 AND step_index = $2 AND step_id = $3
         AND status IN ('succeeded', 'skipped')`,
      [runId, stepIndex, step.id],
    );
    if (receipt.length > 0) {
      if (receipt[0].status === 'skipped') skippedSteps.add(step.id);
      return receipt[0].status === 'skipped' ? 'skipped' : null;
    }
    // First encounter only: on resume the join row is the record, and a
    // completed fan-out must not be re-judged. A parallel step carries an
    // `if` like any step: false records skipped and never fans out. (This
    // was silently ignored before input conditions made gating a fan-out
    // on the payload the obvious author move.)
    if (step.if !== undefined && !evaluateCondition(step.if, outputs, runInput)) {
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
           WHERE step_executions.status NOT IN ('succeeded', 'skipped', 'cancelled')
              OR step_executions.step_id <> EXCLUDED.step_id`,
        [runId, step.id, stepIndex, JSON.stringify(step.config ?? {})],
      );
      skippedSteps.add(step.id);
      await emitEvent({ runId, workflowId, type: 'step_skipped', stepId: step.id, stepIndex });
      return 'skipped';
    }
    // Config strings outside the branches resolve like any step's, so a
    // missing input path or unknown secret fails here instead of being
    // silently ignored. Branch steps are excluded: their configs resolve
    // in the branch job, and resolving them here would bake secret values
    // into the branch job payloads.
    try {
      const { branches: _branches, ...rest } = (step.config ?? {}) as Record<string, unknown>;
      interpolateConfig(rest, { secrets, input: runInput, outputs, skippedSteps });
    } catch (err) {
      const message = scrubSecrets(err instanceof Error ? err.message : String(err), secrets);
      await pool.query(
        `INSERT INTO step_executions (run_id, step_id, step_index, input, status, error, started_at, finished_at)
         VALUES ($1, $2, $3, $4, 'failed', $5, now(), now())
         ON CONFLICT (run_id, step_index) DO UPDATE
           SET step_id = EXCLUDED.step_id,
               status = 'failed',
               input = EXCLUDED.input,
               error = EXCLUDED.error,
               finished_at = now()
           WHERE step_executions.status NOT IN ('succeeded', 'skipped', 'cancelled')`,
        [runId, step.id, stepIndex, JSON.stringify(step.config ?? {}), message],
      );
      await pool.query(
        `UPDATE workflow_runs SET status = 'failed', finished_at = now() WHERE id = $1 AND status = 'running'`,
        [runId],
      );
      // No event here: the caller's catch emits step_failed for parallel.
      throw new Error(`step "${step.id}" failed: ${message}`);
    }
  }
  // The step's own timeout is measured from when its ledger row started
  // (the fan-out). The run deadline is checked here too, since a join can
  // sit for many polls and the loop's pre-step check only runs once.
  const timeoutSeconds = (step.config as Record<string, unknown> | undefined)
    ?.timeoutSeconds as number | undefined;
  const failTimeout = async (message: string): Promise<never> => {
    await pool.query(
      `UPDATE step_executions
       SET status = 'failed', error = $2, finished_at = now()
       WHERE run_id = $1 AND step_index = $3 AND status = 'running'`,
      [runId, message, stepIndex],
    );
    await pool.query(
      `UPDATE workflow_runs SET status = 'failed', finished_at = now() WHERE id = $1 AND status = 'running'`,
      [runId],
    );
    throw new StepTimeoutError(message);
  };
  if (jrows.length > 0 && jrows[0].status === 'waiting') {
    if (runDeadline !== undefined && Date.now() > runDeadline) {
      await failTimeout(`run deadline exceeded for parallel step "${step.id}"`);
    }
    if (timeoutSeconds !== undefined) {
      const { rows: srows } = await pool.query(
        `SELECT started_at FROM step_executions WHERE run_id = $1 AND step_index = $2`,
        [runId, stepIndex],
      );
      const startedAt = srows[0]?.started_at as string | undefined;
      if (
        startedAt !== undefined &&
        Date.now() - new Date(startedAt).getTime() > timeoutSeconds * 1000
      ) {
        await failTimeout(
          `step timeout exceeded for parallel step "${step.id}" after ${timeoutSeconds}s`,
        );
      }
    }
  }
  if (jrows.length === 0) {
    const resumeAt = new Date(Date.now() + JOIN_POLL_SECONDS * 1000);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: rrows } = await client.query(
        `SELECT status FROM workflow_runs WHERE id = $1 FOR UPDATE`,
        [runId],
      );
      if (rrows[0]?.status === 'cancelled') {
        throw new RunCancelledError(runId);
      }
      const { rows: claimRows } = await client.query(
        `INSERT INTO step_executions (run_id, step_id, step_index, input, status, started_at)
         VALUES ($1, $2, $3, $4, 'running', now())
         ON CONFLICT (run_id, step_index) DO UPDATE
           SET step_id = EXCLUDED.step_id,
               status = 'running',
               attempt = CASE WHEN step_executions.attempt < 2147483647 THEN step_executions.attempt + 1 ELSE step_executions.attempt END,
               input = EXCLUDED.input,
               output = NULL,
               error = NULL,
               started_at = now(),
               finished_at = NULL
           WHERE step_executions.status NOT IN ('succeeded', 'skipped', 'cancelled')
              OR step_executions.step_id <> EXCLUDED.step_id
         RETURNING id`,
        [runId, step.id, stepIndex, JSON.stringify(step.config ?? {})],
      );
      if (claimRows.length === 0) {
        // The receipt is terminal (succeeded, skipped, or cancelled):
        // fan out nothing. The receipt check above normally catches
        // this; the claim guard is the race-proof backstop.
        await client.query('ROLLBACK');
        return 'skipped';
      }
      await client.query(
        `INSERT INTO parallel_joins (run_id, step_index, step_id, branch_count)
         VALUES ($1, $2, $3, $4)`,
        [runId, stepIndex, step.id, branches.length],
      );
      for (let b = 0; b < branches.length; b++) {
        await client.query(
          `INSERT INTO jobs (queue, kind, payload, max_attempts)
           VALUES ('default', 'branch_run', $1, 3)`,
          [
            JSON.stringify({
              runId,
              stepIndex,
              stepId: step.id,
              branchIndex: b,
              steps: branches[b].steps,
            }),
          ],
        );
      }
      await requeueJobForRun(runId, resumeAt, client, executingJob);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    // Wake workers for the child jobs, which are due now.
    await pool.query(`SELECT pg_notify('jobs', 'default')`);
    return { kind: 'waiting', resumeAt };
  }
  const join = jrows[0];
  if (join.status === 'cancelled') throw new RunCancelledError(runId);
  if (join.status === 'waiting') {
    const resumeAt = new Date(Date.now() + JOIN_POLL_SECONDS * 1000);
    await requeueJobForRun(runId, resumeAt, undefined, executingJob);
    return { kind: 'waiting', resumeAt };
  }
  if (join.status === 'succeeded') {
    const output = {
      branches: join.branch_count as number,
      succeeded: join.succeeded_count as number,
    };
    await pool.query(
      `UPDATE step_executions
       SET status = 'succeeded', output = $2, finished_at = now()
       WHERE run_id = $1 AND step_index = $3 AND status = 'running'`,
      [runId, JSON.stringify(output), stepIndex],
    );
    outputs.set(step.id, output);
    return null;
  }
  await pool.query(
    `UPDATE step_executions
     SET status = 'failed', error = $2, finished_at = now()
     WHERE run_id = $1 AND step_index = $3 AND status = 'running'`,
    [runId, `parallel step "${step.id}": a branch failed`, stepIndex],
  );
  await pool.query(
    `UPDATE workflow_runs SET status = 'failed', finished_at = now() WHERE id = $1 AND status = 'running'`,
    [runId],
  );
  throw new Error(`step "${step.id}" failed: a parallel branch failed`);
}

/**
 * Execute one branch of a parallel step, as a child job. Branch steps run
 * in order through the same executeOneStep as main steps, so they get the
 * same conditions, waits, retries, and receipts, under derived ledger
 * indices. The branch's outputs start from every succeeded step of the run
 * so far, which is how a branch condition can read a main step that ran
 * before the parallel step.
 *
 * On success the branch counts itself into the join barrier; on failure it
 * counts itself as failed and re-throws, so the worker marks the child job
 * failed. A wait inside a branch propagates its 'waiting' outcome, which
 * requeues the branch job exactly like a main wait requeues the run job.
 */
export async function executeBranch(opts: {
  runId: string;
  stepIndex: number;
  stepId: string;
  branchIndex: number;
  steps: StepDefinition[];
  executingJob?: ExecutingJob;
}): Promise<RunOutcome> {
  const { runId, stepIndex, branchIndex, steps } = opts;
  const outputs = new Map<string, unknown>();
  const { rows: orows } = await pool.query(
    `SELECT step_id, output FROM step_executions
     WHERE run_id = $1 AND status = 'succeeded'`,
    [runId],
  );
  for (const o of orows) {
    outputs.set(o.step_id as string, o.output as unknown);
  }
  const { rows: skrows } = await pool.query(
    `SELECT step_id FROM step_executions
     WHERE run_id = $1 AND status = 'skipped'`,
    [runId],
  );
  const skippedSteps = new Set(skrows.map((r) => r.step_id as string));
  // The run deadline bounds branch steps too: load it from the run row.
  const { rows: drows } = await pool.query(
    `SELECT deadline_at, workflow_id, status, input FROM workflow_runs WHERE id = $1`,
    [runId],
  );
  if (drows[0]?.status === 'cancelled') return { kind: 'cancelled' };
  const runDeadline =
    drows[0]?.deadline_at === null || drows[0]?.deadline_at === undefined
      ? undefined
      : new Date(drows[0].deadline_at as string).getTime();
  const workflowId = drows[0]?.workflow_id as string;
  const cancellation = startCancellationWatcher(runId);
  try {
    // Branch steps get the same secrets as main steps, loaded from the run.
    // Inside the try: a decrypt failure (for example a worker still on the
    // old master key mid-rotation) must count into the join and fail the
    // run, not strand the join in 'waiting' while the parent polls forever.
    const secrets = await loadSecretsForRun(runId);
    for (let j = 0; j < steps.length; j++) {
      const outcome = await executeOneStep(
        runId,
        steps[j],
        branchLedgerIndex(stepIndex, branchIndex, j),
        outputs,
        skippedSteps,
        true,
        runDeadline,
        secrets,
        workflowId,
        cancellation,
        drows[0]?.input as unknown,
        opts.executingJob,
      );
      if (outcome !== 'done' && outcome !== 'skipped') {
        return cancellation.cancelled() ? { kind: 'cancelled' } : outcome;
      }
    }
    if (cancellation.cancelled()) return { kind: 'cancelled' };
    await recordBranchOutcome(runId, stepIndex, true);
    return { kind: 'completed' };
  } catch (err) {
    // A cancelled branch does not count into the join: the join is already
    // cancelled, and counting it as failed would rewrite that record.
    if (err instanceof RunCancelledError || cancellation.cancelled()) {
      return { kind: 'cancelled' };
    }
    const message = err instanceof Error ? err.message : String(err);
    await recordBranchOutcome(runId, stepIndex, false);
    throw new Error(`branch ${branchIndex} of "${opts.stepId}" failed: ${message}`);
  } finally {
    cancellation.stop();
  }
}

/**
 * Count one branch into the join barrier, atomically. A failure flips the
 * join to 'failed' at once (fail fast); a success flips it to 'succeeded'
 * only when it completes the join and no branch has failed. The SET
 * expressions read the pre-update counts, so concurrent finishers cannot
 * double-count or overwrite a failure with a success.
 *
 * When this update makes the join terminal, wake the parent job at once:
 * set its run_at to now and ring the bell. Without this, the parent would
 * sit until the worker's 30s poll noticed its 5s requeue had come due,
 * and fail-fast would be fast in name only.
 */
async function recordBranchOutcome(
  runId: string,
  stepIndex: number,
  ok: boolean,
): Promise<void> {
  const { rows } = await pool.query(
    `UPDATE parallel_joins SET
       succeeded_count = succeeded_count + $3,
       failed_count = failed_count + $4,
       status = CASE
         WHEN $4 = 1 THEN 'failed'
         WHEN status = 'waiting' AND succeeded_count + $3 + failed_count = branch_count THEN 'succeeded'
         ELSE status
       END,
       finished_at = CASE
         WHEN $4 = 1 THEN now()
         WHEN status = 'waiting' AND succeeded_count + $3 + failed_count = branch_count THEN now()
         ELSE finished_at
       END
     WHERE run_id = $1 AND step_index = $2 AND status <> 'cancelled'
     RETURNING status`,
    [runId, stepIndex, ok ? 1 : 0, ok ? 0 : 1],
  );
  if (rows.length > 0 && rows[0].status !== 'waiting') {
    await pool.query(
      `UPDATE jobs SET run_at = now(), updated_at = now()
       WHERE kind = 'workflow_run' AND status = 'queued' AND payload->>'runId' = $1`,
      [runId],
    );
    await pool.query(`SELECT pg_notify('jobs', 'default')`);
  }
}

/**
 * Execute a `wait` step: pause the run without holding a worker.
 *
 * The durable path: record the step succeeded with its resumeAt, and in
 * the same transaction requeue the job that is currently executing this run
 * with run_at set in the future. Either both happen or neither does, so
 * the run can never be left with a recorded wait and no job to resume it.
 * The worker sees the 'waiting' outcome and moves on without finishing
 * the job; the queue's poll picks the job up when it is due (at most one
 * poll interval late).
 *
 * Two fallbacks keep the function total. If the wait was already recorded
 * (a resume after the wait elapsed, or a re-run of an already-waited step),
 * there is nothing to do: return null and the loop continues past the step.
 * If no live job is found for the run (executeRun called directly, outside
 * a worker), sleep in-process instead: the wait is still honored, it just
 * holds the caller. That path never happens in production.
 */
async function runWaitStep(
  runId: string,
  stepIndex: number,
  step: StepDefinition,
  outputs: Map<string, unknown>,
  skippedSteps: Set<string>,
  deadline: number | undefined,
  deadlineLabel: string | undefined,
  isBranch: boolean,
  cancellation: Cancellation,
  secrets: Map<string, string>,
  runInput: unknown,
  executingJob?: ExecutingJob,
): Promise<RunOutcome | null> {
  const seconds = (step.config as unknown as WaitConfig).seconds;
  const resumeAt = new Date(Date.now() + seconds * 1000);
  const output = { waitedSeconds: seconds, resumeAt: resumeAt.toISOString() };

  // A wait that already elapsed is done: on resume, return at once without
  // re-checking the deadline. The deadline binds work still to do, not work
  // already finished; without this, a run whose last step is a wait and
  // whose deadline passed while it was parked would be failed on resume
  // even though every step had completed.
  const { rows: wrows } = await pool.query(
    `SELECT output FROM step_executions
     WHERE run_id = $1 AND step_index = $2 AND step_id = $3 AND status = 'succeeded'`,
    [runId, stepIndex, step.id],
  );
  if (wrows.length > 0) {
    outputs.set(step.id, wrows[0].output as unknown);
    return null;
  }

  // Wait config strings resolve like any step's: a missing input path or
  // unknown secret fails the step instead of being silently ignored. The
  // resolved copy is discarded; seconds is a number, never a template.
  // After the elapsed check above, so a completed wait is never re-judged
  // on resume.
  try {
    interpolateConfig(step.config, { secrets, input: runInput, outputs, skippedSteps });
  } catch (err) {
    const message = scrubSecrets(err instanceof Error ? err.message : String(err), secrets);
    await pool.query(
      `INSERT INTO step_executions (run_id, step_id, step_index, input, status, error, started_at, finished_at)
       VALUES ($1, $2, $3, $4, 'failed', $5, now(), now())
       ON CONFLICT (run_id, step_index) DO UPDATE
         SET step_id = EXCLUDED.step_id,
             status = 'failed',
             input = EXCLUDED.input,
             error = EXCLUDED.error,
             finished_at = now()
         WHERE step_executions.status NOT IN ('succeeded', 'skipped', 'cancelled')`,
      [runId, step.id, stepIndex, JSON.stringify(step.config ?? {}), message],
    );
    if (!isBranch) {
      await pool.query(
        `UPDATE workflow_runs SET status = 'failed', finished_at = now() WHERE id = $1 AND status = 'running'`,
        [runId],
      );
    }
    throw new Error(`step "${step.id}" failed: ${message}`);
  }

  // A wait that would end past the deadline never starts: it times out now
  // instead of parking the run past its budget. The step is recorded failed
  // with the timeout reason, like any other timed-out step.
  if (deadline !== undefined && resumeAt.getTime() > deadline) {
    const message = `${deadlineLabel ?? 'step timeout'} exceeded for step "${step.id}": wait of ${seconds}s would end past the deadline`;
    await pool.query(
      `INSERT INTO step_executions (run_id, step_id, step_index, input, status, error, started_at, finished_at)
       VALUES ($1, $2, $3, $4, 'failed', $5, now(), now())
       ON CONFLICT (run_id, step_index) DO UPDATE
         SET step_id = EXCLUDED.step_id,
             status = 'failed',
             input = EXCLUDED.input,
             error = EXCLUDED.error,
             finished_at = now()
         WHERE step_executions.status NOT IN ('succeeded', 'skipped', 'cancelled')`,
      [runId, step.id, stepIndex, JSON.stringify(step.config ?? {}), message],
    );
    // A main wait timing out fails the run; a branch wait only fails the
    // branch, and the join barrier fails the run when the parent polls it.
    if (!isBranch) {
      await pool.query(
        `UPDATE workflow_runs SET status = 'failed', finished_at = now() WHERE id = $1 AND status = 'running'`,
        [runId],
      );
    }
    throw new StepTimeoutError(message);
  }

  const { rows: jrows } =
    executingJob !== undefined
      ? await pool.query(
          `SELECT id FROM jobs
           WHERE id = $1 AND claimed_by = $2 AND status IN ('claimed', 'running')`,
          [executingJob.jobId, executingJob.workerId],
        )
      : await pool.query(
          `SELECT id FROM jobs
           WHERE payload->>'runId' = $1 AND status IN ('claimed', 'running')
           ORDER BY created_at DESC LIMIT 1`,
          [runId],
        );
  if (jrows.length === 0) {
    // No live job: sleep in-process, then record the step succeeded. The
    // sleep still aborts on cancel, so the caller is not held hostage.
    await sleepUnlessCancelled(seconds * 1000, runId, cancellation);
    await pool.query(
      `INSERT INTO step_executions (run_id, step_id, step_index, input, status, output, started_at, finished_at)
       VALUES ($1, $2, $3, $4, 'succeeded', $5, now(), now())
       ON CONFLICT (run_id, step_index) DO UPDATE
         SET step_id = EXCLUDED.step_id,
             status = 'succeeded',
             input = EXCLUDED.input,
             output = EXCLUDED.output,
             error = NULL,
             started_at = now(),
             finished_at = now()
         WHERE step_executions.status NOT IN ('succeeded', 'skipped', 'cancelled')
            OR step_executions.step_id <> EXCLUDED.step_id`,
      [runId, step.id, stepIndex, JSON.stringify(step.config ?? {}), JSON.stringify(output)],
    );
    outputs.set(step.id, output);
    return null;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: rrows } = await client.query(
      `SELECT status FROM workflow_runs WHERE id = $1 FOR UPDATE`,
      [runId],
    );
    if (rrows[0]?.status === 'cancelled') {
      throw new RunCancelledError(runId);
    }
    const { rows: srows } = await client.query(
      `INSERT INTO step_executions (run_id, step_id, step_index, input, status, output, started_at, finished_at)
       VALUES ($1, $2, $3, $4, 'succeeded', $5, now(), now())
       ON CONFLICT (run_id, step_index) DO UPDATE
         SET step_id = EXCLUDED.step_id,
             status = 'succeeded',
             input = EXCLUDED.input,
             output = EXCLUDED.output,
             error = NULL,
             started_at = now(),
             finished_at = now()
         WHERE step_executions.status NOT IN ('succeeded', 'skipped', 'cancelled')
            OR step_executions.step_id <> EXCLUDED.step_id
       RETURNING id`,
      [runId, step.id, stepIndex, JSON.stringify(step.config ?? {}), JSON.stringify(output)],
    );
    if (srows.length === 0) {
      // Already recorded: this is the resume after the wait elapsed.
      await client.query('ROLLBACK');
      return null;
    }
    await requeueJobForRun(runId, resumeAt, client, executingJob);
    await client.query('COMMIT');
    return { kind: 'waiting', resumeAt };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function runStep(
  runId: string,
  stepIndex: number,
  step: StepDefinition,
  abortAt: number | undefined,
  cancellation: Cancellation,
): Promise<unknown> {
  switch (step.type) {
    case 'http_request':
      return runHttpRequest(
        runId,
        stepIndex,
        step.id,
        (step.config ?? {}) as unknown as HttpRequestConfig,
        abortAt,
        cancellation,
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
  abortAt: number | undefined,
  cancellation: Cancellation,
): Promise<unknown> {
  const url = config.url;
  if (!url || typeof url !== 'string') {
    throw new Error(`http_request "${stepId}": config.url is required`);
  }
  // A malformed URL, method, or header can never succeed on retry, and
  // with input interpolation a webhook caller controls these values:
  // classify construction errors as plain (non-retryable) instead of
  // letting fetch throw a TypeError that burns the whole backoff ladder.
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error(`http_request "${stepId}": invalid url ${JSON.stringify(url)}`);
  }
  // Only http and https: a data: or file: URL from a payload must not
  // forge a step output, and credentials in the URL are a construction
  // error fetch would throw retryably. Both fail once, here.
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(
      `http_request "${stepId}": url scheme must be http or https, got ${JSON.stringify(parsedUrl.protocol)}`,
    );
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error(`http_request "${stepId}": url must not contain credentials`);
  }
  const method = (config.method ?? 'GET').toUpperCase();
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(method)) {
    throw new Error(`http_request "${stepId}": invalid method ${JSON.stringify(method)}`);
  }
  if (method === 'CONNECT' || method === 'TRACE' || method === 'TRACK') {
    throw new Error(`http_request "${stepId}": method ${method} is not supported`);
  }
  const headerRecord: Record<string, string> = { ...(config.headers ?? {}) };
  // Deterministic idempotency key: a retried attempt of the same step sends
  // the same key, so a receiver that honors it dedupes instead of applying
  // the request twice. This covers the crash window where the response came
  // back but the success row was never written. An author-supplied key wins.
  const hasIdempotencyKey = Object.keys(headerRecord).some(
    (k) => k.toLowerCase() === 'idempotency-key',
  );
  if (!hasIdempotencyKey) {
    headerRecord['idempotency-key'] = `${runId}:${stepIndex}`;
  }
  // fetch silently drops a "__proto__" header on the wire even when the
  // Headers object holds it, so refuse it loudly instead of sending a
  // request that is missing a header the author set.
  if (Object.keys(headerRecord).some((k) => k.toLowerCase() === '__proto__')) {
    throw new Error(`http_request "${stepId}": header name "__proto__" is not supported`);
  }
  // Build Headers from entries, not the record: record conversion drops
  // magic keys silently, entries preserve them. Construction also
  // validates names and values the way fetch would, up front.
  let headers: Headers;
  try {
    headers = new Headers(Object.entries(headerRecord));
  } catch (err) {
    throw new Error(
      `http_request "${stepId}": invalid header: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let body: string | undefined;
  if (config.body !== undefined && method !== 'GET' && method !== 'HEAD') {
    body = typeof config.body === 'string' ? config.body : JSON.stringify(config.body);
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
  }

  const started = Date.now();
  let res: Response;
  // The fetch aborts at the earliest of its own per-attempt timeout, the
  // step/run deadline (when one is set), and a run cancellation, so a hung
  // or cancelled request cannot outlive its budget. Which abort fired is
  // told apart below: cancellation by its signal, deadline by the clock.
  const fetchSignal = AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = AbortSignal.any([
    fetchSignal,
    cancellation.signal,
    ...(abortAt !== undefined
      ? [AbortSignal.timeout(Math.max(0, abortAt - Date.now()))]
      : []),
  ]);
  try {
    res = await fetch(url, {
      method,
      headers,
      body,
      signal,
    });
  } catch (err) {
    if (cancellation.cancelled()) throw new RunCancelledError(runId);
    // An abort at (or just past) the deadline is a timeout, not a network
    // error: it is never retried and it is reported as a timeout. Note the
    // reason is a TimeoutError, not an AbortError, when the abort came from
    // AbortSignal.timeout, so both names are accepted. The clock guard
    // keeps a shorter per-attempt timeout from being misread as a deadline
    // timeout: the per-attempt abort fires before the deadline.
    if (
      abortAt !== undefined &&
      err instanceof Error &&
      (err.name === 'AbortError' || err.name === 'TimeoutError') &&
      Date.now() >= abortAt - 100
    ) {
      throw new StepTimeoutError(
        `http_request "${stepId}": timed out (step timeout or run deadline)`,
      );
    }
    // No response at all: network error, DNS failure, or timeout.
    // Always retryable; StepHttpError with no status says so.
    throw new StepHttpError(
      `http_request "${stepId}": request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    if (cancellation.cancelled()) throw new RunCancelledError(runId);
    throw err;
  }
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
