-- 007_parallel_joins.sql: parallel steps (phase 3, decision 4) need a durable
-- join barrier. One row per (run, parallel step): how many branches there
-- are, how many finished, and whether the join is still waiting. The parent
-- run polls this row; a branch finishing updates its counts atomically, so
-- the barrier is never held in worker memory.
CREATE TABLE parallel_joins (
  run_id          UUID NOT NULL REFERENCES workflow_runs(id),
  step_index      INT NOT NULL,
  step_id         TEXT NOT NULL,
  branch_count    INT NOT NULL,
  succeeded_count INT NOT NULL DEFAULT 0,
  failed_count    INT NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'waiting'
                  CHECK (status IN ('waiting', 'succeeded', 'failed')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at     TIMESTAMPTZ,
  PRIMARY KEY (run_id, step_index)
);
