// Conduit verification suite: npm test
//
// Boots the real stack (API, worker, scheduler) against a scratch
// PostgreSQL database it creates and drops, then drives it over HTTP
// the way an operator would. No mocks, no simulated queue: retries,
// waits, webhook dedupe, secrets, and cancellation all run through
// the same code paths production uses.
//
// Needs a reachable Postgres whose role can CREATE DATABASE:
//   DATABASE_URL=postgresql://conduit@localhost:5432/conduit npm test
// The database named in DATABASE_URL is only used to create the
// scratch database next to it; it is never written to. Set
// CONDUIT_TEST_KEEP_DB=1 to keep the scratch database for debugging.

import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseDatabaseUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    console.error(`DATABASE_URL is not a valid URL: set it like postgresql://conduit@localhost:5432/conduit`);
    process.exit(2);
  }
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    console.error(`DATABASE_URL must start with postgresql:// or postgres://, got ${url.protocol}//`);
    process.exit(2);
  }
  return url;
}

const baseUrl = parseDatabaseUrl(
  process.env.DATABASE_URL ?? 'postgresql://conduit@localhost:5432/conduit',
);
const apiToken = `test-operator-${randomBytes(8).toString('hex')}`;
const secretsKey = randomBytes(32).toString('base64');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const children = [];
function start(name, entry, env) {
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.name = name;
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  child.exited = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      child.exitInfo = { code, signal, log: log.slice(-2000) };
      if (!child.expectedExit && (code !== 0 || signal)) {
        console.error(`[${name}] exited with ${code ?? signal}\n${child.exitInfo.log}`);
      }
      resolve(child.exitInfo);
    });
  });
  children.push(child);
  return child;
}

function deadChild() {
  return children.find((c) => c.exitInfo && !c.expectedExit && c.name !== 'migrate');
}

async function stopChildren() {
  for (const child of children) {
    if (!child.exitInfo) {
      child.expectedExit = true;
      child.kill('SIGTERM');
    }
  }
  await Promise.race([
    Promise.all(children.map((c) => c.exited)),
    sleep(3000),
  ]);
  for (const child of children) {
    if (!child.exitInfo) child.kill('SIGKILL');
    child.stdout.destroy();
    child.stderr.destroy();
  }
  await Promise.race([
    Promise.all(children.map((c) => c.exited)),
    sleep(1000),
  ]);
}

const hits = [];
const flakyCounts = new Map();
const receiver = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    hits.push({ path: u.pathname, tag: u.searchParams.get('tag'), headers: req.headers, body });
    const send = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (u.pathname === '/ok') return send(200, { ok: true });
    if (u.pathname === '/echo') return send(200, { headers: req.headers, body });
    if (u.pathname === '/bad-request') return send(400, { error: 'nope' });
    if (u.pathname === '/flaky') {
      const tag = u.searchParams.get('tag') ?? 'flaky';
      const n = (flakyCounts.get(tag) ?? 0) + 1;
      flakyCounts.set(tag, n);
      return n < 3 ? send(500, { error: 'try again' }) : send(200, { ok: true, attempt: n });
    }
    if (u.pathname === '/slow') {
      const ms = Number(u.searchParams.get('ms') ?? '5000');
      const t = setTimeout(() => send(200, { ok: true }), ms);
      res.on('close', () => clearTimeout(t));
      return;
    }
    return send(404, {});
  });
});

let apiBase = '';
let receiverBase = '';
async function api(pathname, opts = {}) {
  const { token = apiToken, ...rest } = opts;
  const res = await fetch(`${apiBase}${pathname}`, {
    ...rest,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(rest.headers ?? {}),
    },
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* keep null */ }
  return { status: res.status, data, text, headers: res.headers };
}

async function makeWorkflow(name, definition, extra = {}) {
  const { status, data } = await api('/workflows', {
    method: 'POST',
    body: JSON.stringify({ name, definition, ...extra }),
  });
  if (status !== 201) throw new Error(`create ${name} failed: ${status} ${JSON.stringify(data)}`);
  return data;
}

