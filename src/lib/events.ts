// Structured run events (phase 3, decision 9: observability).
//
// The executor records one row per interesting thing that happens to a run:
// the run starting, finishing, or failing, and each step succeeding, failing,
// being skipped, or timing out. GET /metrics aggregates this table per
// workflow. Events are observability, not execution: a failed write is
// logged and swallowed, so it can never fail a run.
import pool from './db.js';

export type RunEventType =
  | 'run_started'
  | 'run_succeeded'
  | 'run_failed'
  | 'run_cancelled'
  | 'step_succeeded'
  | 'step_failed'
  | 'step_skipped'
  | 'step_timeout';

export async function emitEvent(opts: {
  runId: string;
  workflowId: string;
  type: RunEventType;
  stepId?: string;
  stepIndex?: number;
  durationMs?: number;
  error?: string;
}): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO run_events (run_id, workflow_id, event_type, step_id, step_index, duration_ms, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        opts.runId,
        opts.workflowId,
        opts.type,
        opts.stepId ?? null,
        opts.stepIndex ?? null,
        opts.durationMs ?? null,
        opts.error ?? null,
      ],
    );
  } catch (err) {
    console.error('run_events write failed', err);
  }
}
