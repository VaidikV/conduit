import 'dotenv/config';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool, { retryOnDeadlock } from '../lib/db.js';
import { nextCronDate } from '../lib/cron.js';
import {
  JOB_GROUP_JOINS,
  deadGroupKeySql,
  replayDeadJob,
  replayDeadJobs,
} from '../lib/queue.js';
import {
  cancelRun,
  rerunRun,
  scheduleRun,
  triggerWorkflow,
  WorkflowNotFoundError,
  runInputError,
  validateDefinition,
} from '../lib/executor.js';
import {
  encryptSecretValue,
  validateSecretName,
  validateSecretValue,
  SecretsNotConfiguredError,
  warnIfPreviousKeySet,
  type EncryptedSecret,
} from '../lib/secrets.js';

/** Compare two secrets without leaking length or content through timing. */
function secretsEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

// The webhook trigger verifies HMAC signatures over the exact request
// bytes, so the JSON parser keeps the raw buffer on the request.
interface RawBodyRequest extends express.Request {
  rawBody?: Buffer;
}

/**
 * Verify a GitHub-style HMAC signature on a webhook delivery:
 * `X-Webhook-Signature-256: sha256=<hex>`, HMAC-SHA256 of the raw request
 * body keyed by the workflow's webhook secret. The signature proves the
 * sender holds the secret without sending it, and binds the signature to
 * the exact bytes delivered, so a tampered body fails. Malformed headers
 * and non-JSON bodies (no raw bytes captured) fail closed.
 */
function verifyWebhookSignature(
  rawBody: Buffer | undefined,
  secret: string | null,
  signature: string | undefined,
): boolean {
  if (signature === undefined || secret === null || rawBody === undefined) {
    return false;
  }
  if (!signature.startsWith('sha256=')) return false;
  const provided = Buffer.from(signature.slice('sha256='.length), 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

const app = express();

// Operator auth (phase 4, item 34): the API had no authentication at
// all, so anyone who could reach the port could create, run, edit,
// and delete workflows and read run inputs and outputs. Setting
// CONDUIT_API_TOKEN turns on a shared operator token: every API
// route then needs Authorization: Bearer <token>. Reads are guarded
// too, not just mutations, because definitions, run history, and
// secret names are exactly what an intruder would harvest first.
// Three exemptions, each deliberate: GET /health stays open for load
// balancers and uptime checks (it reports only up or down), the
// webhook trigger keeps its own per-workflow secret and HMAC rule,
// and the static UI shell serves without a token because it holds no
// data, the data behind it is what the token guards. Unset or empty
// means no auth, the local default every existing setup keeps. The
// comparison hashes both sides first, so timing leaks neither the
// token length nor a matching prefix. Auth runs before the body
// parsers, so an unauthenticated 10 MB import body is refused
// before it is read into memory.
const API_TOKEN = process.env.CONDUIT_API_TOKEN ?? '';
// A token no client can present is a silent lockout: header parsing
// trims surrounding whitespace, non-ASCII bytes never match, and a
// token past the header size limit gets a 431 before auth runs.
// Refuse to start instead of serving a permanently locked API.
if (API_TOKEN !== '' &&
    (API_TOKEN !== API_TOKEN.trim() || /[^\x20-\x7e]/.test(API_TOKEN) ||
     API_TOKEN.length > 8192)) {
  console.error(
    '[api] CONDUIT_API_TOKEN must be printable ASCII with no leading ' +
    'or trailing whitespace and at most 8192 characters; refusing to start');
  process.exit(1);
}
const API_TOKEN_HASH = API_TOKEN
  ? createHash('sha256').update(API_TOKEN).digest()
  : null;
const TRIGGER_PATH = /^\/workflows\/[0-9a-f-]{36}\/trigger\/?$/i;
app.use((req, res, next) => {
  if (API_TOKEN_HASH === null) {
    next();
    return;
  }
  const openShell = (req.method === 'GET' || req.method === 'HEAD') &&
    (req.path === '/' || req.path === '/index.html' || req.path === '/app.js');
  const openHealth = (req.method === 'GET' || req.method === 'HEAD') &&
    req.path === '/health';
  const openTrigger = req.method === 'POST' && TRIGGER_PATH.test(req.path);
  if (openShell || openHealth || openTrigger) {
    next();
    return;
  }
  const header = req.header('authorization') ?? '';
  const match = /^Bearer (.+)$/i.exec(header);
  const provided = match
    ? createHash('sha256').update(match[1]).digest()
    : null;
  if (provided === null || !timingSafeEqual(provided, API_TOKEN_HASH)) {
    res.set('WWW-Authenticate', 'Bearer realm="conduit"');
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  next();
});
// Import reads a whole export file, pretty-printed, so it gets a
// larger body limit than the 100kb default every other route keeps:
// a definition near the create limit exports past 100kb once the
// envelope and indentation land, and a large stored definition
// pretty-prints to megabytes. Its round trip must not 413, so the
// cap sits at 10 MB, far past any hand-written workflow.
// This parser runs first for the import path only; the global one
// below sees the body already parsed and skips it.
app.use(
  '/workflows/import',
  express.json({
    limit: '10mb',
    strict: false,
    verify: (req, _res, buf) => {
      (req as RawBodyRequest).rawBody = buf;
    },
  }),
);
app.use(
  express.json({
    // strict: false so a scalar JSON body ("hello", 42) is a valid run
    // input for manual and webhook triggers instead of a misleading
    // "not valid JSON" 400. Object-expecting handlers validate fields,
    // and noBodyError rejects scalars on no-body endpoints.
    strict: false,
    verify: (req, _res, buf) => {
      (req as RawBodyRequest).rawBody = buf;
    },
  }),
);

// Control plane: the single-page UI lives in public/ at the repo root and is
// served by the API itself, so one process is the whole product. No build step.
const publicDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'public',
);
app.use(express.static(publicDir));

// Every :id in this API is a UUID primary key. A malformed id can never
// match a row, so answer 404 here instead of letting Postgres throw a
// cast error inside an async handler, which Express 4 does not catch and
// which used to take the whole API process down on a single bad URL.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
app.param('id', (_req, res, next, id) => {
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  next();
});

// Express 4 does not catch rejected promises from async handlers: one
// transient DB error would take the whole API process down. Every route
// handler goes through handle(), which forwards rejections to the error
// middleware at the bottom of this file.
type AsyncHandler = (
  req: express.Request,
  res: express.Response,
) => Promise<void>;
function handle(fn: AsyncHandler): express.RequestHandler {
  return (req, res, next) => {
    fn(req, res).catch(next);
  };
}

/**
 * The action endpoints (cancel, single and batch replay) take no body and
 * no stray parameters: an ignored field or query key would mean acting on
 * a wider scope than the operator asked for. A non-JSON body is rejected
 * too, since the JSON parser would otherwise silently drop it. Returns an
 * error message, or null when the request is clean. `allowedQuery` names
 * the query keys the endpoint actually reads. Re-run is the one action
 * with a body: an optional edited input, parsed just as strictly below.
 */
/**
 * Query keys as they arrived in the URL, not as the query parser kept
 * them. The parser silently drops keys like the empty key and
 * __proto__, so a strictness check over req.query alone would wave
 * ?__proto__=x through as if no parameter was passed. Decoding follows
 * the parser: + is a space, percent escapes decode, and a key that
 * cannot decode stays raw and therefore unknown.
 */
function queryKeys(req: express.Request): string[] {
  // Slice from the first ?, not split: a ? inside a value is data, and
  // parameters after a later & are still parameters the parser reads,
  // so they must stay visible to the strictness check.
  const at = req.url.indexOf('?');
  const qs = at === -1 ? '' : req.url.slice(at + 1);
  if (qs.length === 0) return [];
  return qs.split('&').map((pair) => {
    const raw = pair.split('=')[0];
    try {
      return decodeURIComponent(raw.replaceAll('+', ' '));
    } catch {
      return raw;
    }
  });
}

function unknownQueryParam(
  req: express.Request,
  allowedQuery: string[],
): string | null {
  const unknown = queryKeys(req).find((k) => !allowedQuery.includes(k));
  return unknown === undefined ? null : unknown;
}

// Did a body actually arrive, and was it JSON? A chunked body carries
// no content-length, so transfer-encoding is body evidence too. Media
// types are case-insensitive.
function bodyEvidence(req: express.Request): { hasBody: boolean; isJson: boolean } {
  const length = Number(req.header('content-length') ?? 0);
  const hasBody = length > 0 || req.header('transfer-encoding') !== undefined;
  const type = (req.header('content-type') ?? '').split(';')[0].trim().toLowerCase();
  return { hasBody, isJson: type === 'application/json' };
}

function noBodyError(req: express.Request, allowedQuery: string[]): string | null {
  const unknown = queryKeys(req).filter((k) => !allowedQuery.includes(k));
  if (unknown.length > 0) return `unknown query parameter: ${unknown[0]}`;
  const { hasBody, isJson } = bodyEvidence(req);
  if (hasBody && !isJson) {
    return 'this endpoint takes no body';
  }
  // Any parsed body counts, scalar and null included, except the empty
  // object body-parser leaves when there was no body at all.
  const isEmptyObject =
    req.body !== null &&
    typeof req.body === 'object' &&
    !Array.isArray(req.body) &&
    Object.keys(req.body).length === 0;
  if (hasBody && !isEmptyObject) {
    return 'this endpoint takes no body';
  }
  return null;
}

// One name rule for create, patch, and duplicate: a non-blank string
// Postgres text can actually hold. A NUL or lone surrogate used to
// sail past the blank check and 500 at insert time.
function badStringChar(value: string): string | null {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 0) return 'NUL';
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return 'lone surrogates';
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return 'lone surrogates';
    }
  }
  return null;
}

function workflowNameError(name: unknown): string | null {
  if (typeof name !== 'string' || name.trim().length === 0) {
    return 'name must be a non-empty string';
  }
  const bad = badStringChar(name);
  return bad === null ? null : `name cannot contain ${bad}`;
}

// A definition must store as sent, the run-input rule: an extra field
// carrying a NUL, a lone surrogate, or a number past the double range
// used to 500 at insert or silently store as null. The depth bound
// matches inputs too.
function definitionStoreError(definition: unknown): string | null {
  const err = runInputError(definition);
  return err === null ? null : err.replace(/^input/, 'definition');
}

function webhookSecretError(secret: unknown): string | null {
  if (typeof secret !== 'string' || secret.length === 0 || secret.length > 255) {
    return 'webhookSecret must be a non-empty string of at most 255 characters';
  }
  const bad = badStringChar(secret);
  return bad === null ? null : `webhookSecret cannot contain ${bad}`;
}

// Export filename slug: the workflow name reduced to a safe file
// name. Accents fold to their base letters, every run of anything
// else (spaces, slashes, quotes, emoji, CJK) becomes one hyphen, and
// a name with nothing slug-able left falls back to "workflow". The
// cap keeps a very long name from producing a filename the
// filesystem rejects. The result is plain ASCII, so the
// Content-Disposition header needs no encoding dance.
function exportSlug(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/, '');
  return slug.length > 0 ? slug : 'workflow';
}

