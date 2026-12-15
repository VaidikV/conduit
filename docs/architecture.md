# Architecture

This is where the system design lives. Every significant decision gets written up here: the options, the trade-off, what we chose, and why.

## Open questions

- ~~How do the scheduler, workers, and API server communicate?~~ Decided: ADR-001, Postgres as the queue.
- ~~What does a workflow definition look like? (JSON schema, versioned.)~~ Decided: ADR-002, versioned JSON, linear steps.
- ~~What is the execution model for a single step? (At-least-once delivery, idempotency keys. v1 has no retries; a failed step fails the run.)~~ Decided: ADR-003, selective retry with exponential backoff.
- How are credentials encrypted, and where does the key live?
- ~~Postgres schema: workflows, executions, steps. What is the minimal schema that survives phase 2?~~ Decided: ADR-002, `workflow_runs` + `step_executions`.

## Decisions

### ADR-001: Postgres as the job queue (2026-09-23)

**Context.** Three process types must coordinate: the API server (manual and webhook-triggered runs), the scheduler (cron-due runs), and a pool of workers. Jobs must be claimed exactly once, and no job may vanish if a worker dies mid-run.

**Options considered.**

1. Redis as the queue (BullMQ-style). Fast and proven, it is what n8n uses. But Redis is memory-first, so crash recovery needs extra machinery (stalled-job detection, visibility timeouts), and it is a second database to operate from day one.
2. Redis Streams. A persistent log with consumer groups; the pending-entries list natively tracks claimed-but-unfinished jobs. Elegant, more to learn, more to operate.
3. Postgres with `SKIP LOCKED` + `LISTEN/NOTIFY`. Jobs in a table, claimed transactionally, notifications as a wake-up call.

**Decision.** Option 3. One database done deeply beats two done shallowly, and the durability story is the easiest to reason about: claiming a job and updating its state happen in one transaction. Redis gets added later, when we can articulate what hurts without it. That migration is itself a lesson.

**Consequences.** Workers poll with `FOR UPDATE SKIP LOCKED` and subscribe to `LISTEN` for wake-ups. The reaper (phase 2) re-queues jobs whose lease expired. Throughput ceiling is lower than Redis, which is fine at our scale and becomes a measurable future decision.

**Schema sketch (jobs table).**

```sql
CREATE TABLE jobs (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  queue            TEXT NOT NULL DEFAULT 'default',
  kind             TEXT NOT NULL,          -- 'workflow_run', 'step', ...
  payload          JSONB NOT NULL,         -- workflow id, trigger data
  status           TEXT NOT NULL DEFAULT 'queued'
                   CHECK (status IN ('queued','claimed','running','succeeded','failed','dead')),
  attempts         INT NOT NULL DEFAULT 0,
  max_attempts     INT NOT NULL DEFAULT 3,
  run_at           TIMESTAMPTZ NOT NULL DEFAULT now(),  -- not before this (delays, backoff)
  claimed_by       TEXT,                   -- worker id
  claimed_at       TIMESTAMPTZ,
  lease_expires_at TIMESTAMPTZ,            -- heartbeat deadline; reaper re-queues expired leases
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX jobs_claim_idx ON jobs (queue, run_at, id)
  WHERE status = 'queued';
```

**Claim query (one worker, one job, no double-claims).**

```sql
UPDATE jobs
SET status = 'claimed',
    claimed_by = $1,
    claimed_at = now(),
    lease_expires_at = now() + interval '30 seconds',
    attempts = attempts + 1,
    updated_at = now()
WHERE id = (
  SELECT id FROM jobs
  WHERE status = 'queued'
    AND run_at <= now()
  ORDER BY run_at, id
  LIMIT 1
  FOR UPDATE SKIP LOCKED
)
RETURNING *;
```

**Wake-up.** After enqueue: `SELECT pg_notify('jobs', '<queue>')`. Workers `LISTEN`, then run the claim query instead of polling blind.

### ADR-002: Workflow definitions and the run model (2026-09-24)

**Context.** The queue moves jobs, but nothing defines what a chore *is*, and nothing durable records what happened when one ran. We need a workflow definition format and an execution record model before the worker can do real work.

**Options considered.**

1. Steps as separate jobs. Each step becomes its own queue job; the worker chains them. Fine-grained retries and parallelism fall out naturally. But it doubles the queue machinery on day one and makes "the run" a scattered concept.
2. Steps inline in one job. The worker loads the definition and runs steps sequentially in-process. Simpler; the run is one unit. Parallelism and per-step retry become later problems.
3. Step executions as a JSONB array on the run row vs. a `step_executions` table. The array is fewer tables; the table is queryable ("show me step 2 of run X") and index-friendly.

**Decision.** Option 2 with a `step_executions` table.

- Definitions are versioned JSON: `{ version: 1, trigger, steps: [...] }`. v1 supports linear steps only, no branching or loops. The `version` field lets future code distinguish old recipes from new ones instead of guessing.
- Node types v1: `http_request` only. Trigger types: `cron`, `manual` (`webhook` reserved).
- `workflow_runs`: one row per execution (trigger, status, timestamps). `step_executions`: one row per step per run (input, output, error, timestamps).
- The jobs table stays the *delivery mechanism*; runs are the *durable record*. A job says "do this"; a run says "this happened". Jobs get cleaned up; runs are the audit log. This separation also anticipates fan-out later (one run, many jobs).
- `scheduleRun` creates the run row and enqueues its job in a single transaction, then notifies. No orphan runs, no orphan jobs.
- Failure semantics v1: the first failing step stops the run and marks it `failed`. No retries, no backoff. A non-2xx HTTP status counts as a step failure. `executeRun` refuses to re-execute a finished run.

