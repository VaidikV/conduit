# Run Conduit locally

No hosting needed. Everything runs on your own machine, fully offline, against a local Postgres database. The UI is at http://localhost:3000.

## Prerequisites

Node 20 or newer (`node -v`). Then pick one path.

## Path A: Docker (one command)

Needs Docker Desktop (Mac) or Docker Engine (Linux).

```sh
git clone https://github.com/VaidikV/conduit.git
cd conduit
docker compose up --build
```

That starts Postgres 16, runs migrations and the seed workflows, then starts the API, worker, and scheduler. Open http://localhost:3000.

For the Secrets feature, generate a key first (the key is a base64 32-byte value):

```sh
echo "CONDUIT_SECRETS_KEY=$(openssl rand -base64 32)" >> .env
```

Stop with Ctrl-C. Data lives in a Docker volume until you run `docker compose down -v`.

## Path B: no Docker (Mac with Homebrew)

```sh
brew install postgresql@16
brew services start postgresql@16
createdb conduit
```

Then, in your checkout (or a fresh clone):

```sh
git pull
npm install
DATABASE_URL=postgresql://$(whoami)@localhost:5432/conduit ./scripts/dev.sh
```

That runs migrations and seeds, then starts the API, worker, and scheduler. Open http://localhost:3000. Stop with Ctrl-C.

The `DATABASE_URL` part matters: Homebrew Postgres runs as your macOS user, and there is no `conduit` role, so the default connection string in `dev.sh` would fail. `$(whoami)` fills in your username.

## Path B (no Homebrew): Postgres.app

No package manager needed. Install Postgres.app (download, drag to Applications, open it, click Start) and Node.js LTS (download the macOS installer, double-click).

Postgres.app does not put its command line tools on PATH, so `createdb` will say command not found until you add them. Run this once, then open a new terminal:

```sh
sudo mkdir -p /etc/paths.d && echo /Applications/Postgres.app/Contents/Versions/latest/bin | sudo tee /etc/paths.d/postgresapp
```

Then:

```sh
createdb conduit
```

Then, in your checkout (or a fresh clone):

```sh
npm install
DATABASE_URL=postgresql://$(whoami)@localhost:5432/conduit ./scripts/dev.sh
```

Same app at http://localhost:3000.

The `DATABASE_URL` part matters: Postgres.app runs as your macOS user, and there is no `conduit` role, so the default connection string in `dev.sh` would fail. `$(whoami)` fills in your username.

## What to try

- Run the `hello` workflow from the UI and watch its run appear.
- Create a workflow in the JSON editor. The example in the form pings the API health endpoint and branches on the status code.
- Run `website-health` and open the run detail to see steps, attempts, and outputs.
- Break something on purpose: point a step at a dead URL, run it, and watch it land in Dead letters, then Replay it from the UI.
- Check `GET /metrics` for per-workflow counts, durations, and failure rates.
- Create a secret named `HEALTH_TOKEN` in the UI, then reference it in a step as `{{ secrets.HEALTH_TOKEN }}`.

## Notes

- The worker and scheduler must stay running for workflows to execute. If the UI loads but runs never finish, one of them is down.
- The local receiver for webhook testing is `scripts/receiver.mjs`: run `node scripts/receiver.mjs` and point a step at `http://localhost:4567/hook`.
- Nothing here phones home. The only network calls are the ones your workflows make.