// jsonb returns keys in its own order (steps first), which buries
// the trigger in an exported file a human may read or hand-edit.
// Version, trigger, then the rest, steps last: the edit dialog
// order. Shallow only: nested step config keeps its stored shape.
function orderedDefinition(definition: unknown): unknown {
  if (definition === null || typeof definition !== 'object' ||
      Array.isArray(definition)) {
    return definition;
  }
  const def = definition as Record<string, unknown>;
  // fromEntries, not assignment: a stored "__proto__" field must
  // survive as data, where out[key] = value would set the
  // prototype and silently drop the field from the export.
  const entries: Array<[string, unknown]> = [];
  for (const key of ['version', 'trigger']) {
    if (key in def) entries.push([key, def[key]]);
  }
  for (const key of Object.keys(def)) {
    if (key !== 'version' && key !== 'trigger' && key !== 'steps') {
      entries.push([key, def[key]]);
    }
  }
  if ('steps' in def) entries.push(['steps', def.steps]);
  return Object.fromEntries(entries);
}

const JOB_STATUSES = ['queued', 'claimed', 'running', 'succeeded', 'failed', 'dead', 'cancelled'];
const JOB_COLUMNS =
  'id, queue, kind, status, attempts, max_attempts, replay_count, payload, claimed_by, created_at, updated_at';