**Consequences.** The executor is deliberately sequential and strict. Retries, backoff, dead-lettering, idempotency keys, and parallel steps are all open phase-2 work, and each will be its own ADR. The worker no longer simulates: unknown job kinds fail loudly instead of pretending.

### ADR-003: Retry policy and exponential backoff (2026-10-01)

**Context.** A step that fails on the first try is often hitting a transient problem: the API had a bad moment, the network hiccuped, the request timed out. Failing the whole run immediately wastes the work already done and forces a human to re-run. But retrying blindly is also wrong: retrying a `400 Bad Request` is retrying a request that will never succeed, and hammering a struggling server with immediate retries makes the outage worse.

**Options considered.**

1. No retries (v1 behavior). Simple, but every transient blip becomes a failed run and a human re-run.
2. Retry everything, fixed waits (n8n's shape: up to 5 tries, fixed interval). Simple, but retries permanent failures pointlessly and fixed waits punish a recovering server.
3. Selective retry with exponential backoff (chosen). Retry only failures that could plausibly succeed later; wait longer between each attempt; honor the server's explicit `Retry-After`.

**Decision.**

- Retryable: network errors, timeouts, and HTTP 408, 429, 500, 502, 503, 504. These are "the server is having a bad moment" failures.
- Not retryable: every other 4xx (400, 401, 403, 404, 422, ...) and programmer errors like a missing URL. These are "wrong number" failures; the identical request will fail identically.
- Waits grow exponentially: 1s, 2s, 4s, 8s, ... capped at 30s, plus up to 1s of random jitter so many clients do not retry in lockstep (thundering herd).
- A `429` honors the `Retry-After` header (delta-seconds or HTTP date), taking the longer of the backoff and the header, capped at 60s so one header cannot wedge a worker.
- Budget: 5 total attempts per step by default; the author can set `config.retry.maxAttempts` per step, validated to 1-10.
- The retry loop lives in the executor and sleeps between attempts. The worker holds the job during backoff. This is the simple correct choice while waits are seconds long; when a delayed-job mechanism exists, long waits can move to re-queued jobs instead.
- The attempt counter comes from the ledger row (`RETURNING attempt`), not a loop variable, so a worker that crashes mid-backoff resumes with the same remaining budget. The failed attempt is recorded before each sleep, so resume finds a `failed` row and re-claims it.
- Retries of a step send the identical idempotency key (`<run_id>:<step_index>`), so a retry that follows a lost response cannot double-apply on a cooperating receiver.
- A step that exhausts its budget (or hits a non-retryable failure) fails the run, as before.

**Consequences.** Runs now survive transient failures without human intervention, at the cost of a worker sleeping through backoff (worst case about 15s of waits per step at defaults, ~2.5 minutes at the 10-attempt ceiling). Retry storms are bounded by the per-step budget and the jitter. What happens *after* the budget is exhausted (dead-lettering, alerting) is still open phase-2 work.

### ADR-004: Worker lease heartbeats (2026-10-03)

**Context.** A claimed job carries `lease_expires_at`, but nothing renewed it: a worker that died mid-run left its job in `running` with a dead lease forever, and nothing re-queued it. The resume machinery (ADR-003 and the entry-04 ledger) only helps if something re-runs the job.

**Decision.**

- While a worker owns a job it renews the lease every 10 seconds; each renewal extends it by 30 seconds. The 1:3 ratio tolerates one or two missed beats (slow DB, GC pause) without mistaking a live worker for a dead one.
- The heartbeat runs on a timer independent of the execution flow, so it keeps beating while steps run and through retry-backoff sleeps. A sleeping worker must not look dead.
- Every lease mutation is conditional on ownership (`claimed_by = workerId`): `renewLease`, `markRunning`, and `finishJob` all no-op when the job is no longer ours. A partitioned ("zombie") worker whose job was reaped cannot resurrect the lease, and its late finish cannot overwrite the new owner's result; the discarded result is logged.
- A heartbeat that throws (transient DB blip) is logged, not fatal. The lease may expire and the job may be reaped, but at-least-once execution covers that.

**Consequences.** Death is now detectable: a stale `lease_expires_at` means the worker is gone or partitioned. Acting on it (re-queueing) is the reaper, still open. Heartbeats plus a reaper can cause two workers to run one job; that is safe because of the earlier decisions, at-least-once resume from the step ledger and idempotent retries, which is why this decision comes after them. Each heartbeat is one cheap indexed UPDATE per job per 10 seconds; at Conduit's scale that is negligible.

### ADR-005: Expired-job reaper and automatic crash recovery (2026-10-04)

**Context.** Heartbeats (ADR-004) made worker death detectable via stale `lease_expires_at`, but nothing acted on it: crashed jobs sat in `running` forever.

**Decision.**

- Every worker attempts a reap sweep every 30 seconds; a Postgres advisory lock elects exactly one active reaper. No extra process to deploy; if the elected worker dies mid-sweep the lock dies with its connection and another worker takes over. The lock lives on a dedicated connection because session locks are per-connection.
- Each sweep, in one transaction: jobs in `claimed`/`running` with `lease_expires_at < now()` and `attempts < max_attempts` go back to `queued` with claim fields cleared; those with `attempts >= max_attempts` go to `dead`, and their still-`running` workflow runs are marked `failed`. After commit, `pg_notify` per affected queue wakes idle workers.
- Requeue is immediate (`run_at` already past); duplicates from a partitioned-then-healed worker are safe by the earlier decisions (ledger resume, idempotent retries).
- A partial index on `lease_expires_at` for live jobs keeps the sweep cheap.

**Options considered.** A dedicated reaper process (cleaner separation, but another deployment unit for a 30-second query); reaping inside every worker without a lock (idempotent outcome, but N duplicate sweeps and N duplicate notifies). The advisory-lock-in-worker won on simplicity with correct failover.

**Consequences.** Crashed runs now recover within about a minute with no human involved. Poison jobs terminate at `max_attempts` deliveries instead of looping forever. What `dead` means beyond a status, alerting, inspection, replay, is the dead-letter decision, still open. The reaper's notify-after-requeue also quietly motivates the polling fallback: without that notify, idle workers would sleep through rescued jobs.

### ADR-006: Dead-letter behavior (2026-10-05)

**Context.** The reaper (ADR-005) retires poison jobs to `dead`, but `dead` was just a status: no visibility, no alerting, no way back.

**Decision.** Three pieces, mirroring real message queues:

- Visibility: `GET /jobs` with an optional validated `?status=` filter. `GET /jobs?status=dead` is the dead-letter queue: job, queue, deliveries burned, `replay_count`, and the payload (which carries the run id).
- Replay: `POST /jobs/:id/replay`. One transaction resets the job to `queued` (attempts 0, `replay_count` + 1), flips the run back to `running`, and resets attempt counters on non-succeeded step receipts, while keeping the ledger rows so execution resumes instead of restarting. The reset requires `status = 'dead'`, so concurrent replays cannot double-queue; non-dead jobs get 400, unknown ids 404. After commit, `pg_notify` on the job's queue wakes a worker directly.
- Alerting hook: the reaper `pg_notify('dead_letters', job_id)` for every retired job. Nothing in Conduit listens yet; wiring it to Slack/PagerDuty is operator configuration.

**Why the step-budget reset matters.** Without it, a replayed run would re-claim the failed step, bump its counter past `maxAttempts`, and give up instantly without firing once: the human's fix would never get a chance. A replay means the world changed, so both budgets restart. Succeeded steps are untouched and still skipped.

**Consequences.** Dead letters are now operable: seen, explained, and revived with one call each. The failure mode to respect: replay without a fix just burns fresh budgets and dies again, by design. Full alerting pipelines and replay-all/batch operations are future work.

### ADR-007: Scheduler concurrency and duplicate prevention (2026-10-11)

**Context.** The scheduler ran SELECT-due, scheduleRun, UPDATE-next_run_at as three separate steps. Two scheduler processes, overlapping ticks, or a restart mid-tick could schedule the same cron tick twice.

**Decision.** Claim the tick and create the run in ONE transaction. The gate is a conditional UPDATE: `UPDATE workflows SET next_run_at = <next> WHERE id = $1 AND (next_run_at IS NULL OR next_run_at <= now()) RETURNING id`. Only the winner (1 row) proceeds to insert the run and job; losers get 0 rows and roll back. Row locking serializes racers, and under READ COMMITTED the loser re-checks the WHERE against the winner's committed row. `scheduleRun` takes an optional client to join the caller's transaction (the caller then owns commit and notify); the API path is unchanged.

No advisory-lock leader election: the gate already makes losing harmless (one cheap rolled-back UPDATE), so a lock would add only failover delay. Missed ticks do not backfill: after downtime, one catch-up run fires and next_run_at advances to the next cron time from now. Per-workflow errors (bad cron expression) are logged and skipped without aborting the sweep.

**Consequences.** Exactly one run per tick under any number of schedulers, restarts, or overlaps; a crash between claim and schedule rolls back instead of skipping the tick. The failure mode to respect: clock skew between scheduler hosts could delay or hasten ticks; the gate still prevents duplicates.

### ADR-008: Polling fallback for missed notifications (2026-10-13)

**Context.** Workers wake on pg_notify bells, which Postgres delivers only to currently-connected LISTENers. A dropped LISTEN connection (network blip, DB restart) silently loses every later bell; the worker would sleep with queued jobs piling up.

**Decision.** Every worker also drains the queue directly every POLL_INTERVAL_MS (30s, sharing the reaper's cadence). A missed bell now delays pickup by at most one interval. The poll runs on every worker rather than piggybacking the reaper sweep, because the reaper elects a single active sweeper: if that worker died, a piggybacked fallback would die with it. No new concurrency control was needed: the drain() reentrancy guard makes a poll that races a bell or lands mid-drain a harmless no-op, and claimJob's SKIP LOCKED remains the guarantee against double execution.

**Consequences.** The worst case after any missed wakeup is 30s of delay, and a permanently dead LISTEN connection heals itself with no reconnect logic. Bells still drive the instant hot path; the poll is purely the safety net. Cost: one cheap indexed claim attempt per worker per 30s when idle.

### ADR-009: Branching with skipped as a ledger state (2026-12-07)

**Context.** Every step ran, always, in order. Real workflows branch: send the alert only if the check failed, call the backup only if the primary is down. Conditions need data to read, and step outputs stored the HTTP body as a raw string, so JSON fields were unreachable.

**Decision.** Steps may carry an `if` condition (`{step, path, op, value}`) naming an earlier step and a dot-separated path into its output, with operators `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `exists`. A false condition records the step as `skipped` in the ledger (migration 006 widened the status CHECK), and the claim query treats skipped as terminal, exactly like succeeded. Conditions read succeeded outputs loaded from the ledger before the step loop, so they work on resume after a crash. A missing step output or missing path is false for every op, never an error. HTTP outputs now also carry `bodyJson`, the parsed body when it is JSON, so conditions read `bodyJson.ok`. Validation rejects unknown operators, missing values, unknown steps, and forward or self references at workflow creation.

**Consequences.** The ledger stays the complete record of what the run decided, including the decisions not to act, and the API shows skipped steps like any other state. A skipped receipt is final for its step id (changing the condition text does not invalidate it; change the step id to force a re-evaluation), matching the existing rule for succeeded steps. The missing-path rule trades loud failure for visible skips: a typo in a path skips the step rather than failing the run, and the skip is inspectable in the ledger. Conditions read prior step outputs only; the run's trigger input is not yet addressable.

### ADR-010: Webhook HMAC signatures (2026-12-09)

**Context.** Webhook triggers authenticated with a bearer header alone: the sender transmits the workflow secret on every delivery, and nothing binds the authentication to the body, so a tampered body with a stolen or replayed header still runs.

**Decision.** The trigger endpoint also accepts a GitHub-style HMAC signature: `X-Webhook-Signature-256: sha256=<hex>`, HMAC-SHA256 of the exact raw request bytes keyed by the workflow's webhook secret. Either the bearer secret or a valid signature authenticates; the bearer stays for backwards compatibility. The JSON parser keeps the raw buffer on the request (`verify` hook), the comparison is constant-time (`timingSafeEqual`, length checked first), and malformed headers or non-JSON bodies (no raw bytes captured) fail closed. No migration: the workflow secret already exists.

**Consequences.** A receiver proves the sender holds the secret without the secret ever crossing the wire, and any byte changed in transit fails verification. Senders must sign the exact bytes they send: re-serializing the JSON with different spacing produces a different signature, which the verification suite checks explicitly. The secret itself is still stored in plaintext on the workflow row, so HMAC proves possession, it does not add secrecy at rest.

### ADR-011: Dead-letter alerting hook (2026-12-10)

**Context.** The reaper retires poison jobs to `dead` and rings a `dead_letters` bell, but a bell with no listener helps nobody: an operator only learns about a dead job by polling `GET /jobs?status=dead`. The backlog asked to wire the bell to a real outbound channel so the operator actually hears about poison jobs.

**Decision.** When `CONDUIT_DEAD_LETTER_WEBHOOK_URL` is set, every worker LISTENs on `dead_letters` and POSTs a JSON alert (`event: job.dead`, job id, queue, run and workflow ids, attempts, replay count, dead time) to that URL. The claim is one conditional UPDATE on the new `alerted_at` column (migration 012): `status='dead' AND alerted_at IS NULL`, so with any number of workers exactly one POSTs per death. Delivery retries 3 times (5s timeout, 1s then 2s backoff); a final failure clears the claim so the 60s sweep retries it. The sweep also announces dead jobs the bell missed (dropped LISTEN connection) and jobs that died before the feature shipped, oldest first, 10 per sweep. With no URL configured the module is a no-op and nothing changes. When `CONDUIT_DEAD_LETTER_WEBHOOK_SECRET` is set, the POST carries `X-Conduit-Signature-256`, HMAC-SHA256 of the exact JSON body, the same GitHub-style scheme as ADR-010. Replaying a dead job clears `alerted_at`, so a second death alerts again.

**Consequences.** The operator hears about a poison job within seconds, and within a minute even when the bell or the first delivery fails. The alert itself is best-effort, not durable: a worker that dies mid-POST leaves the claim set and that alert is lost, though the job stays visible in the dead-letter queue and the failure is logged. Old dead jobs are announced once after the feature is first enabled, oldest first, which can surprise an operator with a backlog of alerts on day one.

### ADR-012: Batch dead-letter replay (2026-12-11)

**Context.** Single-job replay (ADR-006) fits one poison job. After an outage, a fixed downstream can leave a pile of dead jobs, and one click or call per job is the bottleneck. ADR-006 left batch operations as future work.

**Decision.** `POST /jobs/replay?status=dead` replays dead jobs oldest first in one transaction, with exactly the single replay's semantics per job: fresh job and step budgets, `replay_count` bumped, `alerted_at` cleared, runs flipped back to running, succeeded step receipts kept so execution resumes from the ledger. The batch is bounded: `limit` defaults to 100 and caps at 500, validated as an integer, and the response reports the replayed ids plus how many dead jobs remain, so draining a bigger pile is a loop the operator controls instead of one unbounded stampede at the downstream that just recovered. The pick is `FOR UPDATE SKIP LOCKED`, so concurrent batch replays, or a batch racing a single replay, partition the pile instead of double-queueing a job or blocking on each other. An empty pile returns 200 with zero replayed. The Dead letters card gains a Replay all button with a confirm, which drains in bounded batches until the pile is empty, and each dead job row now shows its last step error (`last_error` on `GET /jobs`) so replay is not blind. Unknown query parameters and body fields are rejected, since an ignored parameter would mean replaying more than the operator asked for. A job payload whose `runId` is not a UUID is treated as carrying no run everywhere a payload is read (claim, reaper, replay, alerts, worker dispatch), so one poison payload cannot throw a cast error that crashes a worker, rolls back a reap sweep, or blocks a batch. The same audit found a malformed UUID in any `:id` URL crashed the API process (Express 4 does not catch async handler rejections): malformed ids now 404 before Postgres sees them, and every handler forwards rejections to an error middleware that answers 500 JSON instead of dying.

**Consequences.** Recovering from an outage is one call per bounded batch, and the remaining count tells the operator whether to call again. Replaying without a fix still just burns fresh budgets and dies again, now faster, which is why the batch is bounded and the UI asks first. There is no per-workflow filter yet: batch replay is all dead jobs, oldest first.

### ADR-013: Cron timezone support (2026-12-11)

**Context.** Cron expressions were parsed in the server process timezone, so "0 9 * * *" meant 9am wherever the host sat, UTC on most cloud hosts, and moving the host silently moved every schedule. A cron expression is wall-clock time: without the zone whose wall it reads, it is only half a schedule.

**Decision.** A cron trigger may pin an IANA timezone: `"trigger": { "type": "cron", "cron": "0 9 * * *", "timezone": "America/Los_Angeles" }`. All cron arithmetic goes through one helper (`src/lib/cron.ts`) shared by validation and the scheduler, so the two can never disagree about what an expression means. Validation rejects an unknown zone (checked with `Intl`, which produces a clean error where cron-parser's is obscure), a non-string or empty zone, and a timezone on a manual or webhook trigger, where it would otherwise be silently ignored. Validation also computes one occurrence, so a zone the runtime accepts but the cron engine cannot use fails at creation with a 400 instead of never firing. The scheduler computes `next_run_at` on the pinned wall clock; a stored definition carrying a bad expression or zone is logged and skipped, never aborting the sweep. Unset timezone keeps the old server-timezone behavior, so existing workflows are untouched. No migration: the timezone lives in the definition JSON, and a PATCH that changes the definition already resets `next_run_at`, so a timezone change takes effect on the next sweep.

**Consequences.** 9am stays 9am across host moves and across daylight saving: the UTC instant shifts by an hour when the zone does, which is the point. The DST edges are decided and verified, including the zones that break naive implementations: a wall time that does not exist on spring-forward day fires at the first valid instant after the gap, when the clock lands (2:30am fires at 3:00am in Los Angeles, midnight at 1:00am in Santiago and Havana). Gap end rather than shifted by the gap length, because shifting inverts order in a 30-minute gap (a shifted 2:20 in Lord Howe would land after a scheduled 2:35, and stateless next-occurrence computation would silently drop one of them); wall times colliding at the same gap-end instant merge into one run. A wall time that happens twice on fall-back day fires once, at the first occurrence, even when the fold is 30 minutes (Lord Howe), 45 minutes (Chatham), or two hours (Antarctica/Troll), and even for sub-hourly expressions, which do not re-fire the repeated hour, including when the computation itself happens inside that repeated hour. One run per scheduled wall time, never zero, never two, gap-end collisions aside. Getting there meant not trusting cron-parser's timezone handling, which throws crossing a midnight gap, skips a fold day in Havana, and double-fires non-one-hour folds: the helper parses the expression as pure wall time (as if UTC) and maps the wall time to an instant itself, verifying each candidate offset by reading the wall time back. The UI shows the pinned zone next to the expression so the schedule reads the way it fires.

### ADR-014: Master-key rotation for secrets (2026-12-12)

**Context.** Named secrets are envelope-encrypted: a per-secret data key (DEK) encrypts the value, and the master key from `CONDUIT_SECRETS_KEY` wraps the DEK. Until now the master key could never change: a new key made every stored secret undecryptable, so a leaked or merely old key was permanent.

**Decision.** Rotation is a keyring with one current key and one previous key. `CONDUIT_SECRETS_KEY` is the current key: everything new wraps under it. `CONDUIT_SECRETS_KEY_PREVIOUS`, when set, is decrypt-only: unwrapping tries the current key first, then the previous, and the GCM auth tag proves which key wrapped a DEK, so no key-id column or migration is needed. `npm run secrets:rotate` re-wraps every DEK still under the previous key in one transaction with rows locked `FOR UPDATE`: either every secret ends up under the current key or nothing changes, and a secret that does not decrypt under either key, whether its data key fails to unwrap or its stored value is corrupted, aborts the whole rotation naming the workflow and secret, never the value. Ciphertexts and value IVs are untouched, `updated_at` is left alone because the value did not change, and a second run rotates zero. With no previous key set, the command is a verification pass proving every stored secret unwraps and decrypts under the current key. The operator procedure: set the new key as current and the old as previous, restart every process (env is read at boot, so editing it under running processes changes nothing and rotating first would strand old-key workers), run the rotation once, remove the previous key, restart every process again, and rerun the command as the verification pass. While the previous key is set, the API and workers log one boot line saying the rotation is not finished, so a forgotten previous key is visible instead of silently keeping the old key live. Key parsing now rejects non-base64 input naming the variable, because `Buffer.from(..., 'base64')` silently ignores invalid characters and a mangled key could decode to 32 wrong bytes; whitespace inside a pasted key and the url-safe alphabet stay accepted, since both worked before. A set but malformed previous key throws instead of being ignored, since dropping it silently would strand every not-yet-rotated secret, and both keys are validated in a boot log line when set.

**Consequences.** Rotating after a suspected leak is minutes of work with no downtime and no value ever re-encrypted or printed. The window where two keys are live is the operator's to close: until the previous key is removed from the environment, the old key still decrypts anything not yet rotated, which is why the rotation command says when it is safe to remove it, on every successful run with a previous key set, including a zero-rotation rerun. Only one previous key is supported, so rotating twice means finishing the first rotation before starting the second. A worker still running with only the old key after rotation fails runs, branch jobs included, with a named decrypt error instead of corrupting anything or stranding a join. A missed API process is the quieter hole: it can still create secrets wrapped under the old key after rotation, which is why the procedure restarts every process first, and why rerunning the rotation command with no previous key set after the final restart is the proof that nothing was stranded: it aborts naming any secret that does not unwrap and decrypt under the current key. Equal current and previous keys abort the rotation instead of reporting a success that retires nothing, and a malformed previous key blocks secret creation and decryption of not-yet-rotated secrets, so a typo surfaces at once.

### ADR-015: Per-workflow filter for batch replay (2026-12-12)

**Context.** Batch replay (ADR-012) is all dead jobs, oldest first, and its consequences named the gap: no per-workflow filter. After an outage, downstreams rarely recover together. One workflow's cause is fixed while another's is not, and replaying the whole pile burns fresh budgets on jobs that will only die again, while waiting leaves the fixed workflow's jobs sitting dead.

**Decision.** `POST /jobs/replay?status=dead&workflowId=<uuid>` narrows the batch to one workflow, and `GET /jobs` takes the same `workflowId` filter so the pile the operator sees is exactly the pile a filtered replay would pick. Jobs carry no workflow column: the payload's runId joins to the run, and the run names its workflow. Branch jobs carry the parent runId, so a workflow's dead branches replay with it. A payload whose runId is not a UUID belongs to no workflow and is never picked by a filtered batch, the same poison-payload rule as everywhere else; it still replays in an unfiltered batch. `remaining` counts only the filtered pile, so a drain loop scoped to one workflow terminates on its own pile instead of spinning on everybody else's. A malformed workflowId is a 400; a well-formed one naming no workflow is an empty pile, 200 with zero replayed, the same answer `GET /metrics` gives. `GET /jobs` now also rejects unknown query parameters, like batch replay always has: a typo'd parameter silently ignored would show a wider pile than the operator asked for. Each `GET /jobs` row carries `workflow_id` and `workflow_name`. The Dead letters card gains a workflow filter select; Replay all drains only the selected scope, and the confirm names it.

**Consequences.** Recovering one downstream is one scoped drain that cannot touch another workflow's dead jobs, and concurrent filtered and unfiltered batches still partition the pile through the same `FOR UPDATE SKIP LOCKED` pick. The filter is one workflow at a time, not a set: draining three recovered workflows is three calls, which keeps the scope the operator confirms exactly the scope that replays.

### ADR-016: Run cancellation (2026-12-13)

**Context.** A run, once started, could only finish, fail, or die. A queued run behind a concurrency cap, a run parked on a long wait, a run hammering a downstream that just went down, or a parallel fan-out nobody wants anymore all had to burn their budgets to completion. The operator could replay dead work but could not stop live work, which is the more urgent direction during an incident.

**Decision.** `POST /runs/:id/cancel` cancels a queued or running run in one transaction (migration 013 adds `cancelled` to the run, job, step, and parallel-join status checks). The run row is locked `FOR UPDATE`, so a cancel racing the run's own finish serializes and whoever flips the status first wins; a succeeded or failed run is a 400, and cancelling an already-cancelled run is a no-op 200 so a double click or a retried request is harmless. Every queued, claimed, and running job carrying the run id (matched as lowercased payload text, the poison-payload-safe match from ADR-015) becomes `cancelled` with its lease cleared, the in-flight step is recorded `cancelled`, and a waiting join is cancelled. Succeeded step receipts are kept: the ledger stays the honest record of what already happened. Work in flight inside a worker cannot be killed from the database, so cancellation is cooperative: the executor polls the run row every 500ms and aborts an `AbortSignal` threaded into the in-flight fetch (including reading a slow-drip body) and the retry backoff sleep, and checks before every step and every attempt, so a slow step stops within about half a second and no later step starts. The parallel fan-out and durable wait transactions lock the run row, so they either create their jobs before the cancel (which then cancels them) or see the cancellation and create nothing. Every run and step status flip in the executor is conditional on the row still being in its live state, so a late success or failure cannot overwrite a cancellation. A `run_cancelled` event feeds metrics: cancelled runs count as runs, never as failures, and the failure rate stays failed over succeeded plus failed. Dead jobs of a cancelled run cannot be replayed, singly (400) or in a batch (neither picked nor counted in `remaining`, so a drain still terminates): replay must not resurrect work a human stopped. The UI gains a Cancel button on running runs, in the list and the run detail, with a confirm.

**Consequences.** Stopping work is one call and takes effect in about half a second, including freeing a concurrency slot for the next queued run, which the cancel transaction announces by ringing the jobs bell. Cancellation is cooperative, not preemptive: a step stuck somewhere the abort signal cannot reach (a hung DNS lookup inside the fetch, a worker partitioned from Postgres) stops at its next check or timeout, and the run row already says cancelled either way. The 500ms poll is one primary-key query per executing run; a `LISTEN/NOTIFY` cancellation channel would remove it at the cost of a dedicated connection per execution, and is future work if the poll ever shows up in a profile. A request already sent to a downstream may still land there: cancellation stops Conduit from starting new work and from recording the in-flight step as anything but cancelled, it cannot unsend bytes, which is what the idempotency key is for.

### ADR-017: Re-running a finished run (2026-12-13)

**Context.** Fixing a workflow after a failure left no way to ask for that exact run again. Dead-letter replay (ADR-006) resumes the original run from its step ledger, so steps that already succeeded never re-fire, which is right for crash recovery and wrong for "run the whole thing again with the same input". Starting a fresh manual run loses the original input, and for a webhook run the input was the delivery body, which the operator may not even have. The input itself lived only in the job payload: jobs are the delivery mechanism and get cleaned up, so the one copy of what a run was asked to do sat in the table designed to be thrown away.

**Decision.** `POST /runs/:id/rerun` creates a fresh run of the same workflow with the same input (migration 014). The input moves onto the run row: `scheduleRun` records it there for every trigger kind, existing runs are backfilled from the earliest `workflow_run` job payload that carried theirs, and `GET /runs/:id` shows it. The new run's trigger is `rerun` and its `rerun_of` column points at the original, so a chain of hand retries reads as a chain and the original trigger stays visible through it. Only a finished run (succeeded, failed, cancelled) can be re-run: re-running a running run would silently duplicate work in flight, so that is a 400 and the operator cancels first or waits. The original row is locked `FOR UPDATE`, so a re-run racing a dead-letter replay of the same run serializes on the lock replay takes: replay first flips the run back to `running` and the re-run is refused, while re-run first leaves the original `failed`, so replay still succeeds afterwards and both fire. That is two explicit operator actions on two different things, the fresh run and the original job, the same as re-running twice; a cancel racing a re-run of a running run is the same shape, cancel first and the re-run proceeds from the cancelled run, re-run first and it is refused. The definition is read live at execution like every run, so a re-run after a PATCH uses the fixed definition: fix, then re-run, is the loop this exists for. A webhook original does not touch `webhook_deliveries`: no event id is reused, so dedupe never blocks a re-run, and a redelivery of the original event still dedupes to the original run. Concurrency caps and run deadlines apply to the new run as usual. The endpoint takes no body and no query parameters, strict like cancel and replay, since an ignored field would mean re-running something other than what was asked. The UI gains a Re-run button on finished runs, in the list and the run detail, with a confirm, and the detail shows the input and the run it copies.

**Consequences.** Every step fires again, with new idempotency keys, because the keys embed the run id and this is a new run: a receiver that honored the original key applies the re-run as new work, which is the operator's explicit ask, and the confirm says so. That is the whole difference from replay, and the two tools now cover both directions: resume where it stopped, or start over with the same input. The input is stored in plaintext on the run row, as it already was in the job payload and as step inputs and outputs already are in the ledger; secrets stay out of it only if the caller kept them out, the same rule as a webhook body today. A re-run of a run whose workflow was renamed uses the current name, and there is no way to edit the input for a re-run: changing the input is a new manual run, which keeps "same input" a guarantee instead of a default.

### ADR-018: Trigger input interpolation (2026-12-14)

**Context.** A run input, the webhook delivery body or the manual run body, was recorded on the run row (ADR-017) but no step could read it. A webhook workflow could start on an event and then had to call a fixed URL with a fixed body: the one thing that made this run different from the last was locked away from the steps. Secrets already had the interpolation shape, `{{ secrets.NAME }}` in config strings at execution time, so input needed the same shape with different trust rules: a secret is the operator's, the input is often a stranger's.

**Decision.** Step config strings may carry `{{ input.path.to.field }}` placeholders, resolved at execution time from the run row's input, in main steps and parallel branch steps alike. `{{ input }}` alone is the whole input. Rendering is one boring rule: strings as themselves, numbers and booleans via `String()`, null as `null`, objects and arrays as JSON. Path segments are `[A-Za-z0-9_]+`, so array indexes work (`input.items.0.id`) and keys with other characters cannot be addressed. Only own properties resolve, so `{{ input.constructor }}` is a missing path, not a prototype leak. A missing path fails the step once, naming the path, and is never retried, exactly like an unknown secret: the input does not change between attempts. The ledger keeps the raw config with placeholders; the input itself lives only on the run row. Conditions can read the input too, `"if": { "step": "input", "path": "kind", "op": "eq", "value": "paid" }`, with the usual condition semantics (missing path is false, never an error, own properties only, so `constructor` and `toString` are missing paths in conditions exactly as in placeholders), so a payload can branch a run before any step produces output. The step id `input` is reserved at creation and PATCH so the two never collide; a definition stored before the reservation still executes, with a step of that name winning in conditions as it did before. A parallel step's `if` is evaluated before fan-out (false records `skipped`, no branches start), and config strings on wait and parallel steps resolve like any step's, so a missing path there fails the step instead of being silently ignored; branch configs resolve in the branch job only, never in the parent, so secret values are never baked into branch job payloads. The load-bearing detail is that secret and input placeholders resolve in a single pass (`src/lib/interpolate.ts`): a substituted value is never re-scanned, so a webhook payload containing the literal text `{{ secrets.API_KEY }}` stays text in the outgoing request instead of pulling the secret into it. Substituting input first and secrets second would have been an injection hole; secrets first would let a secret value containing `{{ input.x }}` be rewritten. One pass closes both.

**Consequences.** Webhook and manual inputs now drive steps, and a re-run (ADR-017) replays the same values through the same placeholders. There is no expression language: no defaults, no filters, no arithmetic, and a whole-value placeholder does not preserve types, so `"{{ input.count }}"` in a JSON body is the string `"3"`, not the number 3. That keeps one rendering rule a reader can hold in their head; typed values can ride in a string body the author templates as JSON text. Wait durations and timeouts are numbers, not strings, so they cannot come from input. Input values echoed by a downstream land in step outputs unredacted, like the input on the run row itself: input is data the operator can already see, secrets are the thing that gets scrubbed. Values land raw, with no URL or JSON encoding: a payload id containing `&`, `#`, or `../` changes the URL it is substituted into, and a value substituted into a JSON string body can break out of the string. That is inherent to string templating and the author's to guard (validate payloads, or put values in a body object field where JSON encoding is structural). The HTTP method is a config string like any other, so it can come from input; that delegates the method to the payload and is the author's conscious choice. A malformed placeholder (`{{ input.x. }}`, `{{ input . x }}`) is not a placeholder and ships literal; there is no create-time template validation. When several placeholders would fail, the first in jsonb key order names the error, not author order. A run that failed on a missing path is `failed`, not dead, so the fix loop is PATCH plus re-run with the same input, not dead-letter replay. Scalar JSON bodies are valid run inputs (the JSON parser runs non-strict), so `{{ input }}` can render a bare string or number; no-body endpoints still reject scalar bodies. A definition nested over 100 levels is rejected at creation instead of overflowing the stack at execution, and a malformed URL, method, or header produced by substitution fails once without retries, since no retry fixes construction. URLs must be http or https without embedded credentials, and CONNECT, TRACE, and TRACK are refused: a payload-supplied `data:` URL must not forge a step output. Run inputs and step outputs get the same 100-level depth bound as definitions, checked iteratively so the check itself cannot overflow.

### ADR-019: Step output interpolation (2026-12-14)

**Context.** Conditions could read an earlier step's output (phase 3, decision 1) and configs could read the run input (ADR-018), but a config could not read an earlier step: a workflow could branch on what a call returned and still had to send a fixed URL and body to the next call. Fetch an order, then post its id somewhere, is the shape most real workflows have, and it was the one data flow Conduit could not express.

**Decision.** Step config strings may carry `{{ steps.<stepId>.path }}` placeholders, resolved at execution time from the producer's recorded output, in main steps and parallel branch steps alike. `{{ steps.fetch }}` alone is the whole output. Rendering, path segments, and own-properties-only resolution match ADR-018 exactly, and step ids in a reference may also carry hyphens. Visibility follows the condition rule with one tightening, enforced at creation and PATCH: a reference may only name an earlier main step, or, inside a branch, a main step before the parallel step plus an earlier step in the same branch. A forward, self, unknown, or cross-branch reference is a 400, because that is knowable when the workflow is written and a cross-branch read would be a race dressed as data flow. The parallel step itself is not visible to its branches, since it has no output while they run, and branch steps are not visible to later main steps, only the parallel step's summary output is. At execution, a producer that was skipped fails the reading step once, naming the skip, and a path the output does not have fails once naming the path, neither retried: the ledger will not change between attempts. A consumer whose own `if` condition is false is skipped before any placeholder resolves, which is how an author says the value is optional. Config strings on wait and parallel steps resolve like any step's, branch configs resolve in the branch job only, and the ledger keeps the raw config with placeholders while the output lives once, on the producer's row. Outputs are scrubbed of secret values, keys included, before they reach the ledger or a later step, so a downstream that echoes a secret hands later steps `[redacted]`; the scrub first decodes the output once, percent, JSON, and entity spellings together, and searches every secret in that decoding, then matches encoded echoes by pattern rather than by encoder list, each character raw, percent-encoded in any casing or unreserved set, JSON-escaped in the forms Go and PHP emit, or as an HTML entity, since any of those forwarded downstream leaks exactly like the raw value; a header-trimmed echo, a truncation fragment at the stored-body limit, and a redaction that would synthesize another secret are handled in the same pass. Long secrets match in 64-character chunks in sequence, so an 8192-character secret neither overflows the regex engine nor leaks its pattern into an error, near-miss bodies stay fast, each secret gets a slice of the scrub time budget so early near-misses cannot starve a later secret, and a scrub failure redacts the whole string instead of throwing. A downstream that transforms a secret, a hash or base64 of a credential it constructed, is not an echo and is not chased. All placeholder kinds resolve in the single pass from ADR-018, now load-bearing in the other direction too: a downstream response containing the literal text `{{ secrets.NAME }}` or `{{ input.x }}` stays text in the next request instead of being re-scanned.

**Consequences.** One call can feed the next, and the resume, replay, and re-run stories follow from the ledger: a resumed or replayed run reads the producer's recorded output without re-firing it, and a re-run fires every step again and reads the fresh outputs. There is still no expression language, no defaults, and no type preservation, for the reasons in ADR-018. Values land raw, with no URL or JSON encoding, so an id containing `&` or `../` changes the URL it lands in, the author's to guard. A step id containing characters outside `[A-Za-z0-9_-]` cannot be referenced, and a bodyJson key with a hyphen cannot be addressed, the same limit input paths already had. A malformed placeholder ships literal. When several placeholders would fail, the first in jsonb key order names the error. A run that failed on a skipped producer or a missing path is `failed`, not dead, so the fix loop is PATCH plus re-run, not dead-letter replay.

### ADR-020: Workflow search and filter (2026-12-15)

**Context.** The workflow list returned everything, ordered by name, and the UI rendered all of it. That is fine for a handful of workflows and a scroll hunt after that: the pile only grows, names repeat, and there was no way to ask for just the cron workflows or the one whose name contains "invoice". The dead-letter list already had a per-workflow filter (ADR-015) with strict parameters; the workflow list itself had neither search nor the strictness.

**Decision.** `GET /workflows` takes `?search=` and `?trigger=`, combined with AND. Search is a case-insensitive substring match on the name with the text treated literally: `%`, `_`, and `\` are escaped before the ILIKE, so searching `100%` finds a name containing `100%` and not every name containing `100`. The search text is trimmed, an empty search is no filter, and over 200 characters is a 400. Trigger must be `manual`, `cron`, or `webhook`, matched against `definition -> 'trigger' ->> 'type'`, with one decided exception: a missing trigger or missing type means manual, the way the scheduler, executor, and UI already read it, so the three filters partition the list and manual is everything that is not cron or webhook, instead of hiding workflows labeled manual. Migration 015 also normalizes stored odd types to manual. Validation tightened in the same pass: a present trigger must be an object with a string type, and a cron expression on a non-cron trigger is rejected, because shapes like `"trigger": "webhook"` or `"type": ["cron"]` were accepted and then silently never fired and matched no filter. Unknown parameters, a repeated parameter, and a bad trigger are 400s, the same typo-silently-widens rule as ADR-015. Strictness now reads the raw URL keys, because the query parser drops keys like the empty key and `__proto__` before a check over the parsed object could see them, and the same check covers the sibling endpoints that silently ignored unknown parameters (health, workflow runs, run and job detail, secrets, create and patch); the manual run and webhook trigger endpoints stay exempt, since their callers legitimately carry input. Ordering gains an `id` tiebreak so duplicate names list in a stable order. Migration 015 adds a `pg_trgm` GIN index on the name, because a substring match can start anywhere and a plain btree cannot help it, plus an expression index on the trigger type. The UI gains a search box and a trigger select above the list; the full list stays in state for the dead-letter filter and duplicate-name labels, only the rendered slice is filtered, a stale fetch from an earlier keystroke is dropped by sequence number, and creating a workflow clears the filter so the new workflow is visible. A webhook workflow also stops reading as "manual" in the list, which it did before.

**Consequences.** Finding a workflow is one query instead of a scroll, and the API and UI share the same filter, so what the operator sees is what a script gets. Search is substring only: no ranking, no fuzzy match, no searching inside definitions or step configs, and a two-character search cannot use the trigram index (trigrams need three characters), so very short searches scan. `pg_trgm` is a trusted extension a database owner can install, but a host that forbids extensions would fail migration 015 where earlier migrations succeeded; that is the price of the index, and dropping the index line leaves a correct, slower search. Case folding follows the database collation, so accented names fold the way Postgres folds them, not the way the browser would.
