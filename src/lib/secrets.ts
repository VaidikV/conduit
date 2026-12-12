// Named secrets, encrypted at rest with envelope encryption (phase 3,
// decision 7).
//
// Each secret value is encrypted with its own random data key (DEK) using
// AES-256-GCM. The DEK is itself encrypted ("wrapped") with a master key
// that comes from the environment, CONDUIT_SECRETS_KEY, a base64 32-byte
// key. The master key is never stored in the database and never written to
// a file in the repo; the operator sets it where the processes run (for
// example a Fly.io secret). Without it, no secret can be created or read.
//
// Secrets are interpolated into step configs as {{ secrets.NAME }} at
// execution time only, and scrubbed from outputs and errors before anything
// is written to the ledger or returned by the API.
//
// Master-key rotation (phase 4, item 6): envelope encryption makes rotation
// cheap, because only the wrapped DEKs change, never the ciphertexts. Set
// CONDUIT_SECRETS_KEY to the new key and CONDUIT_SECRETS_KEY_PREVIOUS to the
// old one, restart every process (env is read at boot): new secrets wrap
// under the new key, old ones still decrypt through the previous-key
// fallback. Then `npm run secrets:rotate` re-wraps every DEK under the new
// key in one transaction. Finally remove CONDUIT_SECRETS_KEY_PREVIOUS,
// restart every process again, and rerun the command to verify.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import pool from './db.js';

export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const MAX_SECRET_VALUE_CHARS = 8192;

const ALGORITHM = 'aes-256-gcm';
const DEK_BYTES = 32;
const IV_BYTES = 12;

export class SecretsNotConfiguredError extends Error {
  constructor(
    message = 'secrets are not configured: set CONDUIT_SECRETS_KEY to a base64 32-byte key',
  ) {
    super(message);
    this.name = 'SecretsNotConfiguredError';
  }
}

function parseMasterKey(raw: string | undefined, varName: string): Buffer | null {
  if (raw === undefined || raw.trim() === '') return null;
  // Whitespace inside a pasted key and the url-safe alphabet both decoded
  // fine under the old lenient parser, so keep accepting them. Everything
  // else must be clean base64: Buffer.from(..., 'base64') silently ignores
  // characters outside the alphabet, so a mangled key could still decode to
  // 32 bytes and then fail every decryption with a confusing error. Reject
  // it up front, naming the variable, never the value.
  const trimmed = raw.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    throw new SecretsNotConfiguredError(
      `${varName} is not valid base64: set it to a base64 32-byte key`,
    );
  }
  const key = Buffer.from(trimmed, 'base64');
  if (key.length !== DEK_BYTES) {
    throw new SecretsNotConfiguredError(
      `${varName} must decode to exactly 32 bytes: set it to a base64 32-byte key`,
    );
  }
  return key;
}

export function getMasterKey(): Buffer {
  const key = parseMasterKey(process.env.CONDUIT_SECRETS_KEY, 'CONDUIT_SECRETS_KEY');
  if (!key) throw new SecretsNotConfiguredError();
  return key;
}

/**
 * The previous master key during a rotation, or null when no rotation is in
 * flight. It is decrypt-only: nothing new is ever wrapped under it. A set
 * but malformed value throws instead of being ignored, because silently
 * dropping it would strand every not-yet-rotated secret.
 */
export function getPreviousMasterKey(): Buffer | null {
  return parseMasterKey(
    process.env.CONDUIT_SECRETS_KEY_PREVIOUS,
    'CONDUIT_SECRETS_KEY_PREVIOUS',
  );
}

/**
 * One boot log line when a rotation is unfinished, so a forgotten previous
 * key is visible in the logs instead of silently keeping the old key live.
 * A malformed previous key logs its error here too, at boot, not on the
 * first run that happens to need it.
 */
export function warnIfPreviousKeySet(label: string): void {
  // A set but malformed current key is a boot-time log too, not a surprise
  // on the first secret creation or run. Unset is fine: secrets are opt-in.
  if (process.env.CONDUIT_SECRETS_KEY?.trim()) {
    try {
      getMasterKey();
    } catch (err) {
      console.error(`[${label}] ${err instanceof Error ? err.message : err}`);
    }
  }
  try {
    if (getPreviousMasterKey()) {
      console.log(
        `[${label}] CONDUIT_SECRETS_KEY_PREVIOUS is set: rotation not finished, ` +
          'run npm run secrets:rotate, then remove it, restart every process, ' +
          'and rerun npm run secrets:rotate to verify',
      );
    }
  } catch (err) {
    console.error(`[${label}] ${err instanceof Error ? err.message : err}`);
  }
}

export interface EncryptedSecret {
  iv: string;
  ciphertext: string;
  wrappedDek: string;
  wrappedDekIv: string;
}

function encryptWithKey(key: Buffer, plaintext: Buffer): { iv: string; ciphertext: string } {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv: iv.toString('base64'), ciphertext: Buffer.concat([ciphertext, tag]).toString('base64') };
}

