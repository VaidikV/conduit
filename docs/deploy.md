# Hosting Conduit

Conduit is four pieces: an API (serves the UI), a worker (executes runs), a scheduler (fires cron ticks), and Postgres. They all talk to the same database, so any host that runs containers and gives you a Postgres URL works.

## Recommended: Fly.io, free

Yes, the complete app can run for $0 out of pocket. Fly's Free plan gives $5 of usage a month when a card is on file (the card is not charged if usage stays under $5). The trick is that only the worker and scheduler need to run around the clock; the API can sleep when nobody is looking at the UI.

- Worker and scheduler: one shared-cpu-1x 256MB machine each, always on, about $2.19 a month each, about $4.38 together.
- API: one machine that auto-stops when idle and wakes on the next request. It bills only for the minutes it serves, roughly a few cents a month of normal fiddling.
- Database: a free [Neon](https://neon.tech) Postgres database (free tier, no expiry).
- Total usage: about $4.45 a month, inside the $5 allowance, so $0 charged.

The configs in `infra/fly/` are already set up for this: the API auto-stops (`auto_stop_machines = true`, `min_machines_running = 0`) while the worker and scheduler stay on. Without a card on file, Fly gives only $1 of credit for 7 days, so the card is required for the allowance even though nothing is charged.

1. Create a free [Neon](https://neon.tech) Postgres database and copy its connection string.
2. Install `flyctl` and log in: `fly auth login`.
3. From the repo root, create the three apps and set the secret on each:
   ```
   fly apps create conduit-api
   fly apps create conduit-worker
   fly apps create conduit-scheduler
   fly secrets set DATABASE_URL=<neon url> --config infra/fly/api.toml
   fly secrets set DATABASE_URL=<neon url> --config infra/fly/worker.toml
   fly secrets set DATABASE_URL=<neon url> --config infra/fly/scheduler.toml
   ```
   The API and worker also need the secrets envelope key, or workflows using `{{ secrets.NAME }}` fail with "secrets are not configured". The key value is stored locally at `~/workspace/conduit-speedrun/secrets-key.txt` and is never committed:
   ```
   fly secrets set CONDUIT_SECRETS_KEY=<value from ~/workspace/conduit-speedrun/secrets-key.txt> --config infra/fly/api.toml
   fly secrets set CONDUIT_SECRETS_KEY=<value from ~/workspace/conduit-speedrun/secrets-key.txt> --config infra/fly/worker.toml
   ```
4. Deploy each one:
   ```
   fly deploy --config infra/fly/api.toml
   fly deploy --config infra/fly/worker.toml
   fly deploy --config infra/fly/scheduler.toml
   ```
5. Run migrations once against Neon: `DATABASE_URL=<neon url> npm run db:migrate`, then `npm run db:seed` for the demo workflows.
6. Open `https://conduit-api.fly.dev`. The first load after idle takes a few seconds while the API machine wakes.

Watch the usage: if it ever crosses $5 in a month, Fly moves the organization to pay-as-you-go and bills the whole month. The margin is about $0.55, so heavy API use is the thing to watch. The API only bills while it serves, so it takes a lot of fiddling to cross it.

## Alternative: Render

1. Create the same free Neon Postgres database.
2. In Render, create a new Blueprint and point it at this repo. `render.yaml` at the root defines three services: a free web service for the API, a Starter ($7 a month) background worker, and a cron job that runs the scheduler once a minute (`--once` mode).
3. Set `DATABASE_URL` to the Neon connection string in the Render dashboard.
4. Render runs migrations? No, it does not. Run them once yourself: `DATABASE_URL=<neon url> npm run db:migrate`.

Costs: about $7 a month plus pennies for the cron runs. The free API spins down after 15 minutes without traffic and takes about a minute to wake. Free Render Postgres is NOT used here on purpose: it expires 30 days after creation and its data is deleted. Render has no free worker, so it is not the free path; it is here because it is the simplest paid one.

## What the Dockerfile does

`Dockerfile` at the repo root builds a Node 24 slim image, installs production dependencies, and defaults to running the API. The worker and scheduler override the command (see `render.yaml` and `infra/fly/*`). The repo does not track a `package-lock.json`, so the image uses plain `npm install`.

## Future: Cloudflare Workers

Vik already has a Cloudflare account and the `vaidikv.workers.dev` subdomain, so Cloudflare is the best long-term home for Conduit at about $5 a month (Workers Paid, for the CPU headroom) plus a free Neon Postgres database. But it is a port, not a deploy, so it is not the path for today.

What would change: the API moves from Express to fetch handlers (the SQL stays the same), the worker's infinite loop becomes a Cron Trigger that drains the queue once per invocation with a time budget, the scheduler already has the `--once` mode the cron needs, the `LISTEN/NOTIFY` bell is dropped in favor of the poll fallback the engine already has, and the UI ships as Workers Static Assets. The database stays Postgres on Neon, reached through Hyperdrive. The port is worth doing after the speedrun as its own piece of work, because the worker's long executions (retries with backoff) need a real time-budget design under the Workers CPU limits.

## Notes

- There is no Docker on the build VM used for this project, so the image itself is validated on first deploy, not here. If the build fails, the error comes from the host's build log.
- The scheduler's `--once` mode runs a single sweep and exits. It exists for cron-style hosts; the long-running scheduler is the default.
- Do not point a free Render Postgres at this app for anything you care about. The 30 day expiry is calendar-based, not idle-based, and there are no backups on the free plan.
