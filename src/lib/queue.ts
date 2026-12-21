import pool, { retryOnDeadlock } from './db.js';

/**
 * Lease heartbeats (phase 2, decision 3).
 *
 * A claimed job carries a lease: `lease_expires_at`. While a worker owns a
 * job it must keep proving it is alive by renewing the lease; if the worker
 * dies, the lease goes stale and the reaper (decision 4) can hand the job
 * to someone else.
 *
 * Timing: the worker heartbeats every HEARTBEAT_INTERVAL_MS and each beat
 * extends the lease by LEASE_TTL_SECONDS. The 1:3 ratio means two missed
 * beats in a row (a slow DB, a GC pause) still do not expire the lease, so
 * a live worker is not mistaken for a dead one.
 */
export const LEASE_TTL_SECONDS = 30;
export const HEARTBEAT_INTERVAL_MS = 10_000;
/**
 * How often each worker attempts a reap sweep. Paired with the 30s lease:
 * a dead worker is noticed within about a minute. Only one worker actually
 * reaps at a time (advisory lock below); the rest no-op.
 */
export const REAPER_INTERVAL_MS = 30_000;
/**
 * How often each worker polls the queue directly, even without a bell
 * (phase 2, decision 7: polling fallback for missed notifications).
 *
 * Bells are fire-and-forget: Postgres delivers pg_notify only to
 * currently-connected LISTENers. If the worker's listen connection drops
 * (network blip, DB restart), every bell after that is silently lost and
 * the worker would sleep with queued jobs piling up. The poll bounds that
 * damage: at worst a missed bell delays pickup by one interval, and a
 * permanently dead LISTEN connection heals itself without reconnect logic.
 * The hot path stays instant via bells; this is purely the safety net, so
 * it shares the reaper's 30s cadence. Each idle poll is one cheap indexed
 * claim attempt.
 */
export const POLL_INTERVAL_MS = 30_000;
/** Advisory-lock key electing the single active reaper. Any fixed bigint works. */
export const REAPER_ADVISORY_LOCK = 20261004;

export interface Job {
  id: string;
  queue: string;
  kind: string;
  payload: Record<string, unknown>;
  status: string;
  attempts: number;
  max_attempts: number;
  run_at: string;
  claimed_by: string | null;
}