function decryptWithKey(key: Buffer, ivB64: string, ciphertextB64: string): Buffer {
  const iv = Buffer.from(ivB64, 'base64');
  const combined = Buffer.from(ciphertextB64, 'base64');
  const tag = combined.subarray(combined.length - 16);
  const ciphertext = combined.subarray(0, combined.length - 16);
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function encryptSecretValue(value: string): EncryptedSecret {
  const masterKey = getMasterKey();
  // A malformed previous key blocks creation too: it means a rotation is
  // misconfigured, and quietly writing new secrets while old ones are
  // stranded behind a typo'd key helps nobody.
  getPreviousMasterKey();
  const dek = randomBytes(DEK_BYTES);
  const data = encryptWithKey(dek, Buffer.from(value, 'utf8'));
  const wrapped = encryptWithKey(masterKey, dek);
  return {
    iv: data.iv,
    ciphertext: data.ciphertext,
    wrappedDek: wrapped.ciphertext,
    wrappedDekIv: wrapped.iv,
  };
}

export class SecretDecryptError extends Error {
  constructor() {
    super(
      'cannot decrypt secret: its data key does not unwrap under ' +
        'CONDUIT_SECRETS_KEY or CONDUIT_SECRETS_KEY_PREVIOUS, or its ' +
        'stored value does not decrypt',
    );
    this.name = 'SecretDecryptError';
  }
}

/**
 * Unwrap a DEK, trying the current master key first and the previous key
 * second. The GCM auth tag is the proof of which key wrapped it, so no
 * key-id column is needed. Reports which key matched so rotation knows
 * what still needs re-wrapping.
 */
function unwrapDek(parts: EncryptedSecret): { dek: Buffer; underPrevious: boolean } {
  const current = getMasterKey();
  try {
    const dek = decryptWithKey(current, parts.wrappedDekIv, parts.wrappedDek);
    if (dek.length !== DEK_BYTES) throw new SecretDecryptError();
    return { dek, underPrevious: false };
  } catch (err) {
    if (err instanceof SecretDecryptError) throw err;
    // Fall through to the previous key, if one is configured.
  }
  const previous = getPreviousMasterKey();
  if (previous && !previous.equals(current)) {
    try {
      const dek = decryptWithKey(previous, parts.wrappedDekIv, parts.wrappedDek);
      if (dek.length !== DEK_BYTES) throw new SecretDecryptError();
      return { dek, underPrevious: true };
    } catch (err) {
      if (err instanceof SecretDecryptError) throw err;
      // Neither key unwraps it: wrong keys, or a corrupted row.
    }
  }
  throw new SecretDecryptError();
}

export function decryptSecretValue(parts: EncryptedSecret): string {
  const { dek } = unwrapDek(parts);
  try {
    return decryptWithKey(dek, parts.iv, parts.ciphertext).toString('utf8');
  } catch {
    throw new SecretDecryptError();
  }
}

export interface RotationResult {
  total: number;
  rotated: number;
  alreadyCurrent: number;
}

export class RotationError extends Error {
  readonly undecryptable: string[];
  constructor(undecryptable: string[]) {
    super(
      `rotation aborted, nothing changed: ${undecryptable.length} secrets ` +
        'do not decrypt under CONDUIT_SECRETS_KEY or ' +
        'CONDUIT_SECRETS_KEY_PREVIOUS (data key unwrap or value decrypt ' +
        `failed, check the keys first, then the rows): ${undecryptable.join(', ')}`,
    );
    this.name = 'RotationError';
    this.undecryptable = undecryptable;
  }
}

/**
 * Re-wrap every secret DEK that still sits under the previous master key,
 * under the current one. One transaction, rows locked FOR UPDATE: either
 * every secret ends up under the current key or nothing changes, so the
 * operator never has to guess how far a failed rotation got. Ciphertexts
 * and value IVs are untouched, and updated_at is left alone because the
 * value did not change. Idempotent: a second run rotates zero. With no
 * previous key configured this is a verification pass that proves every
 * stored secret unwraps and decrypts under the current key.
 */
export async function rotateSecrets(): Promise<RotationResult> {
  const current = getMasterKey();
  // Validate the previous key before opening the transaction, so a typo
  // fails fast instead of mid-rotation.
  const previous = getPreviousMasterKey();
  if (previous && previous.equals(current)) {
    // The operator forgot to change the current key. Rotating would report
    // success and say the previous key is safe to remove while the old key
    // is still the live one, so fail loudly instead.
    throw new Error(
      'rotation aborted, nothing changed: CONDUIT_SECRETS_KEY_PREVIOUS is ' +
        'the same key as CONDUIT_SECRETS_KEY, set CONDUIT_SECRETS_KEY to ' +
        'the new key first',
    );
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Bounded wait for row locks: a stuck transaction holding a secret row
    // must fail this command with a clear error, not hang it forever.
    await client.query("SET LOCAL lock_timeout = '10s'");
    const { rows } = await client.query(
      `SELECT id, workflow_id, name, iv, ciphertext, wrapped_dek, wrapped_dek_iv
       FROM secrets ORDER BY workflow_id, name FOR UPDATE`,
    );
    const undecryptable: string[] = [];
    let rotated = 0;
    for (const r of rows) {
      let unwrapped: { dek: Buffer; underPrevious: boolean };
      try {
        unwrapped = unwrapDek({
          iv: r.iv as string,
          ciphertext: r.ciphertext as string,
          wrappedDek: r.wrapped_dek as string,
          wrappedDekIv: r.wrapped_dek_iv as string,
        });
      } catch (err) {
        if (err instanceof SecretDecryptError) {
          undecryptable.push(`${r.workflow_id as string}/${r.name as string}`);
          continue;
        }
        throw err;
      }
      // Prove the value itself decrypts under the unwrapped DEK, in memory
      // only, so a corrupted ciphertext aborts the rotation instead of
      // being blessed as rotated. The plaintext is never stored or printed.
      try {
        decryptWithKey(unwrapped.dek, r.iv as string, r.ciphertext as string);
      } catch {
        undecryptable.push(`${r.workflow_id as string}/${r.name as string}`);
        continue;
      }
      if (!unwrapped.underPrevious) continue;
      const wrapped = encryptWithKey(current, unwrapped.dek);
      await client.query(
        `UPDATE secrets SET wrapped_dek = $1, wrapped_dek_iv = $2 WHERE id = $3`,
        [wrapped.ciphertext, wrapped.iv, r.id as string],
      );
      rotated += 1;
    }
    if (undecryptable.length > 0) {
      await client.query('ROLLBACK');
      throw new RotationError(undecryptable);
    }
    await client.query('COMMIT');
    return { total: rows.length, rotated, alreadyCurrent: rows.length - rotated };
  } catch (err) {
    if (!(err instanceof RotationError)) {
      await client.query('ROLLBACK').catch(() => undefined);
    }
    throw err;
  } finally {
    client.release();
  }
}

export function validateSecretName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || !SECRET_NAME_RE.test(name)) {
    throw new Error(
      'secret name must start with A-Z and contain only A-Z, 0-9, and _ (max 64 characters)',
    );
  }
}

