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
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import pool from './db.js';

export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const MAX_SECRET_VALUE_CHARS = 8192;

const ALGORITHM = 'aes-256-gcm';
const DEK_BYTES = 32;
const IV_BYTES = 12;

export class SecretsNotConfiguredError extends Error {
  constructor() {
    super('secrets are not configured: set CONDUIT_SECRETS_KEY to a base64 32-byte key');
    this.name = 'SecretsNotConfiguredError';
  }
}

export function getMasterKey(): Buffer {
  const raw = process.env.CONDUIT_SECRETS_KEY;
  if (!raw) throw new SecretsNotConfiguredError();
  let key: Buffer;
  try {
    key = Buffer.from(raw, 'base64');
  } catch {
    throw new SecretsNotConfiguredError();
  }
  if (key.length !== DEK_BYTES) throw new SecretsNotConfiguredError();
  return key;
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

export function decryptSecretValue(parts: EncryptedSecret): string {
  const masterKey = getMasterKey();
  const dek = decryptWithKey(masterKey, parts.wrappedDekIv, parts.wrappedDek);
  return decryptWithKey(dek, parts.iv, parts.ciphertext).toString('utf8');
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