export async function enqueueJob(opts: {
  kind: string;
  payload: Record<string, unknown>;
  queue?: string;
  runAt?: Date;
  maxAttempts?: number;
}): Promise<string> {
  const queue = opts.queue ?? 'default';
  const { rows } = await pool.query(
    `INSERT INTO jobs (queue, kind, payload, run_at, max_attempts)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [queue, opts.kind, opts.payload, opts.runAt ?? new Date(), opts.maxAttempts ?? 3],
  );
  const id = rows[0].id as string;
  await pool.query(`SELECT pg_notify('jobs', $1)`, [queue]);
  return id;
}

/**
 * Claim the oldest due queued job (phase 3, decision 8: concurrency limits).
 *
 * A workflow may cap its concurrent runs with maxConcurrentRuns in its
 * definition. The cap is checked here, at claim time, by counting the
 * workflow's other runs with status 'running': when the count is at the
 * cap, the job stays queued and the next candidate is tried, so a blocked
 * workflow never head-of-line blocks other workflows and nothing is
 * dropped. The check and the claim are one transaction, serialized per
 * workflow by an advisory lock on the workflow id, so two workers racing
 * to claim the last free slot cannot both pass the count.
 *
 * Branch jobs are never gated: they belong to a run that is already
 * counted, and gating them would stall the parallel join.
 */
export async function claimJob(workerId: string, queue = 'default'): Promise<Job | null> {
  const skipped: string[] = [];
  for (let attempt = 0; attempt < 20; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT id, kind, payload FROM jobs
         WHERE status = 'queued'
           AND queue = $1
           AND run_at <= now()
           AND NOT (id = ANY($2::uuid[]))
         ORDER BY run_at, id
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        [queue, skipped],
      );
      if (rows.length === 0) {
        await client.query('ROLLBACK');
        return null;
      }
      const job = rows[0] as { id: string; kind: string; payload: Record<string, unknown> };
      if (job.kind === 'workflow_run') {
        const runId = payloadRunId(job.payload);
        if (runId !== null) {
          const { rows: rrows } = await client.query(
            `SELECT r.workflow_id, w.definition->>'maxConcurrentRuns' AS max_concurrent
             FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id
             WHERE r.id = $1`,
            [runId],
          );
          const maxConcurrent =
            rrows[0]?.max_concurrent === null || rrows[0]?.max_concurrent === undefined
              ? null
              : parseInt(rrows[0].max_concurrent as string, 10);
          if (maxConcurrent !== null && !Number.isNaN(maxConcurrent)) {
            await client.query(
              `SELECT pg_advisory_xact_lock(hashtext($1::text))`,
              [rrows[0].workflow_id as string],
            );
            // Count the workflow's OTHER runs that are actually executing
            // right now: a run counts only while one of its jobs (its own
            // job, or a branch job during a parallel join) is claimed or
            // running. Counting by run status alone deadlocks: a run is
            // 'running' from creation, so two queued runs would each count
            // the other against the limit and neither could ever be claimed.
            // A merely queued run (waiting for a slot, or parked on a wait
            // step) holds no slot, which is the point of the limit: it caps
            // runs consuming workers, not runs that exist.
            const { rows: crows } = await client.query(
              `SELECT COUNT(*) AS n FROM workflow_runs r2
               WHERE r2.workflow_id = $1
                 AND r2.status = 'running'
                 AND r2.id <> $2
                 AND EXISTS (
                   SELECT 1 FROM jobs j
                   WHERE CASE
                           WHEN j.payload->>'runId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                           THEN (j.payload->>'runId')::uuid
                         END = r2.id
                     AND j.status IN ('claimed', 'running')
                 )`,
              [rrows[0].workflow_id as string, runId],
            );
            if (parseInt(crows[0].n as string, 10) >= maxConcurrent) {
              skipped.push(job.id);
              await client.query('ROLLBACK');
              continue;
            }
          }
        }
      }
      const { rows: crows } = await client.query(
        `UPDATE jobs
         SET status = 'claimed',
             claimed_by = $1,
             claimed_at = now(),
             lease_expires_at = now() + make_interval(secs => $2),
             attempts = CASE WHEN attempts < 2147483647 THEN attempts + 1 ELSE attempts END,
             updated_at = now()
         WHERE id = $3
         RETURNING *`,
        [workerId, LEASE_TTL_SECONDS, job.id],
      );
      await client.query('COMMIT');
      return (crows[0] as Job | undefined) ?? null;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  return null;
}

export async function markRunning(id: string, workerId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE jobs SET status = 'running', updated_at = now()
     WHERE id = $1 AND claimed_by = $2 AND status = 'claimed'`,
    [id, workerId],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Renew the lease on a job we own. Returns false when the job is no longer
 * ours (it was reaped, or finished): the caller must stop heartbeating and
 * must not touch the job again. A zombie worker that lost its job cannot
 * resurrect the lease.
 */
export async function renewLease(jobId: string, workerId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE jobs
     SET lease_expires_at = now() + make_interval(secs => $3),
         updated_at = now()
     WHERE id = $1
       AND claimed_by = $2
       AND status IN ('claimed', 'running')`,
    [jobId, workerId, LEASE_TTL_SECONDS],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Finish a job we own. Conditional on ownership for the same reason as
 * renewLease: a zombie worker whose job was reaped must not overwrite the
 * new owner's result. The surviving execution (resumed from the step
 * ledger, per decisions 1-2) is the one that counts.
 * Returns true when the job was actually finished by this worker.
 */
export async function finishJob(
  id: string,
  status: 'succeeded' | 'failed' | 'cancelled',
  workerId: string,
): Promise<boolean> {
  const { rows } = await pool.query(
    `UPDATE jobs SET status = $2, lease_expires_at = NULL, updated_at = now()
     WHERE id = $1 AND claimed_by = $3 AND status IN ('claimed', 'running')
     RETURNING queue`,
    [id, status, workerId],
  );
  if ((rows.length ?? 0) === 0) return false;
  // A finished job may have freed a concurrency slot (phase 3, decision 8):
  // ring the bell so workers re-check the queue at once instead of waiting
  // for the next 30s poll. The bell is cheap and idempotent; a worker that
  // finds nothing queued simply claims nothing.
  await pool.query(`SELECT pg_notify('jobs', $1)`, [rows[0].queue as string]);
  return true;
}

export type ReplayResult =
  | { ok: true; jobId: string; queue: string }
  | { ok: false; reason: 'not_found' | 'not_dead' | 'run_cancelled' };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The run id a job payload points at, or null when it carries none. A
 * malformed runId (not a UUID) is treated as no run everywhere a payload
 * is read (claim, reaper, replay, alerts): one poison payload must not
 * throw a Postgres cast error that crashes a worker, rolls back a reap
 * sweep, or blocks a whole batch replay.
 */
export function payloadRunId(payload: unknown): string | null {
  const runId = (payload as Record<string, unknown> | null)?.runId;
  return typeof runId === 'string' && UUID_RE.test(runId) ? runId : null;
}

/**
 * Dead-letter replay (phase 2, decision 5).
 *
 * A human has looked at a dead job, fixed whatever killed it, and wants it
 * to try again. The job goes back to 'queued' with fresh budgets: job
 * attempts reset to 0 and replay_count bumped, so this intervention is on
 * the record. The run goes back to 'running' and failed step receipts get
 * their attempt counters reset, but the ledger rows themselves are kept:
 * the new execution resumes from the ledger (succeeded steps are still
 * skipped) instead of restarting from zero.
 *
 * Only one replay wins: the UPDATE requires status='dead', so two racing
 * replays cannot double-queue the job. The replay also clears alerted_at,
 * so if the job dies again the operator is alerted again: a replayed death
 * is a new death.
 */
export async function replayDeadJob(jobId: string): Promise<ReplayResult> {
  return retryOnDeadlock(() => replayDeadJobOnce(jobId));
}

async function replayDeadJobOnce(jobId: string): Promise<ReplayResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: existing } = await client.query(
      `SELECT status, payload FROM jobs WHERE id = $1 FOR UPDATE`,
      [jobId],
    );
    if (existing.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'not_found' };
    }
    if (existing[0].status !== 'dead') {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'not_dead' };
    }
    const existingRunId = payloadRunId(existing[0].payload);
    if (existingRunId !== null) {
      // Lock the run row: a cancel racing this replay either commits
      // first (seen here as cancelled, replay refused) or waits for this
      // transaction, so a job can never be queued for a cancelled run.
      const { rows: rrows } = await client.query(
        `SELECT status FROM workflow_runs WHERE id = $1 FOR UPDATE`,
        [existingRunId],
      );
      if (rrows[0]?.status === 'cancelled') {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'run_cancelled' };
      }
    }
    const { rows } = await client.query(
      `UPDATE jobs
       SET status = 'queued',
           attempts = 0,
           claimed_by = NULL,
           claimed_at = NULL,
           lease_expires_at = NULL,
           alerted_at = NULL,
           run_at = now(),
           replay_count = CASE WHEN replay_count < 2147483647 THEN replay_count + 1 ELSE replay_count END,
           updated_at = now()
       WHERE id = $1 AND status = 'dead'
       RETURNING id, queue, payload`,
      [jobId],
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'not_dead' };
    }
    const job = rows[0];
    const runId = payloadRunId(job.payload);
    if (runId !== null) {
      await client.query(
        `UPDATE workflow_runs SET status = 'running', finished_at = NULL
         WHERE id = $1 AND status = 'failed'`,
        [runId],
      );
      await client.query(
        `UPDATE step_executions SET attempt = 0
         WHERE run_id = $1 AND status NOT IN ('succeeded', 'cancelled')`,
        [runId],
      );
    }
    // Notify inside the transaction: Postgres delivers it on commit, so
    // the bell can neither fire for a rolled-back replay nor be lost to a
    // connection drop between commit and notify.
    await client.query(`SELECT pg_notify('jobs', $1)`, [job.queue as string]);
    await client.query('COMMIT');
    return { ok: true, jobId: job.id as string, queue: job.queue as string };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export interface BatchReplayResult {
  jobIds: string[];
  remaining: number;
}

/**
 * Dead-letter group identity (phase 4, items 18 and 19): a group is
 * one workflow plus one last error. The key is a SHA-256 of the
 * workflow id and the exact error text, length-prefixed so null,
 * empty, and separator-carrying errors can never collide in the
 * encoding. Hashing in SQL keeps one definition of group identity
 * for the grouping query, the expand filter, and group replay, so
 * they cannot drift. The error itself cannot ride in a query string:
 * it can be long, null, or full of characters a URL would mangle,
 * and the workflow can be absent (a poison payload).
 */
export function deadGroupKeySql(workflowId: string, lastError: string): string {
  return `encode(sha256(convert_to(
    'W' || coalesce(${workflowId}::text, '-') ||
    '|E' || CASE WHEN ${lastError} IS NULL THEN 'N'
                 ELSE 'S' || octet_length(${lastError}) || ':' || ${lastError} END,
    'UTF8')), 'hex')`;
}

// The joins that put a job in its group: the run its payload names
// (a non-UUID runId joins to nothing, the poison rule) and that
// run's newest step error, finished_at descending with nulls last,
// then step_index descending. Migration 019 indexes exactly this
// order. Shared by the grouping and expand queries in the API and
// by group replay below.
export const JOB_GROUP_JOINS = `
  LEFT JOIN workflow_runs r ON r.id = CASE
          WHEN j.payload->>'runId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          THEN (j.payload->>'runId')::uuid
        END
  LEFT JOIN LATERAL (
    SELECT se.error FROM step_executions se
    WHERE se.run_id = r.id
      AND se.error IS NOT NULL
    ORDER BY se.finished_at DESC NULLS LAST, se.step_index DESC
    LIMIT 1
  ) le ON true`;

/**
 * Batch dead-letter replay (phase 4, item 4).
 *
 * The single-job replay above is the right tool for one poison job. It is
 * the wrong tool after an outage, when a fixed downstream leaves a pile of
 * dead jobs and the operator would otherwise click Replay once per job.
 * This replays up to `limit` dead jobs, oldest first, in one transaction,
 * with exactly the single replay's semantics per job: fresh job and step
 * budgets, replay_count bumped, alerted_at cleared, runs flipped back to
 * running, succeeded step receipts kept so execution resumes.
 *
 * The batch is bounded on purpose: replaying an unbounded pile at once
 * would stampede the downstream that just recovered. The caller gets the
 * replayed ids and how many dead jobs remain, so draining a big pile is a
 * loop the operator controls, one bounded batch at a time.
 *
 * Concurrency: the pick is `FOR UPDATE SKIP LOCKED`, so two batch replays
 * (or a batch racing a single replay) partition the pile instead of
 * double-queueing a job or blocking on each other. A job another replay
 * holds is simply left for the next batch, and shows up in `remaining`.
 *
 * An optional workflowId narrows the pile to one workflow (phase 4,
 * item 7): after one downstream recovers, its workflow's dead jobs replay
 * without touching another workflow's, whose cause may not be fixed yet.
 * Jobs carry no workflow column; the payload's runId joins to the run,
 * and the run names its workflow. Branch jobs carry the parent runId,
 * so a workflow's dead branches replay with it. A payload whose runId
 * is not a UUID belongs to no workflow and is never picked by a filtered
 * batch, the same poison-payload rule as everywhere else. The match
 * compares run ids as lowercased text instead of casting the payload
 * value to uuid: no cast can throw on a poison payload, an uppercase
 * runId still matches, and the planner hashes the workflow's run ids
 * instead of regex-checking every dead job in the pile. `remaining`
 * counts only the filtered pile, so a drain loop scoped to one workflow
 * terminates on its own pile, not on everybody else's.
 *
 * A group key narrows the pile further (phase 4, item 19): one
 * workflow plus one last error, the group GET /jobs/groups issued.
 * After grouping showed the pile is a handful of distinct failures,
 * replaying all of it because one downstream recovered would burn
 * retry budgets on failures whose cause is still broken. The pick
 * and the remaining count evaluate the same group identity the
 * grouping query does, so what the operator saw is what replays: a
 * job whose newest error moved it to another group since the key was
 * issued is not swept up by the old key. Group and workflowId
 * combine like they do on GET /jobs; a mismatching pair is an empty
 * pile. The group scope joins every dead job to its run and last
 * error before the limit applies, the same cost the grouping query
 * already pays per tick, bounded by the batch size on the way out.
 */
export async function replayDeadJobs(
  limit: number,
  workflowId: string | null = null,
  groupKey: string | null = null,
): Promise<BatchReplayResult> {
  return retryOnDeadlock(() => replayDeadJobsOnce(limit, workflowId, groupKey));
}

async function replayDeadJobsOnce(
  limit: number,
  workflowId: string | null = null,
  groupKey: string | null = null,
): Promise<BatchReplayResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: pickedAll } = await client.query(
      `SELECT j.id, j.payload FROM jobs j
       ${groupKey === null ? '' : JOB_GROUP_JOINS}
       WHERE j.status = 'dead'
         AND coalesce(lower(j.payload->>'runId'), '') NOT IN (
           SELECT r.id::text FROM workflow_runs r WHERE r.status = 'cancelled'
         )
         AND ($2::uuid IS NULL OR lower(j.payload->>'runId') IN (
           SELECT r.id::text FROM workflow_runs r WHERE r.workflow_id = $2::uuid
         ))
         ${groupKey === null ? '' : `AND ${deadGroupKeySql('r.workflow_id', 'le.error')} = $3`}
       ORDER BY j.updated_at ASC, j.id ASC
       LIMIT $1
       FOR UPDATE OF j SKIP LOCKED`,
      groupKey === null ? [limit, workflowId] : [limit, workflowId, groupKey],
    );
    // Lock every picked job's run row before deciding (see single
    // replay): the pick's cancelled-run exclusion is a snapshot, and a
    // cancel committing after it must not leave a queued job behind.
    // Jobs whose run was cancelled in that window stay dead; the
    // remaining count below already excludes cancelled runs, so the
    // drain still terminates on its own pile.
    const pickedRunIds = [
      ...new Set(
        pickedAll
          .map((r) => payloadRunId(r.payload))
          .filter((id): id is string => id !== null),
      ),
    ];
    const cancelledRunIds = new Set<string>();
    if (pickedRunIds.length > 0) {
      const { rows: locked } = await client.query(
        `SELECT id, status FROM workflow_runs WHERE id = ANY($1::uuid[]) FOR UPDATE`,
        [pickedRunIds],
      );
      for (const r of locked) {
        if (r.status === 'cancelled') cancelledRunIds.add((r.id as string).toLowerCase());
      }
    }
    const picked = pickedAll.filter((r) => {
      const rid = payloadRunId(r.payload);
      return rid === null || !cancelledRunIds.has(rid.toLowerCase());
    });
    const pickedIds = picked.map((r) => r.id as string);
    const { rows } =
      pickedIds.length === 0
        ? { rows: [] as Record<string, unknown>[] }
        : await client.query(
            `UPDATE jobs
             SET status = 'queued',
                 attempts = 0,
                 claimed_by = NULL,
                 claimed_at = NULL,
                 lease_expires_at = NULL,
                 alerted_at = NULL,
                 run_at = now(),
                 replay_count = CASE WHEN replay_count < 2147483647 THEN replay_count + 1 ELSE replay_count END,
                 updated_at = now()
             WHERE id = ANY($1::uuid[])
             RETURNING id, queue, payload`,
            [pickedIds],
          );
    const runIds = [
      ...new Set(
        rows
          .map((r) => payloadRunId(r.payload))
          .filter((id): id is string => id !== null),
      ),
    ];
    if (runIds.length > 0) {
      await client.query(
        `UPDATE workflow_runs SET status = 'running', finished_at = NULL
         WHERE id = ANY($1::uuid[]) AND status = 'failed'`,
        [runIds],
      );
      await client.query(
        `UPDATE step_executions SET attempt = 0
         WHERE run_id = ANY($1::uuid[]) AND status NOT IN ('succeeded', 'cancelled')`,
        [runIds],
      );
    }
    const { rows: rem } = await client.query(
      `SELECT COUNT(*) AS n FROM jobs j
       ${groupKey === null ? '' : JOB_GROUP_JOINS}
       WHERE j.status = 'dead'
         AND coalesce(lower(j.payload->>'runId'), '') NOT IN (
           SELECT r.id::text FROM workflow_runs r WHERE r.status = 'cancelled'
         )
         AND ($1::uuid IS NULL OR lower(j.payload->>'runId') IN (
           SELECT r.id::text FROM workflow_runs r WHERE r.workflow_id = $1::uuid
         ))
         ${groupKey === null ? '' : `AND ${deadGroupKeySql('r.workflow_id', 'le.error')} = $2`}`,
      groupKey === null ? [workflowId] : [workflowId, groupKey],
    );
    // Notify inside the transaction, delivered on commit (see single replay).
    const queues = [...new Set(rows.map((r) => r.queue as string))];
    for (const qn of queues) {
      await client.query(`SELECT pg_notify('jobs', $1)`, [qn]);
    }
    await client.query('COMMIT');
    return {
      jobIds: pickedIds,
      remaining: parseInt(rem[0].n as string, 10),
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Hold a dedicated connection and call onJob whenever a job is enqueued. */
export async function listenForJobs(queue: string, onJob: () => void): Promise<void> {
  const client = await pool.connect();
  client.on('notification', (msg) => {
    if (msg.channel === 'jobs' && msg.payload === queue) {
      onJob();
    }
  });
  client.on('error', (err) => {
    console.error('[queue] listen connection error', err);
  });
  await client.query('LISTEN jobs');
  // Intentionally not released: this connection stays subscribed.
}

export interface ReapResult {
  requeued: string[];
  dead: string[];
  queuesNotified: string[];
  timedOut: string[];
}

/**
 * The expired-lease reaper: automatic crash recovery (phase 2, decision 4).
 *
 * Finds jobs stuck in 'claimed'/'running' whose lease expired (their worker
 * died or partitioned without a heartbeat) and:
 * - requeues the unlucky ones (deliveries remain): back to 'queued' with a
 *   clean slate, then rings the bell so idle workers wake up;
 * - retires the cursed ones (attempts exhausted): 'dead'. A dead
 *   workflow_run job also fails its run, since that run will never execute
 *   again. (What 'dead' means beyond this, alerting, inspection, is
 *   decision 5, dead-letter behavior.)
 *
 * Two budgets, two timescales: step retries (decision 2) handle transient
 * API failures seconds apart; job attempts here count *deliveries* and
 * handle dead workers about a minute apart. A poison job, one whose run
 * fails deterministically, burns deliveries until attempts >= max_attempts
 * and then stops: the reaper never loops forever.
 *
 * Only one reaper runs at a time across all workers, elected with a Postgres
 * advisory lock on a dedicated connection (session locks live on the
 * connection, so pool.query must not be used here). If the elected worker
 * crashes mid-reap, the lock dies with its connection and another worker
 * takes over on the next sweep. Reaping itself is idempotent, so even two
 * reapers racing would converge on the same outcome.
 */
export async function reapExpiredJobs(): Promise<ReapResult> {
  const empty: ReapResult = { requeued: [], dead: [], queuesNotified: [], timedOut: [] };
  const client = await pool.connect();
  try {
    const { rows: lrows } = await client.query(
      `SELECT pg_try_advisory_lock($1) AS held`,
      [REAPER_ADVISORY_LOCK],
    );
    if (!lrows[0].held) return empty; // another worker is reaping
    try {
      await client.query('BEGIN');
      // Run deadlines (phase 3, decision 6) are enforced first, before the
      // lease logic below: a job past its run's deadline fails outright
      // instead of being requeued, and its running step is recorded failed
      // with the timeout reason. The executor normally catches this itself;
      // the reaper is the backstop for a stuck worker.
      const { rows: to } = await client.query(
        `UPDATE jobs j
         SET status = 'failed',
             claimed_by = NULL,
             claimed_at = NULL,
             lease_expires_at = NULL,
             updated_at = now()
         WHERE j.status IN ('claimed', 'running')
           AND EXISTS (
             SELECT 1 FROM workflow_runs r
             WHERE r.id = CASE
                     WHEN j.payload->>'runId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                     THEN (j.payload->>'runId')::uuid
                   END
               AND r.deadline_at IS NOT NULL
               AND r.deadline_at < now()
               AND r.status = 'running'
           )
         RETURNING j.id, j.payload`,
      );
      for (const j of to) {
        const runId = payloadRunId(j.payload);
        if (runId !== null) {
          await client.query(
            `UPDATE workflow_runs SET status = 'failed', finished_at = now()
             WHERE id = $1 AND status = 'running'`,
            [runId],
          );
          await client.query(
            `UPDATE step_executions
             SET status = 'failed', error = 'run deadline exceeded (timeout)', finished_at = now()
             WHERE run_id = $1 AND status = 'running'`,
            [runId],
          );
        }
      }
      const { rows: rq } = await client.query(
        `UPDATE jobs
         SET status = 'queued',
             claimed_by = NULL,
             claimed_at = NULL,
             lease_expires_at = NULL,
             updated_at = now()
         WHERE status IN ('claimed', 'running')
           AND lease_expires_at < now()
           AND attempts < max_attempts
         RETURNING id, queue`,
      );
      const { rows: dd } = await client.query(
        `UPDATE jobs
         SET status = 'dead',
             claimed_by = NULL,
             claimed_at = NULL,
             lease_expires_at = NULL,
             updated_at = now()
         WHERE status IN ('claimed', 'running')
           AND lease_expires_at < now()
           AND attempts >= max_attempts
         RETURNING id, queue, payload`,
      );
      for (const j of dd) {
        const runId = payloadRunId(j.payload);
        if (runId !== null) {
          await client.query(
            `UPDATE workflow_runs SET status = 'failed', finished_at = now()
             WHERE id = $1 AND status = 'running'`,
            [runId],
          );
        }
      }
      const queues = [...new Set(rq.map((r) => r.queue as string))];
      for (const qn of queues) {
        await client.query(`SELECT pg_notify('jobs', $1)`, [qn]);
      }
      // Alerting hook: anyone who wants to know when work dies (a Slack
      // bot, a pager) LISTENs on 'dead_letters'. The worker's dead-letter
      // alerts module (phase 4, item 3) subscribes and POSTs each retired
      // job to CONDUIT_DEAD_LETTER_WEBHOOK_URL when it is configured.
      for (const d of dd) {
        await client.query(`SELECT pg_notify('dead_letters', $1)`, [d.id as string]);
      }
      // Bells rung inside the transaction are delivered on commit.
      await client.query('COMMIT');
      return {
        requeued: rq.map((r) => r.id as string),
        dead: dd.map((d) => d.id as string),
        queuesNotified: queues,
        timedOut: to.map((t) => t.id as string),
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      await client.query(`SELECT pg_advisory_unlock($1)`, [REAPER_ADVISORY_LOCK]);
    }
  } finally {
    client.release();
  }
}
