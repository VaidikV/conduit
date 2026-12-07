#!/usr/bin/env bash
# Start Conduit locally without Docker: API, worker, scheduler.
# Needs Postgres 16 running locally with a database named conduit.
# Usage: ./scripts/dev.sh
#   DATABASE_URL defaults to postgresql://conduit@localhost:5432/conduit.
#   Set CONDUIT_SECRETS_KEY to a base64 32-byte key to enable Secrets.
# The UI is at http://localhost:3000. Stop with Ctrl-C.
set -euo pipefail
cd "$(dirname "$0")/.."

export DATABASE_URL="${DATABASE_URL:-postgresql://conduit@localhost:5432/conduit}"

npx tsx src/lib/migrate.ts
npx tsx src/lib/seed.ts

npx tsx src/api/index.ts &
API_PID=$!
npx tsx src/worker/index.ts &
WORKER_PID=$!
npx tsx src/scheduler/index.ts &
SCHEDULER_PID=$!

trap 'kill $API_PID $WORKER_PID $SCHEDULER_PID 2>/dev/null; wait' INT TERM EXIT

echo "[dev] Conduit is up: http://localhost:${API_PORT:-3000}"
wait
