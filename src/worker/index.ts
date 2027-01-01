import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import pool from '../lib/db.js';
import {
  HEARTBEAT_INTERVAL_MS,
  POLL_INTERVAL_MS,
  REAPER_INTERVAL_MS,
  claimJob,
  finishJob,
  listenForJobs,
  markRunning,
  payloadRunId,
  reapExpiredJobs,
  renewLease,
} from '../lib/queue.js';
import { executeBranch, executeRun, type RunOutcome } from '../lib/executor.js';
import { startDeadLetterAlerts } from '../lib/deadLetterAlerts.js';
import { warnIfPreviousKeySet } from '../lib/secrets.js';

const workerId = `worker-${randomUUID().slice(0, 8)}`;
let draining = false;

async function execute(
  kind: string,
  payload: Record<string, unknown>,
  jobId: string,
): Promise<RunOutcome | undefined> {
  if (kind === 'workflow_run') {
    const runId = payloadRunId(payload);
    if (runId === null) {
      throw new Error('workflow_run job has a missing or malformed payload.runId');
    }
    console.log(`[${workerId}] executing run ${runId}`);
    return executeRun(runId, { jobId, workerId });
  }
  if (kind === 'branch_run') {
    const runId = payloadRunId(payload);
    const stepIndex = payload.stepIndex;
    const stepId = payload.stepId;
    const branchIndex = payload.branchIndex;
    const steps = payload.steps;
    if (
      runId === null ||
      typeof stepIndex !== 'number' ||
      typeof stepId !== 'string' ||
      typeof branchIndex !== 'number' ||
      !Array.isArray(steps)
    ) {
      throw new Error('branch_run job has an invalid payload');
    }
    console.log(
      `[${workerId}] executing branch ${branchIndex} of step "${stepId}" (run ${runId})`,
    );
    return executeBranch({ runId, stepIndex, stepId, branchIndex, steps, executingJob: { jobId, workerId } });
  }
  throw new Error(`unknown job kind: ${kind}`);
}

async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    for (;;) {
      const job = await claimJob(workerId);
      if (!job) break;
      console.log(`[${workerId}] claimed job ${job.id} (attempt ${job.attempts})`);
      if (!(await markRunning(job.id, workerId))) {
        // Lost the claim between claim and here (reaped). Not ours to run.
        console.warn(`[${workerId}] lost claim on job ${job.id} before running; skipping`);
        continue;
      }
      // Heartbeat on a timer, independent of the execution flow: it keeps
      // beating while steps run and while the retry loop sleeps in backoff.
      // If a beat finds we no longer own the job, we stop beating; the
      // reaper gave it to someone else and our finish must not clobber them.
      const heartbeat = setInterval(() => {
        renewLease(job.id, workerId).then(
          (owned) => {
            if (!owned) {
              console.warn(
                `[${workerId}] lost lease on job ${job.id}; stopping heartbeat`,
              );
              clearInterval(heartbeat);
            }
          },
          (err) => {
            // A failed beat is logged, not fatal: a transient DB blip must
            // not abort the work. The lease may expire and the job may be
            // reaped, but at-least-once execution covers that.
            console.error(`[${workerId}] heartbeat failed for job ${job.id}`, err);
          },
        );
      }, HEARTBEAT_INTERVAL_MS);
      try {
        const outcome = await execute(job.kind, job.payload, job.id);
        if (outcome?.kind === 'waiting') {
          // The executor requeued this job with a future run_at: the run
          // is paused, not done. Do not finish the job; the queue's poll
          // picks it up when it is due.
          console.log(
            `[${workerId}] job ${job.id} waiting until ${outcome.resumeAt.toISOString()}`,
          );
          continue;
        }
        if (outcome?.kind === 'cancelled') {
          // The run was cancelled: the cancel transaction already flipped
          // this job to cancelled, so finishJob usually matches nothing.
          // It still runs for the pickup-after-cancel case, where this
          // worker claimed a job whose run was already cancelled.
          await finishJob(job.id, 'cancelled', workerId);
          console.log(`[${workerId}] job ${job.id} cancelled`);
          continue;
        }
        if (await finishJob(job.id, 'succeeded', workerId)) {
          console.log(`[${workerId}] job ${job.id} succeeded`);
        } else {
          console.warn(`[${workerId}] job ${job.id} finished but lease was lost; result discarded`);
        }
      } catch (err) {
        console.error(`[${workerId}] job ${job.id} failed`, err);
        await finishJob(job.id, 'failed', workerId);
      } finally {
        clearInterval(heartbeat);
      }
    }
  } finally {
    draining = false;
  }
}

async function main(): Promise<void> {
  console.log(`[${workerId}] starting, listening for jobs`);
  warnIfPreviousKeySet(workerId);
  await listenForJobs('default', () => {
    // A failed drain (DB blip, poison job) must log, not crash the worker
    // as an unhandled rejection. The 30s poll retries the queue.
    drain().catch((err) => console.error(`[${workerId}] drain failed`, err));
  });
  // Dead-letter alerts (phase 4, item 3): POST each retired job to the
  // operator's webhook, or stay silent when no URL is configured.
  await startDeadLetterAlerts(workerId);
  // The polling fallback (phase 2, decision 7): every POLL_INTERVAL_MS each
  // worker drains the queue directly, so a missed pg_notify bell (dropped
  // LISTEN connection, or any other lost wakeup) delays pickup by at most
  // one interval instead of stalling forever. The drain() guard makes a
  // poll that lands mid-drain (or races a bell) a harmless no-op: the
  // in-flight drain's loop-until-empty already covers the new job.
  setInterval(
    () => {
      drain().catch((err) => console.error(`[${workerId}] poll drain failed`, err));
    },
    POLL_INTERVAL_MS,
  );
  // The reaper: every REAPER_INTERVAL_MS each worker tries to sweep expired
  // leases; an advisory lock elects exactly one active reaper, so this is
  // safe with any number of workers and fails over if the reaper dies.
  setInterval(() => {
    reapExpiredJobs().then(
      ({ requeued, dead, timedOut }) => {
        if (requeued.length > 0 || dead.length > 0 || timedOut.length > 0) {
          console.log(
            `[${workerId}] reaper: requeued ${requeued.length}, dead ${dead.length}, timed out ${timedOut.length}`,
          );
        }
      },
      (err) => console.error(`[${workerId}] reaper sweep failed`, err),
    );
  }, REAPER_INTERVAL_MS);
  await drain();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