app.get('/health', handle(async (req, res) => {
  const unknownHealth = unknownQueryParam(req, []);
  if (unknownHealth !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknownHealth}` });
    return;
  }
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, db: 'up' });
  } catch {
    res.status(503).json({ ok: false, db: 'down' });
  }
}));

// Workflow search and filter (phase 4, item 12): as the pile grows, the
// list needs a way to find one workflow. ?search= is a case-insensitive
// substring match on the name, ?trigger= narrows to one trigger kind,
// and both combine. Strict like GET /jobs: an unknown parameter is a
// 400, because a typo silently ignored would list everything when the
// operator asked for a slice. The search text is literal, never a LIKE
// pattern: %, _, and \ in it are escaped, so searching "100%" finds a
// name containing 100%, not every name containing 100.
const WORKFLOW_TRIGGERS = ['manual', 'cron', 'webhook'];
app.get('/workflows', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, ['search', 'trigger']);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  if (req.query.search !== undefined && typeof req.query.search !== 'string') {
    res.status(400).json({ error: 'search must be a single string' });
    return;
  }
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  if (search.includes('\0')) {
    res.status(400).json({ error: 'search must not contain a NUL byte' });
    return;
  }
  if ([...search].length > 200) {
    res.status(400).json({ error: 'search must be at most 200 characters' });
    return;
  }
  if (
    req.query.trigger !== undefined &&
    (typeof req.query.trigger !== 'string' ||
      !WORKFLOW_TRIGGERS.includes(req.query.trigger))
  ) {
    res.status(400).json({ error: 'trigger must be manual, cron, or webhook' });
    return;
  }
  const trigger = typeof req.query.trigger === 'string' ? req.query.trigger : null;
  const conditions: string[] = [];
  const params: string[] = [];
  if (search.length > 0) {
    params.push(`%${search.replace(/[\\%_]/g, '\\$&')}%`);
    conditions.push(`name ILIKE $${params.length} ESCAPE '\\'`);
  }
  if (trigger === 'manual') {
    // Manual is the default everywhere else in the system: a missing
    // trigger or type means manual, and rows written before validation
    // tightened can carry odd types. The three filters partition the
    // list, so manual is everything that is not cron or webhook, and no
    // workflow is invisible to every filter while labeled manual.
    conditions.push(
      `(definition -> 'trigger' ->> 'type' IS DISTINCT FROM 'cron'
        AND definition -> 'trigger' ->> 'type' IS DISTINCT FROM 'webhook')`,
    );
  } else if (trigger !== null) {
    params.push(trigger);
    conditions.push(`definition -> 'trigger' ->> 'type' = $${params.length}`);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows } = await pool.query(
    `SELECT id, name, definition, next_run_at, schedule_paused, version FROM workflows ${where}
     ORDER BY name, id`,
    params,
  );
  res.json(rows);
}));

// Export every workflow (phase 4, item 35): one bundle file is the
// backup and migration shape export-one cannot be, because carrying
// twenty workflows to a new instance one file at a time is where
// one gets forgotten. Same envelope version, same entry shape as a
// single export minus the per-file exportedAt: name and definition
// only, no ids, no secrets, no history, ordered by name so two
// exports of the same instance diff cleanly. Definitions export
// verbatim, legacy rows included, the item 32 rule. The filename
// carries the UTC date, because a backup file named by its day is
// the one an operator can tell from yesterday's at a glance.
app.get('/workflows/export-all', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, []);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  const { rows } = await pool.query(
    'SELECT name, definition FROM workflows ORDER BY name, id',
  );
  const now = new Date();
  const envelope = {
    conduitExportVersion: 1,
    exportedAt: now.toISOString(),
    workflows: rows.map((row) => {
      const wf = row as { name: string; definition: unknown };
      return { name: wf.name, definition: orderedDefinition(wf.definition) };
    }),
  };
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.set(
    'Content-Disposition',
    `attachment; filename="conduit-export-${now.toISOString().slice(0, 10)}.conduit.json"`,
  );
  res.set('Cache-Control', 'no-store');
  res.send(`${JSON.stringify(envelope, null, 2)}\n`);
}));

app.post('/workflows', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, []);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  const { name, definition, webhookSecret, schedulePaused } = req.body ?? {};
  const nameError = workflowNameError(name);
  if (nameError) {
    res.status(400).json({ error: name === undefined ? 'name is required' : nameError });
    return;
  }
  if (schedulePaused !== undefined && typeof schedulePaused !== 'boolean') {
    res.status(400).json({ error: 'schedulePaused must be a boolean' });
    return;
  }
  const defStoreError = definitionStoreError(definition);
  if (defStoreError) {
    res.status(400).json({ error: defStoreError });
    return;
  }
  try {
    validateDefinition(definition);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'invalid definition' });
    return;
  }
  // Webhook-triggered workflows carry their own shared secret. The author
  // may supply one, or one is generated. It is returned once, here, and
  // never in list responses.
  const isWebhook = (definition as { trigger?: { type?: string } })?.trigger?.type === 'webhook';
  if (schedulePaused && (definition as { trigger?: { type?: string } })?.trigger?.type !== 'cron') {
    res.status(400).json({ error: 'schedulePaused only applies to cron-triggered workflows' });
    return;
  }
  let secret: string | null = null;
  if (isWebhook) {
    if (webhookSecret !== undefined) {
      const secretError = webhookSecretError(webhookSecret);
      if (secretError) {
        res.status(400).json({ error: secretError });
        return;
      }
      secret = webhookSecret;
    } else {
      secret = randomBytes(32).toString('hex');
    }
  }
  const { rows } = await pool.query(
    `INSERT INTO workflows (name, definition, webhook_secret, schedule_paused)
     VALUES ($1, $2, $3, $4)
     RETURNING id, name, definition, webhook_secret, schedule_paused, version`,
    [name, JSON.stringify(definition), secret, schedulePaused === true],
  );
  const wf = rows[0] as Record<string, unknown>;
  // The secret is shown once, at creation. GET /workflows never returns it.
  res.status(201).json(
    secret !== null
      ? { id: wf.id, name: wf.name, definition: wf.definition, schedule_paused: wf.schedule_paused, version: wf.version, webhook_secret: secret }
      : { id: wf.id, name: wf.name, definition: wf.definition, schedule_paused: wf.schedule_paused, version: wf.version },
  );
}));

// Workflow update (phase 4, item 2): a workflow can be changed after
// creation without recreating it and losing its id and history. Any of
// name, definition, and webhookSecret may be updated; at least one must be
// present. A definition replace is validated exactly like creation,
// including the cron expression. The executor reads the definition live
// from the workflows table when a run starts (and again on resume), so an
// update takes effect for the next run and for any queued run that has not
// started yet; a run already executing keeps the definition it loaded.
// Changing the definition resets next_run_at: the old schedule is
// meaningless under the new trigger, and the scheduler treats NULL as due
// and computes the next occurrence from now. Changing away from a webhook
// trigger clears the stored secret; changing to one keeps the existing
// secret, or generates one (returned once, like creation) when there is
// none. A stored secret is never returned, only a newly set one.
// schedulePaused (phase 4, item 28) pauses the cron schedule without
// touching the definition: the scheduler claim itself checks the flag,
// so no tick is claimed after the pause commits. Resuming sets
// next_run_at to the next occurrence from now, so missed ticks never
// backfill and resume itself fires nothing. Manual
// runs and webhook deliveries ignore the flag.
app.patch('/workflows/:id', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, []);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  const { name, definition, webhookSecret, schedulePaused, expectedVersion } = req.body ?? {};
  const hasName = name !== undefined;
  const hasDefinition = definition !== undefined;
  const hasSecret = webhookSecret !== undefined;
  const hasPaused = schedulePaused !== undefined;
  if (!hasName && !hasDefinition && !hasSecret && !hasPaused) {
    res.status(400).json({ error: 'nothing to update: pass name, definition, webhookSecret, or schedulePaused' });
    return;
  }
  if (hasName) {
    const nameError = workflowNameError(name);
    if (nameError) {
      res.status(400).json({ error: nameError });
      return;
    }
  }
  if (expectedVersion !== undefined &&
      (!Number.isInteger(expectedVersion) || expectedVersion < 1)) {
    res.status(400).json({ error: 'expectedVersion must be a positive integer' });
    return;
  }
  if (hasDefinition) {
    const defStoreError = definitionStoreError(definition);
    if (defStoreError) {
      res.status(400).json({ error: defStoreError });
      return;
    }
    try {
      validateDefinition(definition);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'invalid definition' });
      return;
    }
  }
  if (hasSecret) {
    const secretError = webhookSecretError(webhookSecret);
    if (secretError) {
      res.status(400).json({ error: secretError });
      return;
    }
  }
  if (hasPaused && typeof schedulePaused !== 'boolean') {
    res.status(400).json({ error: 'schedulePaused must be a boolean' });
    return;
  }
  // Read-compute-write under the row lock: two overlapping PATCHes
  // (a Pause tap racing a rename in another tab) must serialize, or
  // the second writer rewrites name, definition, secret, and pause
  // from its stale read and silently undoes the first.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT id, name, definition, webhook_secret, schedule_paused, version FROM workflows WHERE id = $1 FOR UPDATE',
      [req.params.id],
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'workflow not found' });
      return;
    }
    const wf = rows[0] as Record<string, unknown>;
    // Optimistic concurrency (ADR-038): an editor that loaded version
    // N can require it, so a save from a stale dialog conflicts
    // instead of silently overwriting another tab. The check sits
    // under the row lock, so it cannot race the write it guards.
    if (expectedVersion !== undefined && wf.version !== expectedVersion) {
      await client.query('ROLLBACK');
      res.status(409).json({
        error: 'workflow changed since it was loaded, cancel and reopen to see the latest',
      });
      return;
    }
    const newDefinition = (hasDefinition ? definition : wf.definition) as {
      trigger?: { type?: string; cron?: string; timezone?: string };
    };
    const newTrigger = newDefinition.trigger?.type;
    const oldTrigger = (wf.definition as { trigger?: { type?: string } }).trigger?.type;
    if (hasPaused && schedulePaused && newTrigger !== 'cron') {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'schedulePaused only applies to cron-triggered workflows' });
      return;
    }
    if (hasSecret && newTrigger !== 'webhook') {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'webhookSecret only applies to webhook-triggered workflows' });
      return;
    }
    let secret: string | null = wf.webhook_secret as string | null;
    let secretIsNew = false;
    if (newTrigger === 'webhook') {
      if (hasSecret) {
        secret = webhookSecret;
        secretIsNew = true;
      } else if (secret === null) {
        secret = randomBytes(32).toString('hex');
        secretIsNew = true;
      }
    } else if (oldTrigger === 'webhook') {
      secret = null;
    }
    const wasPaused = wf.schedule_paused === true;
    const paused =
      newTrigger !== 'cron' ? false : hasPaused ? schedulePaused : wasPaused;
    const resumed = wasPaused && !paused && newTrigger === 'cron';
    let resumeNext: Date | null = null;
    if (resumed && typeof newDefinition.trigger?.cron === 'string') {
      try {
        resumeNext = nextCronDate(
          newDefinition.trigger.cron,
          newDefinition.trigger.timezone,
        );
      } catch {
        resumeNext = null;
      }
    }
    const { rows: urows } = await client.query(
      `UPDATE workflows
       SET name = $2,
           definition = $3,
           webhook_secret = $4,
           schedule_paused = $6,
           next_run_at = CASE
             WHEN $7 THEN $8::timestamptz
             WHEN $5 THEN NULL
             ELSE next_run_at END,
           version = version + 1,
           updated_at = now()
       WHERE id = $1
       RETURNING id, name, definition, next_run_at, schedule_paused, version`,
      [
        req.params.id,
        hasName ? name : wf.name,
        JSON.stringify(newDefinition),
        secret,
        hasDefinition,
        paused,
        resumed,
        resumeNext,
      ],
    );
    await client.query('COMMIT');
    const updated = urows[0] as Record<string, unknown>;
    res.json(
      secretIsNew ? { ...updated, webhook_secret: secret } : updated,
    );
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}));

// Duplicate a workflow (phase 4, item 29): clone the definition under
// a new id, the create-flow answer to recreating a near-identical
// workflow by hand. The definition copies verbatim, legacy rows
// included: it is already stored, and re-validating would make some
// workflows uncopyable for a rule they predate. What does not copy is
// identity and credentials: a webhook clone gets a fresh secret
// (returned once, like creation) and named secrets stay behind, so a
// clone never silently shares the original's keys. Run history stays
// behind too. A cron clone starts paused: two copies of a schedule
// firing side by side is almost never what duplicate meant, and
// Resume is one tap when it is. The default name is "<name>-copy",
// then "-copy-2", "-copy-3": an advisory lock on the base name
// serializes concurrent duplicates so two clones racing for the
// default cannot land on the same one. An explicit name is used as
// given, taken or not, like creation.
app.post('/workflows/:id/duplicate', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, []);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  const { hasBody, isJson } = bodyEvidence(req);
  if (hasBody && !isJson) {
    res.status(400).json({ error: 'duplicate body must be JSON' });
    return;
  }
  const body = hasBody ? req.body : {};
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ error: 'duplicate body must be an object' });
    return;
  }
  const unknownField = Object.keys(body).find((k) => k !== 'name');
  if (unknownField !== undefined) {
    res.status(400).json({ error: `unknown field: ${unknownField}` });
    return;
  }
  if (body.name !== undefined) {
    const nameError = workflowNameError(body.name);
    if (nameError) {
      res.status(400).json({ error: nameError });
      return;
    }
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT name, definition FROM workflows WHERE id = $1 FOR SHARE',
      [req.params.id],
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'workflow not found' });
      return;
    }
    const source = rows[0] as { name: string; definition: unknown };
    let name = body.name as string | undefined;
    if (name === undefined) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `duplicate:${source.name}`,
      ]);
      const { rows: taken } = await client.query(
        'SELECT name FROM workflows WHERE name = $1 OR name LIKE $2',
        [`${source.name}-copy`, `${source.name.replace(/[\\%_]/g, '\\$&')}-copy-%`],
      );
      const names = new Set(taken.map((r) => (r as { name: string }).name));
      name = `${source.name}-copy`;
      for (let n = 2; names.has(name); n++) {
        name = `${source.name}-copy-${n}`;
      }
    }
    const triggerType = (source.definition as { trigger?: { type?: string } })
      ?.trigger?.type;
    const secret = triggerType === 'webhook'
      ? randomBytes(32).toString('hex')
      : null;
    const { rows: inserted } = await client.query(
      `INSERT INTO workflows (name, definition, webhook_secret, schedule_paused)
       VALUES ($1, $2, $3, $4)
       RETURNING id, name, definition, schedule_paused, version`,
      [name, JSON.stringify(source.definition), secret, triggerType === 'cron'],
    );
    await client.query('COMMIT');
    const wf = inserted[0] as Record<string, unknown>;
    res.status(201).json(
      secret !== null ? { ...wf, webhook_secret: secret } : wf,
    );
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}));

// Export a workflow (phase 4, item 32): the portable counterpart
// to duplicate, which stays inside this instance. The envelope is
// deliberately small: a format version, when it was exported, the
// name, and the definition. No id (identity belongs to this
// instance), no webhook secret, no named secrets, no run history,
// and no schedule state beyond what the definition itself carries,
// so the file is safe to share, commit, or carry to another
// instance. The definition exports verbatim, legacy rows included,
// the duplicate rule: what is stored is what the file says, and
// import is where validation happens. The response is an
// attachment with a slugified filename, so a browser saves it as
// "<name>.conduit.json" instead of rendering it.
app.get('/workflows/:id/export', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, []);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  const { rows } = await pool.query(
    'SELECT name, definition FROM workflows WHERE id = $1',
    [req.params.id],
  );
  if (rows.length === 0) {
    res.status(404).json({ error: 'workflow not found' });
    return;
  }
  const wf = rows[0] as { name: string; definition: unknown };
  const envelope = {
    conduitExportVersion: 1,
    exportedAt: new Date().toISOString(),
    name: wf.name,
    definition: orderedDefinition(wf.definition),
  };
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.set(
    'Content-Disposition',
    `attachment; filename="${exportSlug(wf.name)}.conduit.json"`,
  );
  res.set('Cache-Control', 'no-store');
  res.send(`${JSON.stringify(envelope, null, 2)}\n`);
}));


// Import a workflow (phase 4, item 33): the other half of export.
// The envelope creates a brand new workflow under a new id, with
// the name and definition validated exactly as creation validates
// them, store-as-sent guards included, so a hand-edited file gets
// the same clear 400s a hand-written create would. Only three
// fields are read: conduitExportVersion, name, and definition.
// Everything else in the file is ignored and never stored, secret
// looking fields included, so credentials cannot ride in through
// an import: a webhook import gets a fresh generated secret
// returned once, like create and duplicate, and named secrets
// must be re-entered. A cron import starts paused, the duplicate
// rule, so importing a schedule beside the original never
// double-fires it silently; Resume is one tap. The name is kept
// as exported: names are not unique here, and the label rules
// already disambiguate twins.
app.post('/workflows/import', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, []);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  const { hasBody, isJson } = bodyEvidence(req);
  if (hasBody && !isJson) {
    res.status(400).json({ error: 'import body must be JSON' });
    return;
  }
  // The JSON parser decodes bytes lossily, so invalid UTF-8 would
  // import with replacement characters baked into names and steps.
  // An export file is UTF-8 text; refuse anything else whole.
  const rawBody = (req as RawBodyRequest).rawBody;
  if (rawBody !== undefined) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
    } catch {
      res.status(400).json({ error: 'import body must be valid UTF-8 JSON' });
      return;
    }
  }
  const body = hasBody ? req.body : null;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ error: 'import body must be a conduit export object' });
    return;
  }
  if (body.conduitExportVersion !== 1) {
    res.status(400).json({
      error: typeof body.conduitExportVersion === 'number'
        ? `unsupported conduit export version: ${body.conduitExportVersion} (expected 1)`
        : 'conduitExportVersion must be 1',
    });
    return;
  }
  // Bundle import (phase 4, item 35): the export-all file comes
  // back through the same door. All or nothing: every entry
  // validates before any row is written, then one transaction
  // inserts the lot, because a half-restored backup that reports
  // success is worse than a refused one. Each entry follows the
  // single-import rules exactly: name and definition validated like
  // creation, extra fields ignored and never stored, webhook gets a
  // fresh secret returned once, cron starts paused. A file carrying
  // both shapes is refused as ambiguous rather than guessed at.
  if ('workflows' in body) {
    if ('name' in body || 'definition' in body) {
      res.status(400).json({
        error: 'import file has both a single workflow and a workflows bundle; send one shape',
      });
      return;
    }
    if (!Array.isArray(body.workflows)) {
      res.status(400).json({ error: 'workflows must be an array' });
      return;
    }
    if (body.workflows.length === 0) {
      res.status(400).json({ error: 'workflows bundle is empty, nothing to import' });
      return;
    }
    if (body.workflows.length > 500) {
      res.status(400).json({ error: 'workflows bundle holds at most 500 workflows' });
      return;
    }
    const entries: Array<{ name: string; definition: unknown }> = [];
    for (let i = 0; i < body.workflows.length; i++) {
      const entry = body.workflows[i];
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        res.status(400).json({ error: `workflows[${i}] must be an object with name and definition` });
        return;
      }
      const nameError = workflowNameError(entry.name);
      if (nameError) {
        res.status(400).json({
          error: entry.name === undefined
            ? `workflows[${i}]: name is required`
            : `workflows[${i}]: ${nameError}`,
        });
        return;
      }
      const defStoreError = definitionStoreError(entry.definition);
      if (defStoreError) {
        res.status(400).json({ error: `workflows[${i}]: ${defStoreError}` });
        return;
      }
      try {
        validateDefinition(entry.definition);
      } catch (err) {
        res.status(400).json({
          error: `workflows[${i}]: ${err instanceof Error ? err.message : 'invalid definition'}`,
        });
        return;
      }
      entries.push({ name: entry.name as string, definition: entry.definition });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const imported: Array<Record<string, unknown>> = [];
      for (const entry of entries) {
        const triggerType = (entry.definition as { trigger?: { type?: string } })
          ?.trigger?.type;
        const secret = triggerType === 'webhook'
          ? randomBytes(32).toString('hex')
          : null;
        const { rows } = await client.query(
          `INSERT INTO workflows (name, definition, webhook_secret, schedule_paused)
           VALUES ($1, $2, $3, $4)
           RETURNING id, name, definition, schedule_paused, version`,
          [entry.name, JSON.stringify(entry.definition), secret, triggerType === 'cron'],
        );
        const wf = rows[0] as Record<string, unknown>;
        imported.push(secret !== null ? { ...wf, webhook_secret: secret } : wf);
      }
      await client.query('COMMIT');
      res.status(201).json({ imported, count: imported.length });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    return;
  }
  const nameError = workflowNameError(body.name);
  if (nameError) {
    res.status(400).json({
      error: body.name === undefined ? 'name is required' : nameError,
    });
    return;
  }
  const defStoreError = definitionStoreError(body.definition);
  if (defStoreError) {
    res.status(400).json({ error: defStoreError });
    return;
  }
  try {
    validateDefinition(body.definition);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'invalid definition',
    });
    return;
  }
  const triggerType = (body.definition as { trigger?: { type?: string } })
    ?.trigger?.type;
  const secret = triggerType === 'webhook'
    ? randomBytes(32).toString('hex')
    : null;
  const { rows } = await pool.query(
    `INSERT INTO workflows (name, definition, webhook_secret, schedule_paused)
     VALUES ($1, $2, $3, $4)
     RETURNING id, name, definition, schedule_paused, version`,
    [body.name, JSON.stringify(body.definition), secret, triggerType === 'cron'],
  );
  const wf = rows[0] as Record<string, unknown>;
  res.status(201).json(
    secret !== null ? { ...wf, webhook_secret: secret } : wf,
  );
}));

// Delete a workflow (phase 4, item 31): the lifecycle create,
// duplicate, and edit left behind. Delete is hard and total: the
// workflow, its run history, step receipts, run events, named
// secrets, webhook deliveries, parallel joins, and every job tied to
// its runs, dead letters included, go in one transaction. Keeping
// orphan history would leave metrics and dead letters naming a
// workflow that no longer exists, and a soft delete would make every
// list, trigger, and scheduler query carry a hidden-row rule forever.
//
// The one refusal is active work. A running run (queued, waiting, or
// executing: the status covers all three) or a queued, claimed, or
// running job tied to a finished run gets a 409, because deleting
// under a worker cannot recall an in-flight HTTP call and would turn
// its next ledger write into a foreign-key failure. Cancel the run
// or let it finish, then delete. The workflow row lock is the
// serialization point: starts hold it shared in scheduleRun, edits
// and scheduler claims take it exclusively, so delete either sees
// the work those actions created or commits first and they answer
// not found. Run rows lock next, then job rows. A replay racing
// delete does not take the workflow lock, so either it revives the
// run first and delete refuses it as active, or delete commits
// first and the replay finds its job gone. Lock order against
// replay and the
// reaper can deadlock, so the transaction retries like cancel does.
//
// expectedVersion is the edit dialog rule (ADR-038) for a destructive
// action: the UI sends the version it showed in the confirm, and a
// workflow edited after the dialog opened conflicts instead of
// being deleted under a stale name. It is optional for API callers.
app.delete('/workflows/:id', handle(async (req, res) => {
  const bodyError = noBodyError(req, ['expectedVersion']);
  if (bodyError) {
    res.status(400).json({
      error: bodyError === 'this endpoint takes no body'
        ? 'delete takes no body; use the expectedVersion query parameter'
        : bodyError,
    });
    return;
  }
  let expectedVersion: number | null = null;
  if (req.query.expectedVersion !== undefined) {
    const raw = req.query.expectedVersion;
    if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw) ||
        Number(raw) > 2147483647) {
      res.status(400).json({ error: 'expectedVersion must be a positive integer' });
      return;
    }
    expectedVersion = Number(raw);
  }
  type DeleteResult =
    | { status: 404 }
    | { status: 409; error: string; activeRuns?: number; activeJobs?: number }
    | {
        status: 200;
        id: string;
        name: string;
        deletedRuns: number;
        deletedJobs: number;
        deletedDeadJobs: number;
        deletedSecrets: number;
      };
  const result = await retryOnDeadlock(async (): Promise<DeleteResult> => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        'SELECT id, name, version FROM workflows WHERE id = $1 FOR UPDATE',
        [req.params.id],
      );
      if (rows.length === 0) {
        await client.query('ROLLBACK');
        return { status: 404 };
      }
      const wf = rows[0] as { id: string; name: string; version: number };
      if (expectedVersion !== null && wf.version !== expectedVersion) {
        await client.query('ROLLBACK');
        return {
          status: 409,
          error: 'workflow changed since it was loaded, cancel and reopen to see the latest',
        };
      }
      // Lock and count in aggregate: a long history should not haul
      // every run and job id into memory just to delete it. The locks
      // are the point, the counts are the receipt.
      const { rows: runRows } = await client.query(
        `WITH locked AS (
           SELECT status FROM workflow_runs
           WHERE workflow_id = $1 ORDER BY id FOR UPDATE
         )
         SELECT count(*) AS total,
                count(*) FILTER (WHERE status = 'running') AS active
         FROM locked`,
        [wf.id],
      );
      const deletedRuns = Number(runRows[0].total);
      const activeRuns = Number(runRows[0].active);
      if (activeRuns > 0) {
        await client.query('ROLLBACK');
        return {
          status: 409,
          error: 'workflow has an active run, cancel it or let it finish before deleting',
          activeRuns,
        };
      }
      const { rows: jobRows } = await client.query(
        `WITH locked AS (
           SELECT status FROM jobs
           WHERE lower(payload->>'runId') IN (
             SELECT id::text FROM workflow_runs WHERE workflow_id = $1
           )
           ORDER BY id FOR UPDATE
         )
         SELECT count(*) AS total,
                count(*) FILTER (WHERE status = 'dead') AS dead,
                count(*) FILTER (
                  WHERE status IN ('queued', 'claimed', 'running')
                ) AS active
         FROM locked`,
        [wf.id],
      );
      const deletedJobs = Number(jobRows[0].total);
      const deletedDeadJobs = Number(jobRows[0].dead);
      const activeJobs = Number(jobRows[0].active);
      if (activeJobs > 0) {
        await client.query('ROLLBACK');
        return {
          status: 409,
          error: 'workflow has an active job, wait for it to finish or be reaped before deleting',
          activeJobs,
        };
      }
      const { rows: secretRows } = await client.query(
        'SELECT count(*) AS n FROM secrets WHERE workflow_id = $1',
        [wf.id],
      );
      await client.query(
        `DELETE FROM jobs
         WHERE lower(payload->>'runId') IN (
           SELECT id::text FROM workflow_runs WHERE workflow_id = $1
         )`,
        [wf.id],
      );
      // Migration 023 makes these cascades; deleting explicitly
      // states the full scope in one place and covers rows tied to
      // this workflow by either key.
      await client.query('DELETE FROM webhook_deliveries WHERE workflow_id = $1', [wf.id]);
      await client.query(
        `DELETE FROM parallel_joins
         WHERE run_id IN (SELECT id FROM workflow_runs WHERE workflow_id = $1)`,
        [wf.id],
      );
      await client.query('DELETE FROM workflow_runs WHERE workflow_id = $1', [wf.id]);
      await client.query('DELETE FROM workflows WHERE id = $1', [wf.id]);
      await client.query('COMMIT');
      return {
        status: 200,
        id: wf.id,
        name: wf.name,
        deletedRuns,
        deletedJobs,
        deletedDeadJobs,
        deletedSecrets: Number(secretRows[0].n),
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
  if (result.status === 404) {
    res.status(404).json({ error: 'workflow not found' });
    return;
  }
  if (result.status === 409) {
    res.status(409).json({
      error: result.error,
      ...(result.activeRuns === undefined ? {} : { activeRuns: result.activeRuns }),
      ...(result.activeJobs === undefined ? {} : { activeJobs: result.activeJobs }),
    });
    return;
  }
  res.json({
    deleted: true,
    id: result.id,
    name: result.name,
    deletedRuns: result.deletedRuns,
    deletedJobs: result.deletedJobs,
    deletedDeadJobs: result.deletedDeadJobs,
    deletedSecrets: result.deletedSecrets,
  });
}));

// Manual run (phase 4, item 26): the request body is the run input,
// whole, null, scalar, and array included, and no body is an empty
// object. Strict like the other operator actions: a stray query key
// or a non-JSON body is a 400, because a silently dropped body would
// start the run with {} while looking like it took the input sent.
app.post('/workflows/:id/run', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, []);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  const { hasBody, isJson } = bodyEvidence(req);
  if (hasBody && !isJson) {
    res.status(400).json({ error: 'run body must be JSON' });
    return;
  }
  const { rows } = await pool.query('SELECT id, name FROM workflows WHERE id = $1', [
    req.params.id,
  ]);
  if (rows.length === 0) {
    res.status(404).json({ error: 'workflow not found' });
    return;
  }
  // Caller-controlled input must store as sent (runInputError): the
  // depth bound definitions get, plus finite numbers and strings
  // jsonb can hold, so nothing silently stores as something else.
  const inputError = runInputError(req.body);
  if (inputError) {
    res.status(400).json({ error: inputError });
    return;
  }
  try {
    const { runId, jobId } = await scheduleRun({
      workflowId: req.params.id,
      workflowName: rows[0].name as string,
      trigger: 'manual',
      input: req.body,
    });
    res.status(202).json({ runId, jobId, workflowId: req.params.id });
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) {
      res.status(404).json({ error: 'workflow not found' });
      return;
    }
    throw err;
  }
}));

// Last manual input (phase 4, item 27): what the Run dialog prefills.
// Server-side from the newest hand-started run, manual or re-run, so
// the prefill follows the workflow across browsers and devices and a
// re-run with an edited input counts, because that edit was the last
// input a person chose by hand. Cron and webhook inputs never prefill:
// nobody typed those. found is explicit because null is a real input
// a person can choose, and it must not read as "nothing yet".
app.get('/workflows/:id/last-manual-input', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, []);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  const { rows } = await pool.query(
    `SELECT r.id AS run_id, r.input, r.trigger, r.started_at
     FROM workflows w
     LEFT JOIN LATERAL (
       SELECT id, input, trigger, started_at FROM workflow_runs
       WHERE workflow_id = w.id AND trigger IN ('manual', 'rerun')
       ORDER BY started_at DESC, id DESC
       LIMIT 1
     ) r ON true
     WHERE w.id = $1`,
    [req.params.id],
  );
  if (rows.length === 0) {
    res.status(404).json({ error: 'workflow not found' });
    return;
  }
  const row = rows[0] as Record<string, unknown>;
  if (row.run_id === null) {
    res.json({ found: false });
    return;
  }
  res.json({
    found: true,
    input: row.input,
    runId: row.run_id,
    trigger: row.trigger,
    startedAt: row.started_at,
  });
}));

// Webhook trigger: the outside world starts a run. Authenticates either
// with the workflow's shared secret (X-Webhook-Secret header, or a Bearer
// token) or with an HMAC signature over the raw body
// (X-Webhook-Signature-256: sha256=<hex>), which proves the sender holds
// the secret without sending it and fails on a tampered body. Deliveries
// are deduplicated by event id (X-Event-Id header, or Idempotency-Key).
// A repeat returns the original run instead of starting a second one.
// The request body becomes the run's input.
app.post('/workflows/:id/trigger', handle(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT id, name, definition, webhook_secret FROM workflows WHERE id = $1',
    [req.params.id],
  );
  if (rows.length === 0) {
    res.status(404).json({ error: 'workflow not found' });
    return;
  }
  const wf = rows[0] as Record<string, unknown>;
  const triggerType = (wf.definition as { trigger?: { type?: string } })?.trigger?.type;
  if (triggerType !== 'webhook') {
    res.status(400).json({ error: 'workflow is not webhook-triggered' });
    return;
  }
  const headerSecret =
    req.header('x-webhook-secret') ??
    req.header('authorization')?.replace(/^Bearer /i, '');
  const storedSecret = wf.webhook_secret as string | null;
  const bearerOk =
    headerSecret !== undefined &&
    storedSecret !== null &&
    secretsEqual(headerSecret, storedSecret);
  const signatureOk = verifyWebhookSignature(
    (req as RawBodyRequest).rawBody,
    storedSecret,
    req.header('x-webhook-signature-256'),
  );
  if (!bearerOk && !signatureOk) {
    res.status(401).json({ error: 'invalid webhook secret or signature' });
    return;
  }
  const eventId =
    req.header('x-event-id') ?? req.header('idempotency-key') ?? undefined;
  if (eventId !== undefined && (eventId.length === 0 || eventId.length > 255)) {
    res.status(400).json({ error: 'event id must be 1 to 255 characters' });
    return;
  }
  const inputError = runInputError(req.body);
  if (inputError) {
    res.status(400).json({ error: inputError });
    return;
  }
  let result;
  try {
    result = await triggerWorkflow({
      workflowId: req.params.id,
      workflowName: wf.name as string,
      eventId,
      input: req.body,
    });
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) {
      res.status(404).json({ error: 'workflow not found' });
      return;
    }
    throw err;
  }
  res.status(result.deduped ? 200 : 202).json({
    runId: result.runId,
    jobId: result.jobId,
    workflowId: req.params.id,
    deduped: result.deduped,
  });
}));

// Secrets (phase 3, decision 7): named values encrypted at rest with
// envelope encryption, interpolated as {{ secrets.NAME }} at execution time
// only. The value is accepted here and never returned by any endpoint: list
// responses carry names and timestamps only, and the workflow responses
// never include secrets at all.
app.post('/workflows/:id/secrets', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, []);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  const { rows: existing } = await pool.query(
    'SELECT id FROM workflows WHERE id = $1', [req.params.id]);
  if (existing.length === 0) {
    res.status(404).json({ error: 'workflow not found' });
    return;
  }
  const { name, value } = req.body ?? {};
  try {
    validateSecretName(name);
    validateSecretValue(value);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'invalid secret' });
    return;
  }
  let encrypted: EncryptedSecret;
  try {
    encrypted = encryptSecretValue(value as string);
  } catch (err) {
    if (err instanceof SecretsNotConfiguredError) {
      res.status(503).json({ error: err.message });
      return;
    }
    throw err;
  }
  // Shared workflow lock, the scheduleRun rule: a secret save racing
  // delete either lands first (and is deleted with the workflow) or
  // waits and answers not found, never a foreign-key 500.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT id FROM workflows WHERE id = $1 FOR SHARE',
      [req.params.id],
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'workflow not found' });
      return;
    }
    const { rows: srows } = await client.query(
      `INSERT INTO secrets (workflow_id, name, iv, ciphertext, wrapped_dek, wrapped_dek_iv)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (workflow_id, name) DO UPDATE
         SET iv = EXCLUDED.iv,
             ciphertext = EXCLUDED.ciphertext,
             wrapped_dek = EXCLUDED.wrapped_dek,
             wrapped_dek_iv = EXCLUDED.wrapped_dek_iv,
             updated_at = now()
       RETURNING name, created_at, updated_at`,
      [req.params.id, name, encrypted.iv, encrypted.ciphertext, encrypted.wrappedDek, encrypted.wrappedDekIv],
    );
    await client.query('COMMIT');
    res.status(201).json(srows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}));

app.get('/workflows/:id/secrets', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, []);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  const { rows } = await pool.query('SELECT id FROM workflows WHERE id = $1', [
    req.params.id,
  ]);
  if (rows.length === 0) {
    res.status(404).json({ error: 'workflow not found' });
    return;
  }
  const { rows: srows } = await pool.query(
    `SELECT name, created_at, updated_at FROM secrets
     WHERE workflow_id = $1 ORDER BY name`,
    [req.params.id],
  );
  res.json(srows);
}));

app.delete('/workflows/:id/secrets/:name', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, []);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  const { rowCount } = await pool.query(
    `DELETE FROM secrets WHERE workflow_id = $1 AND name = $2`,
    [req.params.id, req.params.name],
  );
  if (rowCount === 0) {
    res.status(404).json({ error: 'secret not found' });
    return;
  }
  res.json({ deleted: req.params.name });
}));

// Observability (phase 3, decision 9): per-workflow counts, durations, and
// failure rates, aggregated from the run_events table. A workflow with no
// runs appears with zeros. Optional ?workflowId= narrows to one workflow.
// ?sort=name (the default) orders by name then id; ?sort=failures puts the
// workflows that are failing first (phase 4, item 17). ?window=24h|7d|30d
// aggregates only events inside that trailing window, so old failures stop
// ranking forever; the default window=all is the old all-time numbers
// (phase 4, item 20).
app.get('/metrics', handle(async (req, res) => {
  // Strict like GET /jobs: a typo'd workflowId silently ignored would
  // report every workflow when the operator asked for one.
  const unknown = unknownQueryParam(req, ['workflowId', 'sort', 'window']);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  if (
    req.query.workflowId !== undefined &&
    (typeof req.query.workflowId !== 'string' ||
      !UUID_RE.test(req.query.workflowId))
  ) {
    res.status(400).json({ error: 'workflowId must be a UUID' });
    return;
  }
  if (
    req.query.sort !== undefined &&
    req.query.sort !== 'name' &&
    req.query.sort !== 'failures'
  ) {
    res.status(400).json({ error: 'sort must be name or failures' });
    return;
  }
  const windowParam = req.query.window ?? 'all';
  if (
    windowParam !== '24h' &&
    windowParam !== '7d' &&
    windowParam !== '30d' &&
    windowParam !== 'all'
  ) {
    res.status(400).json({ error: 'window must be 24h, 7d, 30d, or all' });
    return;
  }
  const workflowId =
    typeof req.query.workflowId === 'string' ? req.query.workflowId : null;
  // The window bounds come from the database clock, the same clock that
  // stamps run_events.created_at: [now - window, now], so a future-dated
  // event is not in the last 7 days. All three reads run in one
  // REPEATABLE READ transaction, one snapshot: under READ COMMITTED each
  // statement sees newly committed events, and the totals average could
  // describe events the totals count never saw.
  const intervals: Record<string, string> = {
    '24h': '24 hours',
    '7d': '7 days',
    '30d': '30 days',
  };
  // Failures first: most failed runs on top, then the higher failure
  // rate, so a workflow failing every run outranks one failing the
  // same count out of hundreds. The rate is an exact numeric fraction,
  // not a float, so near-equal rates never swap on rounding. Name then
  // id breaks every remaining tie, the ADR-022 stability rule, so rows
  // only move when the numbers behind them move.
  const orderBy =
    req.query.sort === 'failures'
      ? `COUNT(*) FILTER (WHERE e.event_type = 'run_failed') DESC,
         (COUNT(*) FILTER (WHERE e.event_type = 'run_failed'))::numeric
           / NULLIF(COUNT(*) FILTER (WHERE e.event_type IN ('run_succeeded', 'run_failed')), 0)
           DESC NULLS LAST,
         w.name, w.id`
      : 'w.name, w.id';
  const client = await pool.connect();
  let cutoff: Date | null = null;
  let rows;
  let drows;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    let until: Date | null = null;
    if (windowParam !== 'all') {
      const { rows: crows } = await client.query(
        `SELECT now() AS until, now() - $1::interval AS cutoff`,
        [intervals[windowParam as string]],
      );
      until = crows[0].until;
      cutoff = crows[0].cutoff;
    }
    const params = [workflowId, cutoff, until];
    ({ rows } = await client.query(
    `SELECT w.id AS workflow_id, w.name AS workflow_name,
       COUNT(*) FILTER (WHERE e.event_type = 'run_succeeded') AS runs_succeeded,
       COUNT(*) FILTER (WHERE e.event_type = 'run_failed') AS runs_failed,
       COUNT(*) FILTER (WHERE e.event_type = 'run_cancelled') AS runs_cancelled,
       COUNT(*) FILTER (WHERE e.event_type IN ('step_succeeded', 'step_failed', 'step_skipped', 'step_timeout')) AS steps,
       COUNT(*) FILTER (WHERE e.event_type = 'step_failed') AS step_failures,
       COUNT(*) FILTER (WHERE e.event_type = 'step_timeout') AS timeouts,
       COUNT(*) FILTER (WHERE e.event_type = 'step_skipped') AS steps_skipped,
       ROUND(AVG(e.duration_ms) FILTER (WHERE e.event_type IN ('run_succeeded', 'run_failed', 'run_cancelled')))::int AS avg_duration_ms,
       ROUND(percentile_cont(0.95) WITHIN GROUP (ORDER BY e.duration_ms) FILTER (WHERE e.event_type IN ('run_succeeded', 'run_failed', 'run_cancelled')))::int AS p95_duration_ms
     FROM workflows w
     LEFT JOIN run_events e ON e.workflow_id = w.id
       AND ($2::timestamptz IS NULL OR e.created_at >= $2)
       AND ($3::timestamptz IS NULL OR e.created_at <= $3)
     WHERE ($1::uuid IS NULL OR w.id = $1)
     GROUP BY w.id, w.name
     ORDER BY ${orderBy}`,
      params,
    ));
    ({ rows: drows } = await client.query(
      `SELECT ROUND(AVG(duration_ms))::int AS avg_ms,
         ROUND(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms))::int AS p95_ms
       FROM run_events
       WHERE ($1::uuid IS NULL OR workflow_id = $1)
         AND ($2::timestamptz IS NULL OR created_at >= $2)
         AND ($3::timestamptz IS NULL OR created_at <= $3)
         AND event_type IN ('run_succeeded', 'run_failed', 'run_cancelled')`,
      params,
    ));
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  const workflows = rows.map((r) => {
    const succeeded = Number(r.runs_succeeded);
    const failed = Number(r.runs_failed);
    const cancelled = Number(r.runs_cancelled);
    const runs = succeeded + failed + cancelled;
    return {
      workflowId: r.workflow_id,
      workflowName: r.workflow_name,
      runs,
      succeeded,
      failed,
      cancelled,
      failureRate: succeeded + failed === 0 ? 0 : failed / (succeeded + failed),
      avgDurationMs: r.avg_duration_ms === null ? null : Number(r.avg_duration_ms),
      p95DurationMs: r.p95_duration_ms === null ? null : Number(r.p95_duration_ms),
      steps: Number(r.steps),
      stepFailures: Number(r.step_failures),
      timeouts: Number(r.timeouts),
      stepsSkipped: Number(r.steps_skipped),
    };
  });
  const totals = workflows.reduce(
    (acc, w) => ({
      runs: acc.runs + w.runs,
      succeeded: acc.succeeded + w.succeeded,
      failed: acc.failed + w.failed,
      cancelled: acc.cancelled + w.cancelled,
      steps: acc.steps + w.steps,
      stepFailures: acc.stepFailures + w.stepFailures,
      timeouts: acc.timeouts + w.timeouts,
    }),
    { runs: 0, succeeded: 0, failed: 0, cancelled: 0, steps: 0, stepFailures: 0, timeouts: 0 },
  );
  res.json({
    generatedAt: new Date().toISOString(),
    window: windowParam,
    windowStart: cutoff === null ? null : cutoff.toISOString(),
    workflows,
    totals: {
      ...totals,
      failureRate: totals.succeeded + totals.failed === 0 ? 0 : totals.failed / (totals.succeeded + totals.failed),
      avgDurationMs: drows[0].avg_ms === null ? null : Number(drows[0].avg_ms),
      p95DurationMs: drows[0].p95_ms === null ? null : Number(drows[0].p95_ms),
    },
  });
}));

// Run status filter (phase 4, item 13): the run list shows the 20 most
// recent runs, so a failure older than 20 newer runs was unreachable
// from the list. ?status= narrows in SQL, before the LIMIT, so it
// returns the 20 most recent runs of that status however deep they
// sit. Filtering the fetched page in the UI would only ever hide rows,
// never reveal older ones. Strict like GET /workflows: an unknown
// parameter, a repeated status, or a status outside the run lifecycle
// is a 400, because a typo silently ignored would list everything when
// the operator asked for the failures. Each row also carries
// duration_ms, computed on the database clock so browser clock skew
// cannot make it negative: finished minus started for a finished run,
// elapsed so far for a running one, null for a finished run with no
// finished_at (a legacy row must not grow a fake duration forever).
//
// Run list pagination (phase 4, item 15): ?limit= (1 to 500, default
// 20) and ?cursor= page through the whole history. The cursor is a
// keyset position, the (started_at, id) of the last row of the page,
// returned in the X-Next-Cursor header when more rows exist and
// absent on the last page. Keyset, not offset: a run inserted between
// pages shifts every offset by one, so offset page two would repeat a
// row from page one, while a keyset position names a place in the
// order and the walk continues exactly after it. The body stays the
// bare array it always was, so existing clients keep working and only
// pagers read the header. The cursor carries started_at at full
// microsecond precision, because the JSON timestamps in the body are
// milliseconds and a cursor built from those would skip runs that
// started inside the same millisecond as the page boundary. A cursor
// is only a position: it is not tied to a workflow or a status, and
// using one with a different filter pages that filter from that
// position. Malformed cursors are a 400, never a silent restart from
// the first page, which would hand back rows the caller already saw.
const RUN_STATUSES = ['running', 'succeeded', 'failed', 'cancelled'];
// Shared by the run list and the run detail, so the two never disagree
// about how long a run took.
const RUN_DURATION_SQL = `CASE
         WHEN status = 'running'
           THEN GREATEST(0, ROUND(EXTRACT(EPOCH FROM (now() - started_at)) * 1000))::bigint
         WHEN finished_at IS NOT NULL
           THEN GREATEST(0, ROUND(EXTRACT(EPOCH FROM (finished_at - started_at)) * 1000))::bigint
       END AS duration_ms`;
// Cursor times are ISO with a signed extended year when the year
// leaves 0001 to 9999: -000100 is 100 BC, +010000 is the year 10000.
// Generation and validation must agree on the whole timestamptz
// range, or a page boundary on a BC or far-future row would emit a
// cursor the next page rejects, or worse, one that names a different
// instant and loops the walk. There is no year zero in this
// numbering: 1 BC is -000001 and AD 1 is 0001, which is how Postgres
// extract(year) counts, and leap years follow the astronomical year
// (extract year plus one for BC), so 5 BC is a leap year and 4 BC is
// not.
const CURSOR_TIME_RE =
  /^([+-]\d{6}|\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;
interface PageCursor {
  i: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  micros: number;
}
// A cursor time must be a real instant, not just digit-shaped:
// Postgres would reject month 13 or Feb 30 with a cast error, and a
// bad cursor is a 400, not a 500.
function parseCursorTime(s: string): Omit<PageCursor, 'i'> | null {
  const m = CURSOR_TIME_RE.exec(s);
  if (!m) return null;
  const year = Number(m[1]);
  const [month, day, hour, minute, second, micros] = m.slice(2, 8).map(Number);
  // Canonical sign: a signed year only outside 0001 to 9999, so one
  // instant has one cursor spelling.
  if (year === 0 || (m[1].startsWith('+') && year <= 9999) ||
      (m[1].startsWith('-') && year >= 0) ||
      (!m[1].startsWith('+') && !m[1].startsWith('-') && year < 1)) {
    return null;
  }
  // The timestamptz range: 4713 BC to the end of AD 294276.
  if (year < -4713 || year > 294276) return null;
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const astro = year < 0 ? year + 1 : year;
  const leap = astro % 4 === 0 && (astro % 100 !== 0 || astro % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > daysInMonth[month - 1]) return null;
  return { year, month, day, hour, minute, second, micros };
}

function parsePageCursor(raw: unknown): PageCursor | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 200) {
    return null;
  }
  // Canonical base64url only: Buffer.from silently ignores characters
  // outside the alphabet, so check the shape and that re-encoding the
  // decoded bytes reproduces the input exactly.
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  const bytes = Buffer.from(raw, 'base64url');
  if (bytes.toString('base64url') !== raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const keys = Object.keys(parsed).sort();
  if (keys.length !== 2 || keys[0] !== 'i' || keys[1] !== 's') return null;
  const { s, i } = parsed as { s: unknown; i: unknown };
  if (typeof s !== 'string') return null;
  const time = parseCursorTime(s);
  if (time === null) return null;
  if (typeof i !== 'string' || !UUID_RE.test(i)) return null;
  return { ...time, i };
}

// The limit rule shared by every paged or bounded list (run list, job
// list, batch replay): an integer 1 to 500, absent means the endpoint
// default, anything else (repeated, signed, decimal, empty) is a 400
// rather than a silent clamp that returns a different page size than
// the caller asked for. Returns null on a bad limit.
function parseLimitParam(raw: unknown, fallback: number): number | null {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const limit = parseInt(raw, 10);
  return limit < 1 || limit > 500 ? null : limit;
}

// Cursor timestamp for one timestamptz column, at full microsecond
// precision with the signed extended year parseCursorTime accepts.
// Shared by the run list (started_at) and the job list (updated_at)
// so generation can never drift between the two pagers.
function cursorTsSql(column: string): string {
  return `(CASE
          WHEN extract(year from ${column} AT TIME ZONE 'UTC') < 0
            THEN '-' || lpad(abs(extract(year from ${column} AT TIME ZONE 'UTC'))::int::text, 6, '0')
          WHEN extract(year from ${column} AT TIME ZONE 'UTC') > 9999
            THEN '+' || lpad(extract(year from ${column} AT TIME ZONE 'UTC')::int::text, 6, '0')
          ELSE lpad(extract(year from ${column} AT TIME ZONE 'UTC')::int::text, 4, '0')
        END || to_char(${column} AT TIME ZONE 'UTC', '-MM-DD"T"HH24:MI:SS.US"Z"'))`;
}

// The eight cursor parameters both pagers bind, in order: the bound
// is rebuilt with make_timestamptz from validated components, never
// cast from the cursor string, because a cast would read a signed
// year as a timezone displacement. Microseconds ride an interval so
// no float ever rounds the boundary. A null year means no cursor.
function cursorParams(cursor: PageCursor | null): (number | string | null)[] {
  return [
    cursor?.year ?? null, cursor?.month ?? null, cursor?.day ?? null,
    cursor?.hour ?? null, cursor?.minute ?? null, cursor?.second ?? null,
    cursor?.micros ?? null, cursor?.i ?? null,
  ];
}

// Put the next-page cursor on the response when the query found one
// row past the page, and return the page itself. An exact-fit last
// page gets no header.
function sendPageCursor(
  res: express.Response,
  rows: Record<string, unknown>[],
  limit: number,
): Record<string, unknown>[] {
  // Pagination state rides the header, not the body, and a 304 can
  // add a header to a cached response but never remove one: when the
  // window body is byte-identical and only the next cursor has
  // disappeared (batch replay drains oldest first, so this is the
  // common shrink), a cached cursor would survive every tick and
  // the UI would claim more pages forever. Paged responses are
  // never stored.
  res.set('Cache-Control', 'no-store');
  const page = rows.slice(0, limit);
  if (rows.length > limit) {
    const last = page[page.length - 1];
    res.set(
      'X-Next-Cursor',
      Buffer.from(JSON.stringify({ s: last.cursor_ts, i: last.id })).toString('base64url'),
    );
  }
  return page;
}

app.get('/workflows/:id/runs', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, ['status', 'limit', 'cursor']);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  if (
    req.query.status !== undefined &&
    (typeof req.query.status !== 'string' ||
      !RUN_STATUSES.includes(req.query.status))
  ) {
    res.status(400).json({
      error: 'status must be running, succeeded, failed, or cancelled',
    });
    return;
  }
  const status = typeof req.query.status === 'string' ? req.query.status : null;
  const limit = parseLimitParam(req.query.limit, 20);
  if (limit === null) {
    res.status(400).json({ error: 'limit must be an integer between 1 and 500' });
    return;
  }
  let cursor: PageCursor | null = null;
  if (req.query.cursor !== undefined) {
    cursor = parsePageCursor(req.query.cursor);
    if (cursor === null) {
      res.status(400).json({ error: 'cursor is not a valid page cursor' });
      return;
    }
  }
  // Fetch one row past the page: its existence is what puts a next
  // cursor on the response, so an exact-fit last page has none.
  const { rows } = await pool.query(
    `SELECT id, workflow_id, trigger, status, started_at, finished_at, deadline_at, rerun_of,
       ${cursorTsSql('started_at')} AS cursor_ts,
       ${RUN_DURATION_SQL}
     FROM workflow_runs
     WHERE workflow_id = $1 AND ($2::text IS NULL OR status = $2)
       AND ($3::int IS NULL OR (started_at, id) <
         (make_timestamptz($3, $4, $5, $6, $7, $8, 'UTC') + ($9::int * INTERVAL '1 microsecond'),
          $10::uuid))
     ORDER BY started_at DESC, id DESC LIMIT $11`,
    [req.params.id, status, ...cursorParams(cursor), limit + 1],
  );
  const page = sendPageCursor(res, rows, limit);
  // Exact history size rides the header, the dead-letter rule: the
  // delete confirm names how many runs go with the workflow, and a
  // page length cannot say that past the limit.
  const { rows: countRows } = await pool.query(
    `SELECT count(*) AS n FROM workflow_runs
     WHERE workflow_id = $1 AND ($2::text IS NULL OR status = $2)`,
    [req.params.id, status],
  );
  res.set('X-Total-Count', String(countRows[0].n));
  // duration_ms is a bigint in SQL (a run can wait past the int range
  // of milliseconds), which pg hands back as a string. Numbers are
  // exact here for any plausible duration, so convert at the edge.
  // cursor_ts is page machinery, not row data, so it stays off the wire.
  res.json(
    page.map(({ cursor_ts: _cursorTs, ...r }) => ({
      ...r,
      duration_ms: r.duration_ms === null ? null : Number(r.duration_ms),
    })),
  );
}));

app.get('/runs/:id', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, []);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  const { rows } = await pool.query(
    `SELECT *, ${RUN_DURATION_SQL} FROM workflow_runs WHERE id = $1`,
    [req.params.id],
  );
  if (rows.length === 0) {
    res.status(404).json({ error: 'run not found' });
    return;
  }
  const steps = await pool.query(
    `SELECT id, step_id, step_index, status, attempt, input, output, error,
            started_at, finished_at
     FROM step_executions WHERE run_id = $1 ORDER BY step_index`,
    [req.params.id],
  );
  res.json({
    ...rows[0],
    duration_ms: rows[0].duration_ms === null ? null : Number(rows[0].duration_ms),
    steps: steps.rows,
  });
}));

// Run cancellation (phase 4, item 8): stop a queued or running run and
// every job that belongs to it. The run, its jobs, its in-flight step, and
// a waiting parallel join flip to cancelled in one transaction; a worker
// mid-step aborts its fetch or backoff within about half a second and no
// later step starts. Cancelling an already-cancelled run is a no-op 200,
// so a double click is harmless; a run that already succeeded or failed
// is a 400, because that history cannot be unwritten.
app.post('/runs/:id/cancel', handle(async (req, res) => {
  const bodyError = noBodyError(req, []);
  if (bodyError) {
    res.status(400).json({ error: bodyError === 'this endpoint takes no body' ? 'cancel takes no body' : bodyError });
    return;
  }
  const result = await cancelRun(req.params.id);
  if (!result.ok) {
    if (result.reason === 'not_found') {
      res.status(404).json({ error: 'run not found' });
      return;
    }
    res.status(400).json({ error: `run already ${result.status}, it cannot be cancelled` });
    return;
  }
  res.json({
    id: req.params.id.toLowerCase(),
    status: 'cancelled',
    alreadyCancelled: result.alreadyCancelled,
    cancelledJobs: result.cancelledJobIds,
  });
}));

// Re-run a finished run (phase 4, item 9): a fresh run of the same
// workflow with the same input, recorded on the run row since migration
// 014, using the workflow's current definition. Every step fires again
// with new idempotency keys; that is what distinguishes a re-run from a
// dead-letter replay, which resumes the original run from its ledger.
// A running run is a 400, because re-running it would silently duplicate
// work in flight: cancel it first, or wait for it to finish.
//
// The operator may edit the input first (phase 4, item 25): the body is
// optional, and {"input": ...} replaces the copied input whole, null
// and scalars included, so presence of the field is the edit, never
// its truthiness. No body, or an empty object, is the old same-input
// re-run. Anything else is strict like the other actions: an unknown
// field, a non-object body, a non-JSON body, or a stray query key is a
// 400, because an ignored edit would re-run the wrong input while
// looking like it took the right one. The edited input gets the same
// store-as-sent rules as a manual or webhook input (runInputError).
app.post('/runs/:id/rerun', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, []);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  const { hasBody, isJson } = bodyEvidence(req);
  if (hasBody && !isJson) {
    res.status(400).json({ error: 'rerun body must be JSON' });
    return;
  }
  let override: { input: unknown } | undefined;
  if (hasBody) {
    const body = req.body as unknown;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'rerun body must be an object, like {"input": {...}}' });
      return;
    }
    const unknownField = Object.keys(body).find((k) => k !== 'input');
    if (unknownField !== undefined) {
      res.status(400).json({ error: `unknown field: ${unknownField}` });
      return;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'input')) {
      const input = (body as { input: unknown }).input;
      const inputError = runInputError(input);
      if (inputError) {
        res.status(400).json({ error: inputError });
        return;
      }
      override = { input };
    }
  }
  let result;
  try {
    result = await rerunRun(req.params.id, override);
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) {
      res.status(404).json({ error: 'workflow not found' });
      return;
    }
    throw err;
  }
  if (!result.ok) {
    if (result.reason === 'not_found') {
      res.status(404).json({ error: 'run not found' });
      return;
    }
    res.status(400).json({ error: 'run is still running, cancel it or wait for it to finish before re-running' });
    return;
  }
  res.status(202).json({
    runId: result.runId,
    jobId: result.jobId,
    workflowId: result.workflowId,
    rerunOf: result.rerunOf,
    inputEdited: override !== undefined,
  });
}));

// Dead-letter grouping (phase 4, item 18): after an outage the pile is
// mostly one workflow failing the same way hundreds of times, and the
// flat list makes the operator read that one fact hundreds of times.
// A group is one workflow plus one last error, with a count, so the
// pile reads as the handful of distinct failures it actually is.
// Group identity (the SHA-256 key and the run plus last-error joins)
// lives in queue.ts, shared with group replay (item 19) so the
// grouping query, the expand filter, and the replay pick can never
// drift apart. The workflow name join is display only, so it stays
// here.
const JOB_RUN_JOIN = `${JOB_GROUP_JOINS}
  LEFT JOIN workflows w ON w.id = r.workflow_id`;

// Groups of the dead pile, biggest first: the outage that killed the
// most jobs is the first row, and newest death breaks count ties so a
// fresh failure outranks an old pile of the same size. Name, error,
// and workflow id break the rest, so rows only move when the numbers
// behind them move. The workflowId filter scopes the grouping to one
// workflow, the same scope the flat list and batch replay take, and a
// workflow that does not exist is an empty pile, not an error. The
// limit bounds groups, not jobs: one row past the limit sets
// X-Truncated, so a caller knows smaller groups are cut off. The exact
// pile size and replayable size for the scope ride X-Total-Count and
// X-Replayable-Count, the same headers the flat list sends (item 24),
// so the Replay all label and confirm state the exact scope even when
// the group rows are truncated: a floor with a plus does not say
// whether the number is the scope or only the shown part. There is no
// cursor: group order rides
// on counts that change as jobs die and replay, so a keyset position
// would name a place that stops existing between pages. Raising the
// limit is the way to see smaller groups, and the flat list pages
// every job regardless. Registered before /jobs/:id so the literal
// segment wins over the id parameter.
// Exact dead pile size and replayable size for one scope, shared by
// the grouped and flat lists so both headers mean the same thing.
// Cancelled-run jobs count in the pile, never in replayable: they stay
// dead forever. Matched as lowercased payload text, the batch replay
// pick's own rule, so poison payloads count as replayable, which they
// are, and an uppercase runId still matches its cancelled run.
const DEAD_PILE_COUNTS_SQL = `
  SELECT count(*)::int AS total,
         count(*) FILTER (
           WHERE coalesce(lower(payload->>'runId'), '') NOT IN (
             SELECT id::text FROM workflow_runs WHERE status = 'cancelled'
           )
         )::int AS replayable
  FROM jobs
  WHERE status = 'dead'
    AND ($1::uuid IS NULL OR lower(payload->>'runId') IN (
      SELECT id::text FROM workflow_runs WHERE workflow_id = $1::uuid
    ))`;

app.get('/jobs/groups', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, ['workflowId', 'limit']);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  if (
    req.query.workflowId !== undefined &&
    (typeof req.query.workflowId !== 'string' ||
      !UUID_RE.test(req.query.workflowId))
  ) {
    res.status(400).json({ error: 'workflowId must be a UUID' });
    return;
  }
  const workflowId =
    typeof req.query.workflowId === 'string' ? req.query.workflowId : null;
  const limit = parseLimitParam(req.query.limit, 100);
  if (limit === null) {
    res.status(400).json({ error: 'limit must be an integer between 1 and 500' });
    return;
  }
  // Group rows and exact counts in one REPEATABLE READ snapshot: read
  // separately, a death or replay landing between the two statements
  // could make the exact total smaller than the sum of the groups on
  // screen, and the label would contradict the rows under it.
  const client = await pool.connect();
  let rows;
  let counts;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    ({ rows } = await client.query(
    `SELECT ${deadGroupKeySql('r.workflow_id', 'le.error')} AS key,
            r.workflow_id, w.name AS workflow_name, le.error AS last_error,
            count(*)::int AS count,
            count(*) FILTER (WHERE r.status IS DISTINCT FROM 'cancelled')::int
              AS replayable_count,
            min(j.attempts) AS min_attempts, max(j.attempts) AS max_attempts,
            max(j.updated_at) AS newest_at, min(j.updated_at) AS oldest_at
     FROM jobs j
     ${JOB_RUN_JOIN}
     WHERE j.status = 'dead'
       AND ($1::uuid IS NULL OR r.workflow_id = $1::uuid)
     GROUP BY r.workflow_id, w.name, le.error
     ORDER BY count(*) DESC, max(j.updated_at) DESC,
              w.name ASC NULLS LAST, le.error ASC NULLS LAST,
              r.workflow_id ASC NULLS LAST
     LIMIT $2`,
    [workflowId, limit + 1],
    ));
    ({ rows: counts } = await client.query(DEAD_PILE_COUNTS_SQL, [workflowId]));
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  // Truncation and the exact counts ride headers, so the same no-store
  // rule as the paged lists applies: a cached response must never keep
  // claiming truncation after the pile shrank to fit, hide it after
  // growth, or state a pile size the rows no longer add up to.
  res.set('Cache-Control', 'no-store');
  if (rows.length > limit) res.set('X-Truncated', 'true');
  res.set('X-Total-Count', String(counts[0].total));
  res.set('X-Replayable-Count', String(counts[0].replayable));
  res.json(rows.slice(0, limit));
}));

app.get('/jobs/:id', handle(async (req, res) => {
  const unknown = unknownQueryParam(req, []);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  const { rows } = await pool.query(
    `SELECT j.id, j.kind, j.status, j.attempts, j.claimed_by, j.created_at,
            j.updated_at, r.workflow_id, w.name AS workflow_name
     FROM jobs j
     LEFT JOIN workflow_runs r ON r.id = CASE
            WHEN j.payload->>'runId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN (j.payload->>'runId')::uuid
          END
     LEFT JOIN workflows w ON w.id = r.workflow_id
     WHERE j.id = $1`,
    [req.params.id],
  );
  if (rows.length === 0) {
    res.status(404).json({ error: 'job not found' });
    return;
  }
  res.json(rows[0]);
}));

// Dead-letter visibility: list jobs, optionally filtered by status
// and/or workflowId. GET /jobs?status=dead is the dead-letter queue, and
// the workflowId filter matches the batch replay scope exactly, so what
// the operator sees is what a filtered replay would pick. Each row also
// carries last_error, the newest step error recorded for its run, and the
// workflow id and name, so the operator sees why a job died and whose it
// is before deciding to replay it. A payload whose runId is not a UUID
// simply has no last_error and no workflow. The inner query picks the
// page first, with the workflow filter as a lowercased-text IN over
// the workflow's run ids (no payload cast can throw, uppercase runIds
// match, the planner hashes instead of checking every dead job; see
// queue.ts). Only the page rows then join to their run by primary key,
// and the last_error lateral keys off the joined run id so it uses the
// step_executions run index instead of scanning step history per job.
//
// Dead-letter list pagination (phase 4, item 16): the list was capped
// at the newest 100, so in a pile bigger than that, everything older
// was invisible even though batch replay would happily replay it:
// the operator could not see what Replay all was about to touch.
// ?limit= (1 to 500, default 100, the old cap) and ?cursor= now page
// the whole pile, the same keyset scheme as the run list (ADR-023),
// on (updated_at, id). For a dead job updated_at is its death time
// and nothing moves it while it stays dead (the alert claim writes
// alerted_at only), so the position is stable for the whole walk; a
// replayed job leaves the pile instead of moving inside it. The
// cursor is only a position, not tied to a status or workflow, and a
// malformed one is a 400, never a silent restart. The id tiebreak
// also makes same-instant deaths list in a stable order, which the
// old updated_at-only order did not guarantee.
const JOB_LIST_SELECT = `
  SELECT j.id, j.queue, j.kind, j.status, j.attempts, j.max_attempts,
         j.replay_count, j.payload, j.claimed_by, j.created_at, j.updated_at,
         j.cursor_ts, le.error AS last_error, r.workflow_id, r.status AS run_status, w.name AS workflow_name
  FROM (
    SELECT *, ${cursorTsSql('updated_at')} AS cursor_ts FROM jobs
    WHERE ($1::text IS NULL OR status = $1)
      AND ($2::uuid IS NULL OR lower(payload->>'runId') IN (
        SELECT id::text FROM workflow_runs WHERE workflow_id = $2::uuid
      ))
      AND ($3::int IS NULL OR (updated_at, id) <
        (make_timestamptz($3, $4, $5, $6, $7, $8, 'UTC') + ($9::int * INTERVAL '1 microsecond'),
         $10::uuid))
    ORDER BY updated_at DESC, id DESC LIMIT $11
  ) j
  ${JOB_RUN_JOIN}
  ORDER BY j.updated_at DESC, j.id DESC`;
// The expand half of grouping (item 18): ?group=<key> narrows the list
// to one workflow plus error group, the key GET /jobs/groups issued.
// Group identity lives on the joined run and the last error, so this
// shape joins before it pages, unlike the flat list above. The status
// and workflowId filters still apply on top, so expanding a group the
// operator then replays out of the pile reads as an empty list under
// status=dead, not as jobs that came back. A key that names no group
// is an empty list, the same answer a nonexistent workflowId gives.
const JOB_GROUP_SELECT = `
  SELECT j.id, j.queue, j.kind, j.status, j.attempts, j.max_attempts,
         j.replay_count, j.payload, j.claimed_by, j.created_at, j.updated_at,
         ${cursorTsSql('j.updated_at')} AS cursor_ts,
         le.error AS last_error, r.workflow_id, r.status AS run_status, w.name AS workflow_name
  FROM jobs j
  ${JOB_RUN_JOIN}
  WHERE ($1::text IS NULL OR j.status = $1)
    AND ($2::uuid IS NULL OR lower(j.payload->>'runId') IN (
      SELECT id::text FROM workflow_runs WHERE workflow_id = $2::uuid
    ))
    AND ($3::int IS NULL OR (j.updated_at, j.id) <
      (make_timestamptz($3, $4, $5, $6, $7, $8, 'UTC') + ($9::int * INTERVAL '1 microsecond'),
       $10::uuid))
    AND ${deadGroupKeySql('r.workflow_id', 'le.error')} = $12
  ORDER BY j.updated_at DESC, j.id DESC LIMIT $11`;
app.get('/jobs', handle(async (req, res) => {
  // Strict like batch replay: a typo'd parameter silently ignored would
  // show the operator a wider pile than the one they asked for.
  const unknown = unknownQueryParam(req, ['status', 'workflowId', 'limit', 'cursor', 'group']);
  if (unknown !== null) {
    res.status(400).json({ error: `unknown query parameter: ${unknown}` });
    return;
  }
  const status = req.query.status;
  if (
    status !== undefined &&
    (typeof status !== 'string' || !JOB_STATUSES.includes(status))
  ) {
    res.status(400).json({ error: `status must be one of: ${JOB_STATUSES.join(', ')}` });
    return;
  }
  if (
    req.query.workflowId !== undefined &&
    (typeof req.query.workflowId !== 'string' ||
      !UUID_RE.test(req.query.workflowId))
  ) {
    res.status(400).json({ error: 'workflowId must be a UUID' });
    return;
  }
  const workflowId =
    typeof req.query.workflowId === 'string' ? req.query.workflowId : null;
  const limit = parseLimitParam(req.query.limit, 100);
  if (limit === null) {
    res.status(400).json({ error: 'limit must be an integer between 1 and 500' });
    return;
  }
  let cursor: PageCursor | null = null;
  if (req.query.cursor !== undefined) {
    cursor = parsePageCursor(req.query.cursor);
    if (cursor === null) {
      res.status(400).json({ error: 'cursor is not a valid page cursor' });
      return;
    }
  }
  if (
    req.query.group !== undefined &&
    (typeof req.query.group !== 'string' ||
      !/^[0-9a-f]{64}$/.test(req.query.group))
  ) {
    res.status(400).json({ error: 'group must be a group key from GET /jobs/groups' });
    return;
  }
  const group = typeof req.query.group === 'string' ? req.query.group : null;
  // Exact pile size and replayable size for this scope ride the
  // headers, so the UI count and the Replay all label never promise
  // jobs a replay cannot touch: dead jobs of cancelled runs stay
  // dead forever, and a window size is not a pile size. The group
  // filter does not narrow these counts; they describe the scope
  // batch replay would drain. Rows and counts read in one REPEATABLE
  // READ snapshot (item 24, the grouped list rule): separately, a
  // death or replay between the statements could make the exact
  // total contradict the rows in the same response.
  const client = await pool.connect();
  let rows;
  let counts = null;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    ({ rows } = group === null
      ? await client.query(JOB_LIST_SELECT, [
          status ?? null, workflowId, ...cursorParams(cursor), limit + 1,
        ])
      : await client.query(JOB_GROUP_SELECT, [
          status ?? null, workflowId, ...cursorParams(cursor), limit + 1, group,
        ]));
    if (status === 'dead') {
      ({ rows: counts } = await client.query(DEAD_PILE_COUNTS_SQL, [workflowId]));
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  if (counts !== null) {
    res.set('X-Total-Count', String(counts[0].total));
    res.set('X-Replayable-Count', String(counts[0].replayable));
  }
  const page = sendPageCursor(res, rows, limit);
  // cursor_ts is page machinery, not row data, so it stays off the wire.
  res.json(page.map(({ cursor_ts: _cursorTs, ...r }) => r));
}));

// Batch dead-letter replay (phase 4, item 4): after an outage, replay a
// bounded pile of dead jobs in one call instead of one click per job.
// Oldest first, `limit` defaults to 100 and caps at 500 so a replay cannot
// stampede the downstream that just recovered. The response says how many
// were replayed and how many dead jobs remain, so draining a bigger pile
// is a loop the operator controls. An empty pile is a 200 with zero
// replayed, not an error: the desired state already holds. The optional
// workflowId (item 7) narrows the pile to one workflow, for when one
// downstream recovers before another; `remaining` then counts only that
// workflow's pile. A workflowId that names no workflow is an empty pile,
// the same answer GET /metrics gives, not an error. The optional group
// key (item 19) narrows further to one workflow plus error group, the
// key GET /jobs/groups issued, so one recovered downstream replays
// without burning retry budgets on failures still broken; `remaining`
// counts only that group, and a key that names no group is an empty
// pile. Group and workflowId combine like they do on GET /jobs.
app.post('/jobs/replay', handle(async (req, res) => {
  // Strict on purpose: an ignored parameter here means replaying more
  // jobs than the operator asked for. Only status, limit, workflowId,
  // and group exist, and they live in the query string, not the body.
  const bodyError = noBodyError(req, ['status', 'limit', 'workflowId', 'group']);
  if (bodyError) {
    res.status(400).json({
      error: bodyError === 'this endpoint takes no body'
        ? 'batch replay takes no body; use status, limit, workflowId, and group query parameters'
        : bodyError,
    });
    return;
  }
  if (
    req.query.workflowId !== undefined &&
    (typeof req.query.workflowId !== 'string' ||
      !UUID_RE.test(req.query.workflowId))
  ) {
    res.status(400).json({ error: 'workflowId must be a UUID' });
    return;
  }
  const workflowId =
    typeof req.query.workflowId === 'string' ? req.query.workflowId : null;
  if (
    req.query.group !== undefined &&
    (typeof req.query.group !== 'string' ||
      !/^[0-9a-f]{64}$/.test(req.query.group))
  ) {
    res.status(400).json({ error: 'group must be a group key from GET /jobs/groups' });
    return;
  }
  const group = typeof req.query.group === 'string' ? req.query.group : null;
  if (req.query.status !== 'dead') {
    res.status(400).json({ error: 'status query parameter must be dead' });
    return;
  }
  const limit = parseLimitParam(req.query.limit, 100);
  if (limit === null) {
    res.status(400).json({ error: 'limit must be an integer between 1 and 500' });
    return;
  }
  const result = await replayDeadJobs(limit, workflowId, group);
  res.json({
    replayed: result.jobIds.length,
    jobIds: result.jobIds,
    remaining: result.remaining,
    limit,
    workflowId,
    group,
  });
}));

// Dead-letter replay: a human fixed the cause, give the job fresh budgets.
// The run resumes from its step ledger instead of restarting.
app.post('/jobs/:id/replay', handle(async (req, res) => {
  const bodyError = noBodyError(req, []);
  if (bodyError) {
    res.status(400).json({
      error: bodyError === 'this endpoint takes no body' ? 'replay takes no body' : bodyError,
    });
    return;
  }
  const result = await replayDeadJob(req.params.id);
  if (!result.ok) {
    if (result.reason === 'not_found') {
      res.status(404).json({ error: 'job not found' });
      return;
    }
    if (result.reason === 'run_cancelled') {
      res.status(400).json({ error: 'the run was cancelled, its jobs cannot be replayed' });
      return;
    }
    res.status(400).json({ error: 'only dead jobs can be replayed' });
    return;
  }
  const { rows } = await pool.query(
    `SELECT ${JOB_COLUMNS} FROM jobs WHERE id = $1`,
    [req.params.id],
  );
  // The replay committed, so it succeeded even if a cancel plus
  // workflow delete removed the job before this re-read.
  res.json(rows[0] ?? { id: req.params.id, status: 'queued', replayed: true });
}));

// Last-resort error handler: a failed request is a 500 with a JSON error,
// never a dead process. Body-parser errors keep their 400.
app.use(
  (
    err: Error & { status?: number; type?: string },
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction,
  ) => {
    console.error('[api] request failed', err);
    if (res.headersSent) return;
    const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
    res.status(status).json({
      error: status === 500
        ? 'internal error'
        : err.type === 'entity.too.large'
          ? 'request body too large'
          : err.message,
    });
  },
);

const port = Number(process.env.PORT ?? process.env.API_PORT ?? 3000);
app.listen(port, () => {
  console.log(`[api] listening on :${port}`);
  warnIfPreviousKeySet('api');
});