export function validateSecretValue(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SECRET_VALUE_CHARS) {
    throw new Error(
      `secret value must be a non-empty string of at most ${MAX_SECRET_VALUE_CHARS} characters`,
    );
  }
}

/** Load and decrypt every secret of a workflow. Returns name to value. */
export async function loadSecretsForWorkflow(workflowId: string): Promise<Map<string, string>> {
  const { rows } = await pool.query(
    `SELECT name, iv, ciphertext, wrapped_dek, wrapped_dek_iv FROM secrets
     WHERE workflow_id = $1`,
    [workflowId],
  );
  // No stored secrets: nothing to decrypt, so no master key is needed.
  // A workflow that never uses secrets runs fine with no key configured.
  if (rows.length === 0) return new Map();
  const out = new Map<string, string>();
  for (const r of rows) {
    out.set(r.name as string, decryptSecretValue({
      iv: r.iv as string,
      ciphertext: r.ciphertext as string,
      wrappedDek: r.wrapped_dek as string,
      wrappedDekIv: r.wrapped_dek_iv as string,
    }));
  }
  return out;
}

/** Load and decrypt every secret of the workflow that owns a run. */
export async function loadSecretsForRun(runId: string): Promise<Map<string, string>> {
  const { rows } = await pool.query(
    `SELECT workflow_id FROM workflow_runs WHERE id = $1`,
    [runId],
  );
  if (rows.length === 0) return new Map();
  return loadSecretsForWorkflow(rows[0].workflow_id as string);
}

const SECRET_REF_RE = /\{\{\s*secrets\.([A-Za-z0-9_]+)\s*\}\}/g;

/**
 * Deep-walk a step config (or any JSON value) and replace every
 * {{ secrets.NAME }} reference with the decrypted value. Throws naming the
 * missing secret when a reference has no stored secret; the value itself is
 * never included in the error.
 */
export function interpolateValue(value: unknown, secrets: Map<string, string>): unknown {
  if (typeof value === 'string') {
    return value.replace(SECRET_REF_RE, (_match, name: string) => {
      const secret = secrets.get(name);
      if (secret === undefined) {
        throw new Error(`unknown secret "${name}": no secret with that name is stored for this workflow`);
      }
      return secret;
    });
  }
  if (Array.isArray(value)) {
    return value.map((v) => interpolateValue(v, secrets));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateValue(v, secrets);
    }
    return out;
  }
  return value;
}

/**
 * Replace every secret value in a string with [redacted], so a value that an
 * endpoint echoed back (in a response body or an error) never lands in the
 * ledger, a log, or an API response. Longest values first, so a value that
 * contains another is scrubbed whole.
 */
export function scrubSecrets(text: string, secrets: Map<string, string>): string {
  let out = text;
  const values = [...new Set(secrets.values())].filter((v) => v.length > 0);
  values.sort((a, b) => b.length - a.length);
  for (const v of values) {
    out = out.split(v).join('[redacted]');
  }
  return out;
}

/** Recursive version of scrubSecrets for a step output (any JSON value). */
export function scrubValue(value: unknown, secrets: Map<string, string>): unknown {
  if (typeof value === 'string') return scrubSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, secrets));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubValue(v, secrets);
    }
    return out;
  }
  return value;
}