async function waitFor(fn, what, ms = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const dead = deadChild();
    if (dead) throw new Error(`${dead.name} exited while waiting for ${what}`);
    const value = await fn();
    if (value) return value;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function runAndWait(workflowId, input, want = ['succeeded', 'failed', 'cancelled']) {
  const { status, data } = await api(`/workflows/${workflowId}/run`, {
    method: 'POST',
    body: JSON.stringify(input ?? {}),
  });
  if (status !== 202) throw new Error(`run failed: ${status} ${JSON.stringify(data)}`);
  return waitFor(async () => {
    const { data: run } = await api(`/runs/${data.runId}`);
    return want.includes(run.status) ? run : null;
  }, `run ${data.runId} to reach ${want.join('/')}`);
}

const httpStep = (id, pathname, extra = {}) => ({
  id,
  type: 'http_request',
  config: { method: 'GET', url: `${receiverBase}${pathname}` },
  ...extra,
});
const manual = (steps, extra = {}) => ({ version: 1, trigger: { type: 'manual' }, steps, ...extra });

let scratchName = null;
let admin = null;
let pool = null;
let cleanupPromise = null;
let signalCode = 0;

function cleanup() {
  cleanupPromise ??= doCleanup();
  return cleanupPromise;
}

async function doCleanup() {
  await stopChildren();
  receiver.close();
  if (pool) await pool.end().catch(() => {});
  if (admin && scratchName && !process.env.CONDUIT_TEST_KEEP_DB) {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [scratchName],
    ).catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS "${scratchName}"`).catch(() => {});
  }
  if (admin) await admin.end().catch(() => {});
}

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(signal, () => {
    signalCode = code;
    cleanup().finally(() => process.exit(code));
  });
}

async function createScratchDatabase() {
  admin = new pg.Pool({
    connectionString: baseUrl.toString(),
    connectionTimeoutMillis: 5000,
  });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    scratchName = `conduit_test_${randomBytes(8).toString('hex')}`;
    try {
      await admin.query(`CREATE DATABASE "${scratchName}"`);
      return;
    } catch (err) {
      if (err.code === '42P04') continue;
      scratchName = null;
      const hint =
        err.code === '42501'
          ? 'the role in DATABASE_URL needs CREATEDB'
          : err.code === '3D000'
            ? 'the database named in DATABASE_URL does not exist'
            : err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND'
              ? 'Postgres is not reachable at DATABASE_URL'
              : 'check DATABASE_URL and that Postgres is running';
      console.error(
        `Could not create a scratch database: ${hint}. ` +
        `Original error: ${err.message || err.code || err}`,
      );
      await admin.end().catch(() => {});
      process.exit(2);
    }
  }
  console.error('Could not create a scratch database: name collisions on every attempt');
  await admin.end().catch(() => {});
  process.exit(2);
}

async function main() {
  await createScratchDatabase();
  const scratchUrl = new URL(baseUrl.toString());
  scratchUrl.pathname = `/${scratchName}`;

  try {
    pool = new pg.Pool({
      connectionString: scratchUrl.toString(),
      connectionTimeoutMillis: 5000,
    });
    const apiPort = await freePort();
    apiBase = `http://127.0.0.1:${apiPort}`;
    await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
    receiverBase = `http://127.0.0.1:${receiver.address().port}`;

    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: 'test',
      DOTENV_CONFIG_PATH: '/dev/null',
      DATABASE_URL: scratchUrl.toString(),
      CONDUIT_SECRETS_KEY: secretsKey,
      CONDUIT_API_TOKEN: apiToken,
      PORT: String(apiPort),
    };

    const migrate = start('migrate', 'src/lib/migrate.ts', env);
    const migrateExit = await migrate.exited;
    if (migrateExit.code !== 0) throw new Error(`migrate exited ${migrateExit.code}`);
    start('api', 'src/api/index.ts', env);
    start('worker', 'src/worker/index.ts', env);
    start('worker-2', 'src/worker/index.ts', env);
    start('scheduler', 'src/scheduler/index.ts', env);

    await waitFor(async () => {
      try {
        const res = await fetch(`${apiBase}/health`);
        return res.ok;
      } catch { return false; }
    }, 'api health', 30000);

    // Operator auth: health open, everything else needs the token.
    {
      const health = await fetch(`${apiBase}/health`);
      const noToken = await api('/workflows', { token: null });
      const wrong = await api('/workflows', { token: 'wrong-token' });
      const right = await api('/workflows');
      check('health is open, API needs the operator token',
        health.ok && noToken.status === 401 && wrong.status === 401 && right.status === 200,
        `${health.status}/${noToken.status}/${wrong.status}/${right.status}`);
    }

    // A manual run end to end, with the idempotency key on the wire.
    {
      const wf = await makeWorkflow('test-hello', manual([httpStep('ping', '/ok?tag=hello')]));
      const run = await runAndWait(wf.id, { from: 'npm test' });
      const hit = hits.find((h) => h.tag === 'hello');
      check('manual run succeeds and records the step',
        run.status === 'succeeded' && run.steps.length === 1 &&
        run.steps[0].status === 'succeeded' && run.steps[0].output.bodyJson.ok === true,
        JSON.stringify(run.steps));
      check('step sends a deterministic idempotency key',
        hit?.headers['idempotency-key'] === `${run.id}:0`,
        hit?.headers['idempotency-key']);
    }

    // Bad input is refused clearly, never stored half-way.
    {
      const badVersion = await api('/workflows', {
        method: 'POST',
        body: JSON.stringify({ name: 'bad', definition: { version: 2, steps: [] } }),
      });
      const badStep = await api('/workflows', {
        method: 'POST',
        body: JSON.stringify({ name: 'bad2', definition: manual([{ id: 'x', type: 'nope' }]) }),
      });
      const missing = await api('/workflows/11111111-1111-1111-1111-111111111111/run', {
        method: 'POST', body: '{}',
      });
      check('invalid definitions get 400, missing workflow 404',
        badVersion.status === 400 && badStep.status === 400 && missing.status === 404,
        `${badVersion.status}/${badStep.status}/${missing.status}`);
    }

    // Branching: a false condition records skipped, the run still succeeds.
    {
      const wf = await makeWorkflow('test-branch', manual([
        httpStep('first', '/ok?tag=branch'),
        httpStep('maybe', '/ok?tag=branch-skipped', {
          if: { step: 'first', path: 'bodyJson.ok', op: 'eq', value: false },
        }),
      ]));
      const run = await runAndWait(wf.id);
      check('false condition skips the step, run succeeds',
        run.status === 'succeeded' && run.steps[1].status === 'skipped' &&
        !hits.some((h) => h.tag === 'branch-skipped'),
        JSON.stringify(run.steps.map((s) => s.status)));
    }

    // Retries: 500s retry with the same key until success, 400 fails fast.
    {
      const wf = await makeWorkflow('test-retry', manual([httpStep('flaky', '/flaky?tag=retry')]));
      const run = await runAndWait(wf.id);
      const keys = hits.filter((h) => h.tag === 'retry').map((h) => h.headers['idempotency-key']);
      check('retryable failures retry and recover on attempt 3',
        run.status === 'succeeded' && run.steps[0].attempt === 3 &&
        keys.length === 3 && new Set(keys).size === 1,
        `attempt=${run.steps[0].attempt} keys=${keys.join(',')}`);

      const wf400 = await makeWorkflow('test-failfast', manual([httpStep('bad', '/bad-request?tag=ff')]));
      const run400 = await runAndWait(wf400.id);
      check('a 400 fails fast with the error recorded',
        run400.status === 'failed' && run400.steps[0].attempt === 1 &&
        hits.filter((h) => h.tag === 'ff').length === 1,
        `status=${run400.status} attempt=${run400.steps[0].attempt}`);
    }

    // Wait steps park the run without holding the worker.
    {
      const wf = await makeWorkflow('test-wait', manual([
        { id: 'pause', type: 'wait', config: { seconds: 2 } },
        httpStep('after', '/ok?tag=after-wait'),
      ]));
      const t0 = Date.now();
      const run = await runAndWait(wf.id);
      check('wait step delays then continues',
        run.status === 'succeeded' && Date.now() - t0 >= 1900 &&
        hits.some((h) => h.tag === 'after-wait'),
        `elapsed=${Date.now() - t0}ms`);
    }

    // Parallel branches both run and join.
    {
      const wf = await makeWorkflow('test-parallel', manual([{
        id: 'fan',
        type: 'parallel',
        config: {
          branches: [
            { steps: [httpStep('left', '/ok?tag=left')] },
            { steps: [httpStep('right', '/ok?tag=right')] },
          ],
        },
      }]));
      const run = await runAndWait(wf.id);
      const branchSteps = run.steps.filter((s) => s.step_id === 'left' || s.step_id === 'right');
      check('parallel branches run and join',
        run.status === 'succeeded' &&
        hits.some((h) => h.tag === 'left') && hits.some((h) => h.tag === 'right') &&
        branchSteps.length === 2 && branchSteps.every((s) => s.status === 'succeeded'),
        `${run.status} ${JSON.stringify(branchSteps.map((s) => s.status))}`);
    }

    // A join poll with two workers must requeue the parent job, never
    // the still-running branch job that shares its runId. Guessing the
    // newest running job for the run requeued the branch, fired it
    // again, and dead-lettered the parent through lease expiry.
    {
      const wf = await makeWorkflow('test-parallel-slow', manual([{
        id: 'fan',
        type: 'parallel',
        config: { branches: [{ steps: [{ id: 'slow', type: 'http_request', config: { method: 'GET', url: `${receiverBase}/slow?ms=12000&tag=join-slow`, timeoutSeconds: 60, timeoutMs: 60000 } }] }] },
      }]));
      const { data } = await api(`/workflows/${wf.id}/run`, { method: 'POST', body: '{}' });
      const jobsFor = async () => (await pool.query(
        `SELECT kind, status, claimed_by, attempts FROM jobs
         WHERE payload->>'runId' = $1 ORDER BY created_at`,
        [data.runId],
      )).rows;
      const branchRunning = await waitFor(async () => {
        const branch = (await jobsFor()).find((j) => j.kind === 'branch_run');
        return branch?.status === 'running' ? branch : null;
      }, 'slow branch to run');
      await pool.query(
        `UPDATE jobs SET run_at = now()
         WHERE kind = 'workflow_run' AND status = 'queued' AND payload->>'runId' = $1`,
        [data.runId],
      );
      await pool.query(`SELECT pg_notify('jobs', 'default')`);
      await waitFor(async () => {
        const parent = (await jobsFor()).find((j) => j.kind === 'workflow_run');
        return parent && parent.attempts >= 2 ? parent : null;
      }, 'parent join poll');
      await sleep(1500);
      const jobs = await jobsFor();
      const branch = jobs.find((j) => j.kind === 'branch_run');
      const parent = jobs.find((j) => j.kind === 'workflow_run');
      check('join poll requeues the parent, not the running branch',
        branch.status === 'running' && branch.claimed_by === branchRunning.claimed_by &&
        parent.status === 'queued',
        `branch=${branch.status} parent=${parent.status}`);
      const run = await waitFor(async () => {
        const { data: r } = await api(`/runs/${data.runId}`);
        return ['succeeded', 'failed', 'cancelled'].includes(r.status) ? r : null;
      }, 'slow parallel run to finish', 60000);
      check('slow parallel run succeeds, branch fired exactly once',
        run.status === 'succeeded' && hits.filter((h) => h.tag === 'join-slow').length === 1,
        `status=${run.status} hits=${hits.filter((h) => h.tag === 'join-slow').length} steps=${JSON.stringify(run.steps?.map((x) => [x.step_id, x.status, x.error]))}`);
    }

    // Webhook trigger: bearer, HMAC, wrong secret, event dedupe.
    {
      const wf = await makeWorkflow('test-hook', {
        version: 1, trigger: { type: 'webhook' }, steps: [httpStep('ping', '/ok?tag=hook')],
      });
      const secret = wf.webhook_secret;
      check('webhook workflow returns its secret once', typeof secret === 'string' && secret.length > 0);

      const wrong = await api(`/workflows/${wf.id}/trigger`, {
        method: 'POST', token: null, body: '{}',
        headers: { authorization: 'Bearer wrong' },
      });
      const bearer = await api(`/workflows/${wf.id}/trigger`, {
        method: 'POST', token: null, body: JSON.stringify({ event: 1 }),
        headers: { authorization: `Bearer ${secret}`, 'x-event-id': 'evt-1' },
      });
      const dupe = await api(`/workflows/${wf.id}/trigger`, {
        method: 'POST', token: null, body: JSON.stringify({ event: 1 }),
        headers: { authorization: `Bearer ${secret}`, 'x-event-id': 'evt-1' },
      });
      const rawBody = JSON.stringify({ event: 2 });
      const signature = createHmac('sha256', secret).update(rawBody).digest('hex');
      const hmac = await api(`/workflows/${wf.id}/trigger`, {
        method: 'POST', token: null, body: rawBody,
        headers: { 'x-webhook-signature-256': `sha256=${signature}`, 'x-event-id': 'evt-2' },
      });
      check('webhook accepts bearer and HMAC, refuses a wrong secret',
        wrong.status === 401 && bearer.status === 202 && hmac.status === 202,
        `${wrong.status}/${bearer.status}/${hmac.status}`);
      check('a repeated event id does not start a second run',
        dupe.status === 200 && dupe.data.deduped === true,
        `dupe=${dupe.status}`);
      await waitFor(async () => hits.filter((h) => h.tag === 'hook').length >= 2, 'hook runs');
      await sleep(1000);
      check('exactly two webhook runs executed',
        hits.filter((h) => h.tag === 'hook').length === 2,
        `hits=${hits.filter((h) => h.tag === 'hook').length}`);
    }

    // Secrets: interpolated at execution, redacted everywhere else.
    {
      const wf = await makeWorkflow('test-secrets', manual([{
        id: 'call',
        type: 'http_request',
        config: {
          method: 'GET',
          url: `${receiverBase}/echo?tag=secret`,
          headers: { 'x-api-key': '{{ secrets.API_KEY }}' },
        },
      }]));
      const secretValue = `s3cr3t-${randomBytes(6).toString('hex')}`;
      const set = await api(`/workflows/${wf.id}/secrets`, {
        method: 'POST', body: JSON.stringify({ name: 'API_KEY', value: secretValue }),
      });
      const list = await api(`/workflows/${wf.id}/secrets`);
      const run = await runAndWait(wf.id);
      const hit = hits.find((h) => h.tag === 'secret');
      check('secret is stored and interpolated on the wire',
        set.status === 201 && hit?.headers['x-api-key'] === secretValue,
        `set=${set.status}`);
      check('secret value never appears in API responses or run output',
        !list.text.includes(secretValue) && !JSON.stringify(run).includes(secretValue));
    }

    // Cron: a due schedule fires on its own through the scheduler.
    {
      const wf = await makeWorkflow('test-cron', {
        version: 1,
        trigger: { type: 'cron', cron: '* * * * *' },
        steps: [httpStep('tick', '/ok?tag=cron')],
      });
      await pool.query(
        `UPDATE workflows SET next_run_at = now() - interval '1 second' WHERE id = $1`,
        [wf.id],
      );
      await waitFor(async () => hits.some((h) => h.tag === 'cron'), 'cron run', 30000);
      check('scheduler fires a due cron workflow', true);
      await api(`/workflows/${wf.id}`, {
        method: 'PATCH', body: JSON.stringify({ schedulePaused: true }),
      });
    }

    // Cancellation stops a running run, rerun starts a fresh one.
    {
      const wf = await makeWorkflow('test-cancel', manual([httpStep('slow', '/slow?ms=8000&tag=cancel')]));
      const { data } = await api(`/workflows/${wf.id}/run`, { method: 'POST', body: '{}' });
      await waitFor(async () => hits.some((h) => h.tag === 'cancel'), 'slow step to start');
      const cancelled = await api(`/runs/${data.runId}/cancel`, { method: 'POST' });
      const run = await waitFor(async () => {
        const { data: r } = await api(`/runs/${data.runId}`);
        return r.status === 'cancelled' ? r : null;
      }, 'run to cancel', 15000);
      check('cancel stops a running run',
        cancelled.status === 200 && run.status === 'cancelled',
        `cancel=${cancelled.status}`);
    }
    {
      const wf = await makeWorkflow('test-rerun', manual([httpStep('ping', '/ok?tag=rerun')]));
      const first = await runAndWait(wf.id, { n: 1 });
      const rerun = await api(`/runs/${first.id}/rerun`, { method: 'POST', body: '{}' });
      const second = await waitFor(async () => {
        const { data: r } = await api(`/runs/${rerun.data.runId}`);
        return r.status === 'succeeded' ? r : null;
      }, 'rerun to succeed');
      check('rerun starts a fresh run with the same input',
        rerun.status === 202 && second.id !== first.id &&
        JSON.stringify(second.input) === JSON.stringify(first.input),
        `rerun=${rerun.status}`);
    }

    // Export, import, duplicate, delete: the lifecycle round trip.
    {
      const definition = manual([httpStep('ping', '/ok?tag=export')]);
      const wf = await makeWorkflow('test-export', definition);
      const exported = await api(`/workflows/${wf.id}/export`);
      const imported = await api('/workflows/import', {
        method: 'POST', body: JSON.stringify(exported.data),
      });
      const duplicated = await api(`/workflows/${wf.id}/duplicate`, { method: 'POST', body: '{}' });
      const canonical = (v) => Array.isArray(v)
        ? `[${v.map(canonical).join(',')}]`
        : v !== null && typeof v === 'object'
          ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
          : JSON.stringify(v);
      check('export then import creates a new workflow with the same definition',
        exported.status === 200 && imported.status === 201 && imported.data.id !== wf.id &&
        canonical(exported.data.definition) === canonical(definition) &&
        !exported.text.includes(wf.id) && !exported.text.includes('webhook_secret'),
        `${exported.status}/${imported.status}`);
      check('duplicate clones under a new id',
        duplicated.status === 201 && duplicated.data.id !== wf.id,
        `duplicate=${duplicated.status}`);
      const deleted = await api(`/workflows/${duplicated.data.id}`, { method: 'DELETE' });
      const gone = await api(`/workflows/${duplicated.data.id}/export`);
      check('delete removes the workflow',
        deleted.status === 200 && gone.status === 404,
        `${deleted.status}/${gone.status}`);
    }

    // Metrics reflect what just ran.
    {
      const metrics = await api('/metrics');
      check('metrics report run totals',
        metrics.status === 200 && Number(metrics.data?.totals?.runs ?? 0) > 0,
        JSON.stringify(metrics.data?.totals).slice(0, 200));
    }
  } finally {
    await cleanup();
  }

  const dead = deadChild();
  if (dead) check('every process stayed up for the whole run', false, `${dead.name} exited early`);
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch(async (err) => {
  await cleanup();
  if (signalCode) process.exit(signalCode);
  check('harness completed without crashing', false, err.message);
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(1);
});
