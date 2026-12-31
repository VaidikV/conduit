# Conduit

A self-hosted workflow automation engine, built from scratch to learn systems end to end. Workflows run on a schedule or on demand, each step calls an HTTP endpoint, and every execution is recorded so a crash loses nothing.

![Conduit control plane on desktop](docs/screenshots/ui-desktop.png)

## What it does

- **Workflows as JSON.** A versioned recipe: a trigger plus a list of steps. Step types are `http_request`, `wait`, and `parallel`.
- **Manual and cron triggers.** Run a workflow by hand from the UI or API, or let the scheduler fire it on a cron expression. A cron trigger can pin an IANA timezone (`"trigger": { "type": "cron", "cron": "0 9 * * *", "timezone": "America/Los_Angeles" }`) so 9am means 9am on that wall clock, daylight saving included, wherever the server sits. Without a timezone the expression reads in the server timezone.
- **Branching.** A step can carry an `if` condition that reads an earlier step's output (`bodyJson.ok`, a status code, a score). A false condition records the step as `skipped`, never as a failure.
- **Waits.** A `wait` step pauses the run for a number of seconds without holding a worker: the job is requeued with a future `run_at` and picked up when due.
- **Parallel steps.** A `parallel` step fans out into branches that run as child jobs on any worker, then joins when all finish, or fails fast on the first branch failure. Parallelism scales with the worker pool: one worker runs branches in turn, more workers run them at the same time.
- **Webhook triggers.** A workflow with a `webhook` trigger starts from `POST /workflows/:id/trigger`, authenticated by a per-workflow secret shown once at creation (bearer header, or an HMAC-SHA256 signature over the raw body in `X-Webhook-Signature-256`), and deduplicated by event id so a retried delivery starts exactly one run.
- **Timeouts and deadlines.** A step can set `config.timeoutSeconds`, a total wall-time budget for the step across all attempts, and a workflow can set `deadlineSeconds`, an overall run deadline from when execution starts. Expired work fails as a timeout, never as a generic error, and the reaper enforces run deadlines for stuck jobs.
- **Secrets.** Named secrets are stored encrypted with envelope encryption (a per-secret key wrapped by a master key from `CONDUIT_SECRETS_KEY`), interpolated as `{{ secrets.NAME }}` at execution time only, and redacted from step outputs, errors, and API responses. Manage them from the UI or `POST /workflows/:id/secrets`.
- **Trigger input in steps.** A step config can read the run input as `{{ input.orderId }}` (nested paths and array indexes work, `{{ input }}` is the whole input), so a webhook payload or a manual run body actually drives the steps instead of only being recorded. The UI Run button opens an input editor prefilled with `{}`, so a manual run can carry an input without dropping to the API. A step condition can branch on it too: `"if": { "step": "input", "path": "kind", "op": "eq", "value": "paid" }`. A missing path fails the step once, naming the path, and is never retried. Input and secret placeholders resolve in a single pass, so a payload containing the literal text `{{ secrets.NAME }}` stays text and can never pull a secret into a request.
- **Step outputs in steps.** A later step can read an earlier step's recorded output as `{{ steps.fetch.bodyJson.id }}` (`{{ steps.fetch }}` is the whole output, array indexes work), in the URL, headers, or body, so one call can feed the next without a fixed value in the definition. The reference must name an earlier step: a forward, self, unknown, or cross-branch reference is rejected when the workflow is created. A producer that was skipped, or a path its output does not have, fails the reading step once, naming the reference, and is never retried. Outputs are scrubbed of secret values before they are recorded, and placeholders resolve in a single pass, so a downstream response containing the literal text `{{ secrets.NAME }}` stays text and can never pull a secret into a later request.
- **Concurrency limits.** A workflow can set `maxConcurrentRuns` (1 to 100) to cap how many of its runs execute at once. The cap is checked when a worker claims a job, by counting the workflow's runs that are actually executing; a run over the cap stays queued, nothing is dropped, and a finished run rings the bell so the next queued run starts at once.
- **Observability.** Every run and step writes a structured event to the `run_events` table (started, succeeded, failed, skipped, timed out, with durations and errors). `GET /metrics` aggregates them per workflow: run counts, failure rate, average and p95 duration, step failures, and timeouts, over all time or a trailing window (`?window=24h|7d|30d`). The UI has a Metrics section with the same numbers, defaulting to the last 7 days with failures first, and it remembers the sort and window you pick across reloads.
- **Durable execution.** Every step is recorded in a ledger. A worker can die mid-run and the next worker resumes where it stopped instead of starting over.
- **Retries that respect the server.** Network errors, timeouts, 408, 429, and 5xx retry with exponential backoff and jitter. `Retry-After` on 429 is honored. Other 4xx fail fast.
- **Idempotency keys.** Every HTTP step sends a deterministic `Idempotency-Key` so a retried request is not applied twice by a receiver that honors it.
- **Crash recovery.** Workers hold 30 second leases with heartbeats. An expired-job reaper returns orphaned jobs to the queue, and a dead-letter queue (`GET /jobs?status=dead`) with replay gives failed jobs a second chance. Set `CONDUIT_DEAD_LETTER_WEBHOOK_URL` and each dead job is also POSTed to your webhook, signed when `CONDUIT_DEAD_LETTER_WEBHOOK_SECRET` is set.
- **No double runs.** The scheduler claims each cron tick atomically, so two schedulers never fire the same tick twice, and missed ticks do not backfill.
- **Run cancellation.** `POST /runs/:id/cancel` stops a queued or running run and every job that belongs to it: queued, wait-parked, and parallel branch jobs never start, an in-flight step aborts within about half a second, and steps that already finished keep their receipts. Cancelled is its own terminal state in metrics, never a failure, and dead jobs of a cancelled run cannot be replayed back to life.
- **Re-run a finished run.** `POST /runs/:id/rerun` starts a fresh run of the same workflow with the same input, recorded on the run row, using the current definition: fix the workflow, then re-run the exact run that failed. Every step fires again with new idempotency keys, unlike dead-letter replay, which resumes the original run from its ledger. The new run points back at the original (`rerun_of`), and a running run cannot be re-run, cancel it first or wait. When the input itself was the bug, pass `{"input": ...}` to re-run with an edited input instead; the UI confirm shows the original input in an editor, and leaving it untouched re-runs with the exact same input.
- **A control plane.** The API serves a single-page UI: search and filter workflows by name and trigger, filter runs by status, page back through run history, create one, duplicate it, export it to a file, import one back, edit its name and definition, pause its schedule, run it, watch steps live, cancel a running run, re-run a finished one, and replay dead jobs. A duplicate copies the definition only: a webhook copy gets a fresh secret, named secrets and history stay behind, and a cron copy starts paused so it cannot double-fire. Export downloads the same definition-only shape as a portable JSON file with no id and no secrets, and import creates a new workflow from that file, paused for cron and with a fresh secret for webhook. Export all bundles every workflow into one dated backup file, and importing a bundle restores them all or none.
- **Operator auth, opt-in.** Set `CONDUIT_API_TOKEN` and every API route needs `Authorization: Bearer <token>`, reads included. Health stays open for uptime checks, webhook triggers keep their own per-workflow secret, and the UI asks for the token in a lock dialog and keeps it in the tab only. Unset, a local instance needs no token, exactly as before.

