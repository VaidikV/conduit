# Learn Conduit

A plain-words journal of building Conduit, written as we go. Each entry covers one substantial step: what we did, why, and how it works, with diagrams. No prior systems knowledge assumed.

Diagrams are written in Mermaid. GitHub renders them automatically.

## How to use this

**Following along after the fact.** Every entry has a matching git tag (`learn-00`, `learn-01`, ...). Read an entry, check out its tag, do the hands-on steps, then move on:

```
git checkout learn-02
```

The tag puts your files at exactly the state the entry describes. Return to the present with `git checkout main`.

**Building alongside.** If you are here while the project is being built, the conversation around the build is the classroom and these entries are your notes to revisit. The hands-on sections still work whenever you want them.

## The entry template

Every entry follows the same shape:

1. **The idea.** Plain words: what we did and why.
2. **The diagram.** How it fits, in Mermaid.
3. **Try it yourself.** Hands-on, always in three beats: *do* (exact commands), *see* (what you should observe), *break* (an experiment where something goes wrong on purpose, because that is where the learning lives).
4. **What we actually did.** Links to the real code and decisions.
5. **Check your understanding.** Questions and small experiments.

## How the exercises think

In the age of AI, typing out code is no longer the skill. Judging it is. So the exercises bias toward the skills that survive:

- **Read and predict.** Read code, say what it does before running it, then verify. The most important exercise here.
- **Break and fix.** Diagnose something broken. The highest-value human skill left.
- **Change and observe.** Make one small change, watch what happens. Tiny writing, big learning.
- **Decide and defend.** Answer a design question in words before seeing our answer. Pure judgment practice.
- **Build small, rarely.** Occasionally write something tiny from scratch, then compare. Saved for moments where the concept *is* the point.
- **Supervise the machine.** Some exercises ask the AI to explain something, then ask *you* to find what it got wrong.

## Entries

0. [Before you start](00-prerequisites.md): the three tools you need, and how to prove they work.
1. [What is Conduit?](01-what-is-conduit.md): the big idea and the five pieces.
2. [How the queue works](02-how-the-queue-works.md): the to-do list, the bell, and the no-double-chore rule.
3. [How a chore actually runs](03-how-a-chore-actually-runs.md): the recipe, the run, the step receipts, and the first real webhook call.
4. [How a run survives a crash](04-how-a-run-survives-a-crash.md): at-least-once execution, resume from the ledger, and idempotency keys.
5. [How a step learns to knock politely](05-retry-policy-and-exponential-backoff.md): retry policy, exponential backoff with jitter, and honoring Retry-After.
6. [How the worker proves it is still alive](06-how-the-worker-proves-it-is-still-alive.md): lease heartbeats, ownership-conditional writes, and the zombie worker.
7. [How crashed jobs get rescued](07-how-crashed-jobs-get-rescued.md): the expired-job reaper, poison jobs, and automatic crash recovery.
8. [How dead jobs get a second chance](08-how-dead-jobs-get-a-second-chance.md): dead-letter visibility, replay with fresh budgets, and the alert hook.
9. [One tick, one run](09-one-tick-one-run.md): scheduler concurrency and duplicate prevention with an atomic tick claim.
10. [When the bell never rings](10-when-the-bell-never-rings.md): polling fallback for missed notifications.
11. [How workflows learned to choose](11-how-workflows-learned-to-choose.md): branching, skipped as a ledger state, and conditions on prior outputs.
