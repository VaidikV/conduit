# 11. How workflows learned to choose

*Branching: conditional steps. Entry tag: `learn-11`.*

## The idea

Until now every step ran, always, in order. Real workflows do not work that way: send the alert only if the check failed, charge the card only if the order total is above zero, call the backup only if the primary is down. This entry gives steps a condition: a small `if` that reads an earlier step's output and decides whether this step runs at all.

A condition looks like this, attached to a step:

```json
"if": { "step": "check", "path": "bodyJson.ok", "op": "eq", "value": true }
```

Four pieces: which earlier step, a dot-separated path into its output, an operator, and a value to compare against. The operators are `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, and `exists`. Comparisons are numeric only; `eq` and `ne` use strict equality on JSON scalars.

Three decisions carry the design.

**Skipped is a ledger row, not an absence.** When a condition is false, the executor records the step as `skipped` in `step_executions`, with its own status value (migration 006 widened the CHECK to allow it). Skipping silently would leave a hole: on resume you could not tell whether the step never ran, was never reached, or was deliberately skipped, and the API could not show the decision. The ledger is the complete record of what the run decided, including the decisions not to act.

**Conditions read from the ledger, not from memory.** The executor loads all succeeded step outputs for the run before the step loop, so a condition on a later step works even when the earlier step succeeded in a previous life and this execution is a resume after a crash. Memory would forget; the ledger does not.

**A missing path is false, never an error.** If the referenced step has no output, or the path does not exist in it, the condition is false and the step is skipped. Erroring would fail runs on typos and on legitimately absent optional fields. False is safe precisely because the skip is recorded: it is visible in the ledger and recoverable, not silent.

Two smaller pieces make conditions actually usable. First, step outputs used to store the HTTP body as a raw string, so JSON fields were unreachable. Outputs now also carry `bodyJson`, the parsed body when it is JSON, so conditions read `bodyJson.ok` instead of string-matching text. Second, a skipped receipt is final for its step id, exactly like a succeeded one: editing the condition text does not invalidate it. To force a re-evaluation, change the step id, the same pattern as re-running a succeeded step. And validation catches the mistakes early: unknown operators, a missing value, a reference to a step that does not exist, or a reference to a step that comes later (a condition can only read output that already exists) all get a 400 at workflow creation, not a surprise mid-run.

## The diagram

```mermaid
sequenceDiagram
    participant E as Executor
    participant L as Step ledger
    participant H as HTTP step

    E->>L: load succeeded outputs for the run
    E->>E: evaluate if on step B
    Note over E: condition false, record the skip
    E->>L: INSERT step B as skipped
    E->>H: run step C, no condition
    H-->>E: 200
    E->>L: mark step C succeeded
```

The shape to notice: the skip is a write, not a non-event. Step B exists in the ledger with a status, and step C runs exactly as if B had succeeded.

## Try it yourself

This entry's tag is `learn-11`. You need the local stack running.

**Do.** Check out the tag, start Postgres, migrate, and start the API and one worker:

```
git checkout learn-11
docker compose -f infra/compose.yaml up -d
npm install
cp .env.example .env
npm run db:migrate
npm run dev:api
npm run dev:worker
```

**Do.** Create a workflow whose first step returns JSON with an `ok` field, and whose second step runs only when it is true. Any JSON endpoint works; a local one is easiest. Then run it and fetch the run:

```
curl -s localhost:3000/runs/<runId>
```

**See.** All steps succeeded, and the second step's output carries `bodyJson` with the parsed body.

**Do.** Change the first step to return `{"ok": false}` and run again.

**See.** The second step is `skipped` in the ledger, the third step still runs, and the run succeeds. Nothing failed; something was deliberately not done.

**Break.** Try to create a workflow whose condition references a later step, then one with a made-up operator. Both get a 400 at creation time. Then try a condition on a path that does not exist in the output: the step is skipped, the run does not fail.

**Decide and defend.** Before reading the code: a missing path makes the condition false instead of erroring. Argue for erroring instead, then pick. When is a loud failure better than a quiet skip, and what makes the quiet skip safe here? (Then read `evaluateCondition` in `src/lib/executor.ts`.)

**Clean up.** `docker compose -f infra/compose.yaml down`.

## What we actually did

- `db/migrations/006_skipped_status.sql`: widened the `step_executions` status CHECK to include `skipped`.
- `src/lib/executor.ts`: a `StepCondition` type and `if` on steps; `validateDefinition` rejects unknown operators, missing values, unknown steps, and forward or self references; `evaluateCondition` plus `resolvePath` implement the false-on-missing rule; `executeRun` loads succeeded outputs from the ledger before the loop, records false conditions as skipped rows via upsert, and treats skipped as terminal in the claim query, exactly like succeeded; HTTP outputs now include `bodyJson` when the body parses as JSON.
- `docs/architecture.md`: ADR-009 records the decision.
- Verified against real Postgres 16 with 25 checks: true conditions run, false conditions skip without firing and without stopping the run, skips propagate through chains, resume keeps skipped steps skipped without re-firing, all five validation rejections, every operator, missing paths and non-JSON bodies evaluating false, all-skipped runs succeeding, failing steps still stopping the run, and skipped receipts surviving a condition edit. Browse it at the [`learn-11`](https://github.com/VaidikV/conduit/tree/learn-11) tag.

Deliberately not built yet: conditions on the run's trigger input (conditions read prior step outputs only), and string comparisons (comparisons are numeric; `eq`/`ne` cover strings).

## Check your understanding

1. Step B's condition reads step A's output. The run crashes after A succeeds. On resume, where does B's condition read from, and why not from memory?
2. Why is a skipped step a ledger row instead of just not running? Name two things that would be lost without the row.
3. A condition references a path that does not exist in the output. What happens, and why is that the chosen behavior instead of failing the run?
4. The author edits a skipped step's condition text to one that is now true, then replays the run. Does the step run? Why?
5. **Supervise the machine.** Ask an AI how Conduit branching works. Find what its answer gets wrong or leaves out. (Ours: conditions read earlier steps' outputs from the ledger; false records a skipped row; skipped is terminal for its step id; missing paths are false, never errors; `bodyJson` is the parsed view of JSON bodies.)