![Conduit control plane on phone](docs/screenshots/ui-phone.png)

## Quickstart

Prerequisites: Node 24, Docker.

```sh
cp .env.example .env
docker compose -f infra/compose.yaml up -d
npm install
npm run db:migrate
npm run db:seed
```

Then run each process in its own terminal:

```sh
npm run dev:api        # :3000, serves the UI too
npm run dev:worker
npm run dev:scheduler
```

Open [localhost:3000](http://localhost:3000). The seeded `hello` workflow is already there: press **Run**, then click the run to watch its steps go green. Or do the same with curl:

```sh
curl -X POST localhost:3000/workflows/11111111-1111-1111-1111-111111111111/run
curl localhost:3000/runs/<runId>   # steps, attempts, outputs, errors
```

The `heartbeat` workflow fires every minute on its own, so you can watch the scheduler enqueue without touching anything. A local receiver for the seed workflows lives in `scripts/receiver.mjs`.

Named secrets are opt-in: set `CONDUIT_SECRETS_KEY` in `.env` to a base64 32-byte key (generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`), then store a secret with `POST /workflows/:id/secrets` and use it as `{{ secrets.NAME }}` in a step. Without the key, everything else works and secrets simply cannot be created. To rotate the master key: set `CONDUIT_SECRETS_KEY` to the new key and `CONDUIT_SECRETS_KEY_PREVIOUS` to the old key, restart every process, run `npm run secrets:rotate` (it re-wraps every secret's data key under the new key in one transaction, values are never re-encrypted), then remove `CONDUIT_SECRETS_KEY_PREVIOUS`, restart every process again, and run `npm run secrets:rotate` once more: with no previous key set it only verifies, proving nothing was stranded under the old key.

A minimal workflow looks like this:

```json
{
  "version": 1,
  "trigger": { "type": "manual" },
  "steps": [
    { "id": "ping", "type": "http_request",
      "config": { "method": "GET", "url": "http://localhost:3000/health" } },
    { "id": "report", "type": "http_request",
      "config": { "method": "GET", "url": "http://localhost:3000/health" },
      "if": { "step": "ping", "path": "status", "op": "eq", "value": 200 } }
  ]
}
```

## How it works

Five pieces, each earning its place:

- **API server**: defines workflows, serves the control plane.
- **Scheduler**: cron triggers, decides what is due, claims each tick atomically.
- **Workers**: pull jobs off the queue and execute steps. The pool scales horizontally.
- **Postgres**: workflows, execution history, and the job queue itself (`FOR UPDATE SKIP LOCKED` + `LISTEN/NOTIFY`). The source of truth. A 30 second poll is the fallback for missed notifications.
- **Redis**: deferred. Postgres is the queue until an observed limitation says otherwise (ADR-001).

The queue is the interesting part: a claimed job is a row, a bell is a notification, and the step ledger is what makes a run resumable. Design decisions live in `docs/architecture.md` as ADRs. The learning journal in [`docs/learn/`](docs/learn/) explains every substantial step in plain words, with diagrams.

For a guided tour, watch the [7 minute narrated walkthrough](docs/walkthrough/conduit-walkthrough.mp4) or flip through the [slides (PDF)](docs/walkthrough/conduit-slides.pdf). They cover job claiming, leases and the reaper, the step ledger, idempotency keys, retries, dead letters and the scheduler.

## API cheatsheet

When `CONDUIT_API_TOKEN` is set, every call below except `GET /health` and the webhook trigger needs an `Authorization: Bearer <token>` header.

| Call | What it does |
| --- | --- |
| `GET /health` | API and database status |
| `GET /workflows` | List workflows (`?search=` substring on the name, case-insensitive and literal; `?trigger=manual\|cron\|webhook` narrows by trigger; unknown parameters are a 400) |
| `POST /workflows` | Create a workflow (definition is validated) |
| `POST /workflows/:id/duplicate` | Clone the definition under a new id (optional `{"name": ...}`, default "<name>-copy" uniquified; webhook clones get a fresh secret shown once, named secrets and history do not copy, cron clones start paused) |
| `GET /workflows/:id/export` | Download a portable export file (`conduitExportVersion`, `exportedAt`, `name`, `definition`; no id, no secrets, no history) as `<name>.conduit.json` |
| `GET /workflows/export-all` | Download every workflow as one bundle file (`workflows` array of name and definition, name order) as `conduit-export-<date>.conduit.json` |
| `POST /workflows/import` | Create a workflow from an export file, or every workflow from an export-all bundle (all or nothing, at most 500, failing entry named; name and definition validated like creation; extra fields ignored, never stored; webhook imports get a fresh secret shown once, cron imports start paused; 10 MB body limit) |
| `PATCH /workflows/:id` | Update name, definition, webhook secret, or `schedulePaused` (definition is validated; a stored secret is never returned, only a newly set one; pausing stops cron ticks, resuming skips missed ones) |
| `DELETE /workflows/:id` | Delete the workflow with its runs, secrets, jobs, and dead letters (409 while a run is active; optional `?expectedVersion=` conflicts if it changed since it was loaded) |
| `POST /workflows/:id/run` | Start a manual run, returns `runId` (the JSON body is the run input, whole; no body is `{}`; unknown query parameters and non-JSON bodies are a 400) |
| `GET /workflows/:id/last-manual-input` | The newest hand-started run's input, what the Run dialog prefills (`found` is explicit, null is a real input; cron and webhook inputs never count) |
| `POST /workflows/:id/trigger` | Start a webhook-triggered run (bearer secret or HMAC signature, deduped by event id) |
| `GET /workflows/:id/runs` | Recent runs for a workflow, newest first, with `duration_ms` (`?status=running\|succeeded\|failed\|cancelled` narrows before the page, so older failures stay reachable; `?limit=` 1 to 500, default 20, and `?cursor=` from the `X-Next-Cursor` response header page through the whole history; unknown parameters are a 400) |
| `GET /runs/:id` | Run, with its input and `rerun_of`, plus its step executions |
| `POST /runs/:id/cancel` | Cancel a queued or running run and all its jobs (already-cancelled is a no-op 200, finished is a 400) |
| `POST /runs/:id/rerun` | Re-run a finished run: fresh run, same input, current definition (running is a 400; optional `{"input": ...}` body re-runs with an edited input) |
| `GET /jobs?status=dead` | Dead-letter queue (`&workflowId=` narrows to one workflow; rows carry the workflow name and last error; `?limit=` 1 to 500, default 100, and `?cursor=` from the `X-Next-Cursor` response header page through the whole pile; `&group=` narrows to one group from `GET /jobs/groups`) |
| `GET /jobs/groups` | Dead jobs grouped by workflow plus last error, biggest first, with counts and replayable counts (`&workflowId=` narrows to one workflow; `?limit=` 1 to 500 groups, default 100, `X-Truncated` header when smaller groups are cut off, exact `X-Total-Count` and `X-Replayable-Count` headers for the whole scoped pile) |
| `POST /jobs/:id/replay` | Replay a dead job with fresh budgets |
| `POST /jobs/replay?status=dead` | Replay dead jobs in one bounded batch, oldest first (`limit` 1 to 500, default 100; `&workflowId=` narrows to one workflow, `&group=` narrows to one group from `GET /jobs/groups`; response reports how many remain in scope) |
| `GET /metrics` | Per-workflow runs, failure rate, average and p95 duration (`?workflowId=` narrows to one, `?sort=failures` puts failing workflows first, `?window=24h|7d|30d|all` sets the trailing window, default all) |
| `POST /workflows/:id/secrets` | Create or replace a named secret (the value is never returned) |
| `GET /workflows/:id/secrets` | List a workflow's secret names |
| `DELETE /workflows/:id/secrets/:name` | Delete a secret |

## Run it locally

No hosting needed. Everything runs on your machine, fully offline, against a local Postgres database. See [`docs/local.md`](docs/local.md). One command with Docker:

```sh
docker compose up --build
```

Or without Docker (Postgres 16 via Homebrew, then `./scripts/dev.sh`). The UI is at http://localhost:3000.

## Deploy

The complete app (API, worker, scheduler, Postgres) runs on any host that runs containers. See [`docs/deploy.md`](docs/deploy.md) for the full guide. Short version: Fly.io is the cheapest always-on option (about $6.57 a month for three small machines, plus a free Neon Postgres database), and Render is the simplest (about $7 a month for the worker, API free).

```sh
fly deploy --config infra/fly/api.toml
fly deploy --config infra/fly/worker.toml
fly deploy --config infra/fly/scheduler.toml
```

## Testing

```sh
DATABASE_URL=postgresql://conduit@localhost:5432/conduit npm test
```

`npm test` boots the real stack (API, worker, scheduler) against a scratch Postgres database it creates and drops, then drives it over HTTP: manual and cron and webhook runs, branching, retries, waits, parallel steps, secrets, cancellation, re-runs, export and import, metrics, and operator auth. No mocks and no simulated queue, the same rule the engine was built under. The role in `DATABASE_URL` needs `CREATEDB`; the named database itself is never written to. A GitHub Actions workflow running the same suite against a Postgres 16 service container is prepared and lands once the push credential can write workflow files.

## Status

Public and early. Phase 1 (first workflow end to end) and Phase 2 (durability: retries, backoff, heartbeats, reaper, dead letters, scheduler safety, polling fallback) are done. Phase 3 (expressiveness and operability) is done too: all nine decisions shipped 2026-12-07 in a single-day speedrun, branching, web UI, waits, parallel steps, webhook triggers, timeouts, secrets, concurrency limits, and observability, each verified against real Postgres before it landed.

This is a learning project first. It will be useful second. Both are on purpose.
