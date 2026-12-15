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

/**
 * Encoded echoes. Raw replacement alone misses the encodings a
 * downstream applies on the way back, and enumerating encoders misses
 * the next encoder: percent hex casing is free, every language picks a
 * different unreserved set, Go JSON escapes HTML characters, PHP JSON
 * escapes slashes, an HTML error page emits named entities. So the
 * scrubber matches by pattern instead: each character of the secret may
 * appear as itself, percent-encoded (any casing, any unreserved set,
 * space as plus), JSON-escaped (short escapes, slash, or a unicode
 * escape in any hex casing), or as an HTML entity. A match is therefore
 * exactly a text that decodes back to the secret under some mainstream
 * encoder, and no encoder list has to stay current. A downstream that
 * transforms a secret instead (a hash, base64 of a credential it
 * constructed, double encoding) is a different thing from an echo and
 * is not chased.
 */
/**
 * The HTML5 named entity table, codepoint to names, compactly encoded
 * and parsed once. Encoders emit these names (htmlentities, escapeHtml4
 * and its successors), so the scrubber matches a character's own names,
 * all of them, instead of a hand-kept subset that leaks the rest.
 */
const ENTITY_TABLE =
  '9:Tab;a:NewLine;21:excl;22:QUOT,quot;23:num;24:dollar;25:percnt;26:AMP,amp;27:apos;28:lpar;29:rpar;2a:ast,midast;2b:plus;2c:comma;2e:period;2f:sol;3a:colon;3b:semi;3c:LT,lt;3d:equals;3e:GT,gt;3f:quest;40:commat;5b:lbrack,lsqb;5c:bsol;5d:rbrack,rsqb;5e:Hat;5f:UnderBar,lowbar;60:DiacriticalGrave,grave;7b:lbrace,lcub;7c:VerticalLine,verbar,vert;7d:rbrace,rcub;a0:NonBreakingSpace,nbsp;a1:iexcl;a2:cent;a3:pound;a4:curren;a5:yen;a6:brvbar;a7:sect;a8:Dot,DoubleDot,die,uml;a9:COPY,copy;aa:ordf;ab:laquo;ac:not;ad:shy;ae:REG,circledR,reg;af:macr,strns;b0:deg;b1:PlusMinus,plusmn,pm;b2:sup2;b3:sup3;b4:DiacriticalAcute,acute;b5:micro;b6:para;b7:CenterDot,centerdot,middot;b8:Cedilla,cedil;b9:sup1;ba:ordm;bb:raquo;bc:frac14;bd:frac12,half;be:frac34;bf:iquest;c0:Agrave;c1:Aacute;c2:Acirc;c3:Atilde;c4:Auml;c5:Aring,angst;c6:AElig;c7:Ccedil;c8:Egrave;c9:Eacute;ca:Ecirc;cb:Euml;cc:Igrave;cd:Iacute;ce:Icirc;cf:Iuml;d0:ETH;d1:Ntilde;d2:Ograve;d3:Oacute;d4:Ocirc;d5:Otilde;d6:Ouml;d7:times;d8:Oslash;d9:Ugrave;da:Uacute;db:Ucirc;dc:Uuml;dd:Yacute;de:THORN;df:szlig;e0:agrave;e1:aacute;e2:acirc;e3:atilde;e4:auml;e5:aring;e6:aelig;e7:ccedil;e8:egrave;e9:eacute;ea:ecirc;eb:euml;ec:igrave;ed:iacute;ee:icirc;ef:iuml;f0:eth;f1:ntilde;f2:ograve;f3:oacute;f4:ocirc;f5:otilde;f6:ouml;f7:div,divide;f8:oslash;f9:ugrave;fa:uacute;fb:ucirc;fc:uuml;fd:yacute;fe:thorn;ff:yuml;100:Amacr;101:amacr;102:Abreve;103:abreve;104:Aogon;105:aogon;106:Cacute;107:cacute;108:Ccirc;109:ccirc;10a:Cdot;10b:cdot;10c:Ccaron;10d:ccaron;10e:Dcaron;10f:dcaron;110:Dstrok;111:dstrok;112:Emacr;113:emacr;116:Edot;117:edot;118:Eogon;119:eogon;11a:Ecaron;11b:ecaron;11c:Gcirc;11d:gcirc;11e:Gbreve;11f:gbreve;120:Gdot;121:gdot;122:Gcedil;124:Hcirc;125:hcirc;126:Hstrok;127:hstrok;128:Itilde;129:itilde;12a:Imacr;12b:imacr;12e:Iogon;12f:iogon;130:Idot;131:imath,inodot;132:IJlig;133:ijlig;134:Jcirc;135:jcirc;136:Kcedil;137:kcedil;138:kgreen;139:Lacute;13a:lacute;13b:Lcedil;13c:lcedil;13d:Lcaron;13e:lcaron;13f:Lmidot;140:lmidot;141:Lstrok;142:lstrok;143:Nacute;144:nacute;145:Ncedil;146:ncedil;147:Ncaron;148:ncaron;149:napos;14a:ENG;14b:eng;14c:Omacr;14d:omacr;150:Odblac;151:odblac;152:OElig;153:oelig;154:Racute;155:racute;156:Rcedil;157:rcedil;158:Rcaron;159:rcaron;15a:Sacute;15b:sacute;15c:Scirc;15d:scirc;15e:Scedil;15f:scedil;160:Scaron;161:scaron;162:Tcedil;163:tcedil;164:Tcaron;165:tcaron;166:Tstrok;167:tstrok;168:Utilde;169:utilde;16a:Umacr;16b:umacr;16c:Ubreve;16d:ubreve;16e:Uring;16f:uring;170:Udblac;171:udblac;172:Uogon;173:uogon;174:Wcirc;175:wcirc;176:Ycirc;177:ycirc;178:Yuml;179:Zacute;17a:zacute;17b:Zdot;17c:zdot;17d:Zcaron;17e:zcaron;192:fnof;1b5:imped;1f5:gacute;237:jmath;2c6:circ;2c7:Hacek,caron;2d8:Breve,breve;2d9:DiacriticalDot,dot;2da:ring;2db:ogon;2dc:DiacriticalTilde,tilde;2dd:DiacriticalDoubleAcute,dblac;311:DownBreve;391:Alpha;392:Beta;393:Gamma;394:Delta;395:Epsilon;396:Zeta;397:Eta;398:Theta;399:Iota;39a:Kappa;39b:Lambda;39c:Mu;39d:Nu;39e:Xi;39f:Omicron;3a0:Pi;3a1:Rho;3a3:Sigma;3a4:Tau;3a5:Upsilon;3a6:Phi;3a7:Chi;3a8:Psi;3a9:Omega,ohm;3b1:alpha;3b2:beta;3b3:gamma;3b4:delta;3b5:epsi,epsilon;3b6:zeta;3b7:eta;3b8:theta;3b9:iota;3ba:kappa;3bb:lambda;3bc:mu;3bd:nu;3be:xi;3bf:omicron;3c0:pi;3c1:rho;3c2:sigmaf,sigmav,varsigma;3c3:sigma;3c4:tau;3c5:upsi,upsilon;3c6:phi;3c7:chi;3c8:psi;3c9:omega;3d1:thetasym,thetav,vartheta;3d2:Upsi,upsih;3d5:phiv,straightphi,varphi;3d6:piv,varpi;3dc:Gammad;3dd:digamma,gammad;3f0:kappav,varkappa;3f1:rhov,varrho;3f5:epsiv,straightepsilon,varepsilon;3f6:backepsilon,bepsi;401:IOcy;402:DJcy;403:GJcy;404:Jukcy;405:DScy;406:Iukcy;407:YIcy;408:Jsercy;409:LJcy;40a:NJcy;40b:TSHcy;40c:KJcy;40e:Ubrcy;40f:DZcy;410:Acy;411:Bcy;412:Vcy;413:Gcy;414:Dcy;415:IEcy;416:ZHcy;417:Zcy;418:Icy;419:Jcy;41a:Kcy;41b:Lcy;41c:Mcy;41d:Ncy;41e:Ocy;41f:Pcy;420:Rcy;421:Scy;422:Tcy;423:Ucy;424:Fcy;425:KHcy;426:TScy;427:CHcy;428:SHcy;429:SHCHcy;42a:HARDcy;42b:Ycy;42c:SOFTcy;42d:Ecy;42e:YUcy;42f:YAcy;430:acy;431:bcy;432:vcy;433:gcy;434:dcy;435:iecy;436:zhcy;437:zcy;438:icy;439:jcy;43a:kcy;43b:lcy;43c:mcy;43d:ncy;43e:ocy;43f:pcy;440:rcy;441:scy;442:tcy;443:ucy;444:fcy;445:khcy;446:tscy;447:chcy;448:shcy;449:shchcy;44a:hardcy;44b:ycy;44c:softcy;44d:ecy;44e:yucy;44f:yacy;451:iocy;452:djcy;453:gjcy;454:jukcy;455:dscy;456:iukcy;457:yicy;458:jsercy;459:ljcy;45a:njcy;45b:tshcy;45c:kjcy;45e:ubrcy;45f:dzcy;2002:ensp;2003:emsp;2004:emsp13;2005:emsp14;2007:numsp;2008:puncsp;2009:ThinSpace,thinsp;200a:VeryThinSpace,hairsp;200b:NegativeMediumSpace,NegativeThickSpace,NegativeThinSpace,NegativeVeryThinSpace,ZeroWidthSpace;200c:zwnj;200d:zwj;200e:lrm;200f:rlm;2010:dash,hyphen;2013:ndash;2014:mdash;2015:horbar;2016:Verbar,Vert;2018:OpenCurlyQuote,lsquo;2019:CloseCurlyQuote,rsquo,rsquor;201a:lsquor,sbquo;201c:OpenCurlyDoubleQuote,ldquo;201d:CloseCurlyDoubleQuote,rdquo,rdquor;201e:bdquo,ldquor;2020:dagger;2021:Dagger,ddagger;2022:bull,bullet;2025:nldr;2026:hellip,mldr;2030:permil;2031:pertenk;2032:prime;2033:Prime;2034:tprime;2035:backprime,bprime;2039:lsaquo;203a:rsaquo;203e:OverBar,oline;2041:caret;2043:hybull;2044:frasl;204f:bsemi;2057:qprime;205f:MediumSpace;2060:NoBreak;2061:ApplyFunction,af;2062:InvisibleTimes,it;2063:InvisibleComma,ic;20ac:euro;20db:TripleDot,tdot;20dc:DotDot;2102:Copf,complexes;2105:incare;210a:gscr;210b:HilbertSpace,Hscr,hamilt;210c:Hfr,Poincareplane;210d:Hopf,quaternions;210e:planckh;210f:hbar,hslash,planck,plankv;2110:Iscr,imagline;2111:Ifr,Im,image,imagpart;2112:Laplacetrf,Lscr,lagran;2113:ell;2115:Nopf,naturals;2116:numero;2117:copysr;2118:weierp,wp;2119:Popf,primes;211a:Qopf,rationals;211b:Rscr,realine;211c:Re,Rfr,real,realpart;211d:Ropf,reals;211e:rx;2122:TRADE,trade;2124:Zopf,integers;2127:mho;2128:Zfr,zeetrf;2129:iiota;212c:Bernoullis,Bscr,bernou;212d:Cayleys,Cfr;212f:escr;2130:Escr,expectation;2131:Fouriertrf,Fscr;2133:Mellintrf,Mscr,phmmat;2134:order,orderof,oscr;2135:alefsym,aleph;2136:beth;2137:gimel;2138:daleth;2145:CapitalDifferentialD,DD;2146:DifferentialD,dd;2147:ExponentialE,ee,exponentiale;2148:ImaginaryI,ii;2153:frac13;2154:frac23;2155:frac15;2156:frac25;2157:frac35;2158:frac45;2159:frac16;215a:frac56;215b:frac18;215c:frac38;215d:frac58;215e:frac78;2190:LeftArrow,ShortLeftArrow,larr,leftarrow,slarr;2191:ShortUpArrow,UpArrow,uarr,uparrow;2192:RightArrow,ShortRightArrow,rarr,rightarrow,srarr;2193:DownArrow,ShortDownArrow,darr,downarrow;2194:LeftRightArrow,harr,leftrightarrow;2195:UpDownArrow,updownarrow,varr;2196:UpperLeftArrow,nwarr,nwarrow;2197:UpperRightArrow,nearr,nearrow;2198:LowerRightArrow,searr,searrow;2199:LowerLeftArrow,swarr,swarrow;219a:nlarr,nleftarrow;219b:nrarr,nrightarrow;219d:rarrw,rightsquigarrow;219e:Larr,twoheadleftarrow;219f:Uarr;21a0:Rarr,twoheadrightarrow;21a1:Darr;21a2:larrtl,leftarrowtail;21a3:rarrtl,rightarrowtail;21a4:LeftTeeArrow,mapstoleft;21a5:UpTeeArrow,mapstoup;21a6:RightTeeArrow,map,mapsto;21a7:DownTeeArrow,mapstodown;21a9:hookleftarrow,larrhk;21aa:hookrightarrow,rarrhk;21ab:larrlp,looparrowleft;21ac:looparrowright,rarrlp;21ad:harrw,leftrightsquigarrow;21ae:nharr,nleftrightarrow;21b0:Lsh,lsh;21b1:Rsh,rsh;21b2:ldsh;21b3:rdsh;21b5:crarr;21b6:cularr,curvearrowleft;21b7:curarr,curvearrowright;21ba:circlearrowleft,olarr;21bb:circlearrowright,orarr;21bc:LeftVector,leftharpoonup,lharu;21bd:DownLeftVector,leftharpoondown,lhard;21be:RightUpVector,uharr,upharpoonright;21bf:LeftUpVector,uharl,upharpoonleft;21c0:RightVector,rharu,rightharpoonup;21c1:DownRightVector,rhard,rightharpoondown;21c2:RightDownVector,dharr,downharpoonright;21c3:LeftDownVector,dharl,downharpoonleft;21c4:RightArrowLeftArrow,rightleftarrows,rlarr;21c5:UpArrowDownArrow,udarr;21c6:LeftArrowRightArrow,leftrightarrows,lrarr;21c7:leftleftarrows,llarr;21c8:upuparrows,uuarr;21c9:rightrightarrows,rrarr;21ca:ddarr,downdownarrows;21cb:ReverseEquilibrium,leftrightharpoons,lrhar;21cc:Equilibrium,rightleftharpoons,rlhar;21cd:nLeftarrow,nlArr;21ce:nLeftrightarrow,nhArr;21cf:nRightarrow,nrArr;21d0:DoubleLeftArrow,Leftarrow,lArr;21d1:DoubleUpArrow,Uparrow,uArr;21d2:DoubleRightArrow,Implies,Rightarrow,rArr;21d3:DoubleDownArrow,Downarrow,dArr;21d4:DoubleLeftRightArrow,Leftrightarrow,hArr,iff;21d5:DoubleUpDownArrow,Updownarrow,vArr;21d6:nwArr;21d7:neArr;21d8:seArr;21d9:swArr;21da:Lleftarrow,lAarr;21db:Rrightarrow,rAarr;21dd:zigrarr;21e4:LeftArrowBar,larrb;21e5:RightArrowBar,rarrb;21f5:DownArrowUpArrow,duarr;21fd:loarr;21fe:roarr;21ff:hoarr;2200:ForAll,forall;2201:comp,complement;2202:PartialD,part;2203:Exists,exist;2204:NotExists,nexist,nexists;2205:empty,emptyset,emptyv,varnothing;2207:Del,nabla;2208:Element,in,isin,isinv;2209:NotElement,notin,notinva;220b:ReverseElement,SuchThat,ni,niv;220c:NotReverseElement,notni,notniva;220f:Product,prod;2210:Coproduct,coprod;2211:Sum,sum;2212:minus;2213:MinusPlus,mnplus,mp;2214:dotplus,plusdo;2216:Backslash,setminus,setmn,smallsetminus,ssetmn;2217:lowast;2218:SmallCircle,compfn;221a:Sqrt,radic;221d:Proportional,prop,propto,varpropto,vprop;221e:infin;221f:angrt;2220:ang,angle;2221:angmsd,measuredangle;2222:angsph;2223:VerticalBar,mid,shortmid,smid;2224:NotVerticalBar,nmid,nshortmid,nsmid;2225:DoubleVerticalBar,par,parallel,shortparallel,spar;2226:NotDoubleVerticalBar,npar,nparallel,nshortparallel,nspar;2227:and,wedge;2228:or,vee;2229:cap;222a:cup;222b:Integral,int;222c:Int;222d:iiint,tint;222e:ContourIntegral,conint,oint;222f:Conint,DoubleContourIntegral;2230:Cconint;2231:cwint;2232:ClockwiseContourIntegral,cwconint;2233:CounterClockwiseContourIntegral,awconint;2234:Therefore,there4,therefore;2235:Because,becaus,because;2236:ratio;2237:Colon,Proportion;2238:dotminus,minusd;223a:mDDot;223b:homtht;223c:Tilde,sim,thicksim,thksim;223d:backsim,bsim;223e:ac,mstpos;223f:acd;2240:VerticalTilde,wr,wreath;2241:NotTilde,nsim;2242:EqualTilde,eqsim,esim;2243:TildeEqual,sime,simeq;2244:NotTildeEqual,nsime,nsimeq;2245:TildeFullEqual,cong;2246:simne;2247:NotTildeFullEqual,ncong;2248:TildeTilde,ap,approx,asymp,thickapprox,thkap;2249:NotTildeTilde,nap,napprox;224a:ape,approxeq;224b:apid;224c:backcong,bcong;224d:CupCap,asympeq;224e:Bumpeq,HumpDownHump,bump;224f:HumpEqual,bumpe,bumpeq;2250:DotEqual,doteq,esdot;2251:doteqdot,eDot;2252:efDot,fallingdotseq;2253:erDot,risingdotseq;2254:Assign,colone,coloneq;2255:ecolon,eqcolon;2256:ecir,eqcirc;2257:circeq,cire;2259:wedgeq;225a:veeeq;225c:triangleq,trie;225f:equest,questeq;2260:NotEqual,ne;2261:Congruent,equiv;2262:NotCongruent,nequiv;2264:le,leq;2265:GreaterEqual,ge,geq;2266:LessFullEqual,lE,leqq;2267:GreaterFullEqual,gE,geqq;2268:lnE,lneqq;2269:gnE,gneqq;226a:Lt,NestedLessLess,ll;226b:Gt,NestedGreaterGreater,gg;226c:between,twixt;226d:NotCupCap;226e:NotLess,nless,nlt;226f:NotGreater,ngt,ngtr;2270:NotLessEqual,nle,nleq;2271:NotGreaterEqual,nge,ngeq;2272:LessTilde,lesssim,lsim;2273:GreaterTilde,gsim,gtrsim;2274:NotLessTilde,nlsim;2275:NotGreaterTilde,ngsim;2276:LessGreater,lessgtr,lg;2277:GreaterLess,gl,gtrless;2278:NotLessGreater,ntlg;2279:NotGreaterLess,ntgl;227a:Precedes,pr,prec;227b:Succeeds,sc,succ;227c:PrecedesSlantEqual,prcue,preccurlyeq;227d:SucceedsSlantEqual,sccue,succcurlyeq;227e:PrecedesTilde,precsim,prsim;227f:SucceedsTilde,scsim,succsim;2280:NotPrecedes,npr,nprec;2281:NotSucceeds,nsc,nsucc;2282:sub,subset;2283:Superset,sup,supset;2284:nsub;2285:nsup;2286:SubsetEqual,sube,subseteq;2287:SupersetEqual,supe,supseteq;2288:NotSubsetEqual,nsube,nsubseteq;2289:NotSupersetEqual,nsupe,nsupseteq;228a:subne,subsetneq;228b:supne,supsetneq;228d:cupdot;228e:UnionPlus,uplus;228f:SquareSubset,sqsub,sqsubset;2290:SquareSuperset,sqsup,sqsupset;2291:SquareSubsetEqual,sqsube,sqsubseteq;2292:SquareSupersetEqual,sqsupe,sqsupseteq;2293:SquareIntersection,sqcap;2294:SquareUnion,sqcup;2295:CirclePlus,oplus;2296:CircleMinus,ominus;2297:CircleTimes,otimes;2298:osol;2299:CircleDot,odot;229a:circledcirc,ocir;229b:circledast,oast;229d:circleddash,odash;229e:boxplus,plusb;229f:boxminus,minusb;22a0:boxtimes,timesb;22a1:dotsquare,sdotb;22a2:RightTee,vdash;22a3:LeftTee,dashv;22a4:DownTee,top;22a5:UpTee,bot,bottom,perp;22a7:models;22a8:DoubleRightTee,vDash;22a9:Vdash;22aa:Vvdash;22ab:VDash;22ac:nvdash;22ad:nvDash;22ae:nVdash;22af:nVDash;22b0:prurel;22b2:LeftTriangle,vartriangleleft,vltri;22b3:RightTriangle,vartriangleright,vrtri;22b4:LeftTriangleEqual,ltrie,trianglelefteq;22b5:RightTriangleEqual,rtrie,trianglerighteq;22b6:origof;22b7:imof;22b8:multimap,mumap;22b9:hercon;22ba:intcal,intercal;22bb:veebar;22bd:barvee;22be:angrtvb;22bf:lrtri;22c0:Wedge,bigwedge,xwedge;22c1:Vee,bigvee,xvee;22c2:Intersection,bigcap,xcap;22c3:Union,bigcup,xcup;22c4:Diamond,diam,diamond;22c5:sdot;22c6:Star,sstarf;22c7:divideontimes,divonx;22c8:bowtie;22c9:ltimes;22ca:rtimes;22cb:leftthreetimes,lthree;22cc:rightthreetimes,rthree;22cd:backsimeq,bsime;22ce:curlyvee,cuvee;22cf:curlywedge,cuwed;22d0:Sub,Subset;22d1:Sup,Supset;22d2:Cap;22d3:Cup;22d4:fork,pitchfork;22d5:epar;22d6:lessdot,ltdot;22d7:gtdot,gtrdot;22d8:Ll;22d9:Gg,ggg;22da:LessEqualGreater,leg,lesseqgtr;22db:GreaterEqualLess,gel,gtreqless;22de:cuepr,curlyeqprec;22df:cuesc,curlyeqsucc;22e0:NotPrecedesSlantEqual,nprcue;22e1:NotSucceedsSlantEqual,nsccue;22e2:NotSquareSubsetEqual,nsqsube;22e3:NotSquareSupersetEqual,nsqsupe;22e6:lnsim;22e7:gnsim;22e8:precnsim,prnsim;22e9:scnsim,succnsim;22ea:NotLeftTriangle,nltri,ntriangleleft;22eb:NotRightTriangle,nrtri,ntriangleright;22ec:NotLeftTriangleEqual,nltrie,ntrianglelefteq;22ed:NotRightTriangleEqual,nrtrie,ntrianglerighteq;22ee:vellip;22ef:ctdot;22f0:utdot;22f1:dtdot;22f2:disin;22f3:isinsv;22f4:isins;22f5:isindot;22f6:notinvc;22f7:notinvb;22f9:isinE;22fa:nisd;22fb:xnis;22fc:nis;22fd:notnivc;22fe:notnivb;2305:barwed,barwedge;2306:Barwed,doublebarwedge;2308:LeftCeiling,lceil;2309:RightCeiling,rceil;230a:LeftFloor,lfloor;230b:RightFloor,rfloor;230c:drcrop;230d:dlcrop;230e:urcrop;230f:ulcrop;2310:bnot;2312:profline;2313:profsurf;2315:telrec;2316:target;231c:ulcorn,ulcorner;231d:urcorn,urcorner;231e:dlcorn,llcorner;231f:drcorn,lrcorner;2322:frown,sfrown;2323:smile,ssmile;232d:cylcty;232e:profalar;2336:topbot;233d:ovbar;233f:solbar;237c:angzarr;23b0:lmoust,lmoustache;23b1:rmoust,rmoustache;23b4:OverBracket,tbrk;23b5:UnderBracket,bbrk;23b6:bbrktbrk;23dc:OverParenthesis;23dd:UnderParenthesis;23de:OverBrace;23df:UnderBrace;23e2:trpezium;23e7:elinters;2423:blank;24c8:circledS,oS;2500:HorizontalLine,boxh;2502:boxv;250c:boxdr;2510:boxdl;2514:boxur;2518:boxul;251c:boxvr;2524:boxvl;252c:boxhd;2534:boxhu;253c:boxvh;2550:boxH;2551:boxV;2552:boxdR;2553:boxDr;2554:boxDR;2555:boxdL;2556:boxDl;2557:boxDL;2558:boxuR;2559:boxUr;255a:boxUR;255b:boxuL;255c:boxUl;255d:boxUL;255e:boxvR;255f:boxVr;2560:boxVR;2561:boxvL;2562:boxVl;2563:boxVL;2564:boxHd;2565:boxhD;2566:boxHD;2567:boxHu;2568:boxhU;2569:boxHU;256a:boxvH;256b:boxVh;256c:boxVH;2580:uhblk;2584:lhblk;2588:block;2591:blk14;2592:blk12;2593:blk34;25a1:Square,squ,square;25aa:FilledVerySmallSquare,blacksquare,squarf,squf;25ab:EmptyVerySmallSquare;25ad:rect;25ae:marker;25b1:fltns;25b3:bigtriangleup,xutri;25b4:blacktriangle,utrif;25b5:triangle,utri;25b8:blacktriangleright,rtrif;25b9:rtri,triangleright;25bd:bigtriangledown,xdtri;25be:blacktriangledown,dtrif;25bf:dtri,triangledown;25c2:blacktriangleleft,ltrif;25c3:ltri,triangleleft;25ca:loz,lozenge;25cb:cir;25ec:tridot;25ef:bigcirc,xcirc;25f8:ultri;25f9:urtri;25fa:lltri;25fb:EmptySmallSquare;25fc:FilledSmallSquare;2605:bigstar,starf;2606:star;260e:phone;2640:female;2642:male;2660:spades,spadesuit;2663:clubs,clubsuit;2665:hearts,heartsuit;2666:diamondsuit,diams;266a:sung;266d:flat;266e:natur,natural;266f:sharp;2713:check,checkmark;2717:cross;2720:malt,maltese;2736:sext;2758:VerticalSeparator;2772:lbbrk;2773:rbbrk;27c8:bsolhsub;27c9:suphsol;27e6:LeftDoubleBracket,lobrk;27e7:RightDoubleBracket,robrk;27e8:LeftAngleBracket,lang,langle;27e9:RightAngleBracket,rang,rangle;27ea:Lang;27eb:Rang;27ec:loang;27ed:roang;27f5:LongLeftArrow,longleftarrow,xlarr;27f6:LongRightArrow,longrightarrow,xrarr;27f7:LongLeftRightArrow,longleftrightarrow,xharr;27f8:DoubleLongLeftArrow,Longleftarrow,xlArr;27f9:DoubleLongRightArrow,Longrightarrow,xrArr;27fa:DoubleLongLeftRightArrow,Longleftrightarrow,xhArr;27fc:longmapsto,xmap;27ff:dzigrarr;2902:nvlArr;2903:nvrArr;2904:nvHarr;2905:Map;290c:lbarr;290d:bkarow,rbarr;290e:lBarr;290f:dbkarow,rBarr;2910:RBarr,drbkarow;2911:DDotrahd;2912:UpArrowBar;2913:DownArrowBar;2916:Rarrtl;2919:latail;291a:ratail;291b:lAtail;291c:rAtail;291d:larrfs;291e:rarrfs;291f:larrbfs;2920:rarrbfs;2923:nwarhk;2924:nearhk;2925:hksearow,searhk;2926:hkswarow,swarhk;2927:nwnear;2928:nesear,toea;2929:seswar,tosa;292a:swnwar;2933:rarrc;2935:cudarrr;2936:ldca;2937:rdca;2938:cudarrl;2939:larrpl;293c:curarrm;293d:cularrp;2945:rarrpl;2948:harrcir;2949:Uarrocir;294a:lurdshar;294b:ldrushar;294e:LeftRightVector;294f:RightUpDownVector;2950:DownLeftRightVector;2951:LeftUpDownVector;2952:LeftVectorBar;2953:RightVectorBar;2954:RightUpVectorBar;2955:RightDownVectorBar;2956:DownLeftVectorBar;2957:DownRightVectorBar;2958:LeftUpVectorBar;2959:LeftDownVectorBar;295a:LeftTeeVector;295b:RightTeeVector;295c:RightUpTeeVector;295d:RightDownTeeVector;295e:DownLeftTeeVector;295f:DownRightTeeVector;2960:LeftUpTeeVector;2961:LeftDownTeeVector;2962:lHar;2963:uHar;2964:rHar;2965:dHar;2966:luruhar;2967:ldrdhar;2968:ruluhar;2969:rdldhar;296a:lharul;296b:llhard;296c:rharul;296d:lrhard;296e:UpEquilibrium,udhar;296f:ReverseUpEquilibrium,duhar;2970:RoundImplies;2971:erarr;2972:simrarr;2973:larrsim;2974:rarrsim;2975:rarrap;2976:ltlarr;2978:gtrarr;2979:subrarr;297b:suplarr;297c:lfisht;297d:rfisht;297e:ufisht;297f:dfisht;2985:lopar;2986:ropar;298b:lbrke;298c:rbrke;298d:lbrkslu;298e:rbrksld;298f:lbrksld;2990:rbrkslu;2991:langd;2992:rangd;2993:lparlt;2994:rpargt;2995:gtlPar;2996:ltrPar;299a:vzigzag;299c:vangrt;299d:angrtvbd;29a4:ange;29a5:range;29a6:dwangle;29a7:uwangle;29a8:angmsdaa;29a9:angmsdab;29aa:angmsdac;29ab:angmsdad;29ac:angmsdae;29ad:angmsdaf;29ae:angmsdag;29af:angmsdah;29b0:bemptyv;29b1:demptyv;29b2:cemptyv;29b3:raemptyv;29b4:laemptyv;29b5:ohbar;29b6:omid;29b7:opar;29b9:operp;29bb:olcross;29bc:odsold;29be:olcir;29bf:ofcir;29c0:olt;29c1:ogt;29c2:cirscir;29c3:cirE;29c4:solb;29c5:bsolb;29c9:boxbox;29cd:trisb;29ce:rtriltri;29cf:LeftTriangleBar;29d0:RightTriangleBar;29dc:iinfin;29dd:infintie;29de:nvinfin;29e3:eparsl;29e4:smeparsl;29e5:eqvparsl;29eb:blacklozenge,lozf;29f4:RuleDelayed;29f6:dsol;2a00:bigodot,xodot;2a01:bigoplus,xoplus;2a02:bigotimes,xotime;2a04:biguplus,xuplus;2a06:bigsqcup,xsqcup;2a0c:iiiint,qint;2a0d:fpartint;2a10:cirfnint;2a11:awint;2a12:rppolint;2a13:scpolint;2a14:npolint;2a15:pointint;2a16:quatint;2a17:intlarhk;2a22:pluscir;2a23:plusacir;2a24:simplus;2a25:plusdu;2a26:plussim;2a27:plustwo;2a29:mcomma;2a2a:minusdu;2a2d:loplus;2a2e:roplus;2a2f:Cross;2a30:timesd;2a31:timesbar;2a33:smashp;2a34:lotimes;2a35:rotimes;2a36:otimesas;2a37:Otimes;2a38:odiv;2a39:triplus;2a3a:triminus;2a3b:tritime;2a3c:intprod,iprod;2a3f:amalg;2a40:capdot;2a42:ncup;2a43:ncap;2a44:capand;2a45:cupor;2a46:cupcap;2a47:capcup;2a48:cupbrcap;2a49:capbrcup;2a4a:cupcup;2a4b:capcap;2a4c:ccups;2a4d:ccaps;2a50:ccupssm;2a53:And;2a54:Or;2a55:andand;2a56:oror;2a57:orslope;2a58:andslope;2a5a:andv;2a5b:orv;2a5c:andd;2a5d:ord;2a5f:wedbar;2a66:sdote;2a6a:simdot;2a6d:congdot;2a6e:easter;2a6f:apacir;2a70:apE;2a71:eplus;2a72:pluse;2a73:Esim;2a74:Colone;2a75:Equal;2a77:ddotseq,eDDot;2a78:equivDD;2a79:ltcir;2a7a:gtcir;2a7b:ltquest;2a7c:gtquest;2a7d:LessSlantEqual,leqslant,les;2a7e:GreaterSlantEqual,geqslant,ges;2a7f:lesdot;2a80:gesdot;2a81:lesdoto;2a82:gesdoto;2a83:lesdotor;2a84:gesdotol;2a85:lap,lessapprox;2a86:gap,gtrapprox;2a87:lne,lneq;2a88:gne,gneq;2a89:lnap,lnapprox;2a8a:gnap,gnapprox;2a8b:lEg,lesseqqgtr;2a8c:gEl,gtreqqless;2a8d:lsime;2a8e:gsime;2a8f:lsimg;2a90:gsiml;2a91:lgE;2a92:glE;2a93:lesges;2a94:gesles;2a95:els,eqslantless;2a96:egs,eqslantgtr;2a97:elsdot;2a98:egsdot;2a99:el;2a9a:eg;2a9d:siml;2a9e:simg;2a9f:simlE;2aa0:simgE;2aa1:LessLess;2aa2:GreaterGreater;2aa4:glj;2aa5:gla;2aa6:ltcc;2aa7:gtcc;2aa8:lescc;2aa9:gescc;2aaa:smt;2aab:lat;2aac:smte;2aad:late;2aae:bumpE;2aaf:PrecedesEqual,pre,preceq;2ab0:SucceedsEqual,sce,succeq;2ab3:prE;2ab4:scE;2ab5:precneqq,prnE;2ab6:scnE,succneqq;2ab7:prap,precapprox;2ab8:scap,succapprox;2ab9:precnapprox,prnap;2aba:scnap,succnapprox;2abb:Pr;2abc:Sc;2abd:subdot;2abe:supdot;2abf:subplus;2ac0:supplus;2ac1:submult;2ac2:supmult;2ac3:subedot;2ac4:supedot;2ac5:subE,subseteqq;2ac6:supE,supseteqq;2ac7:subsim;2ac8:supsim;2acb:subnE,subsetneqq;2acc:supnE,supsetneqq;2acf:csub;2ad0:csup;2ad1:csube;2ad2:csupe;2ad3:subsup;2ad4:supsub;2ad5:subsub;2ad6:supsup;2ad7:suphsub;2ad8:supdsub;2ad9:forkv;2ada:topfork;2adb:mlcp;2ae4:Dashv,DoubleLeftTee;2ae6:Vdashl;2ae7:Barv;2ae8:vBar;2ae9:vBarv;2aeb:Vbar;2aec:Not;2aed:bNot;2aee:rnmid;2aef:cirmid;2af0:midcir;2af1:topcir;2af2:nhpar;2af3:parsim;2afd:parsl;fb00:fflig;fb01:filig;fb02:fllig;fb03:ffilig;fb04:ffllig;1d49c:Ascr;1d49e:Cscr;1d49f:Dscr;1d4a2:Gscr;1d4a5:Jscr;1d4a6:Kscr;1d4a9:Nscr;1d4aa:Oscr;1d4ab:Pscr;1d4ac:Qscr;1d4ae:Sscr;1d4af:Tscr;1d4b0:Uscr;1d4b1:Vscr;1d4b2:Wscr;1d4b3:Xscr;1d4b4:Yscr;1d4b5:Zscr;1d4b6:ascr;1d4b7:bscr;1d4b8:cscr;1d4b9:dscr;1d4bb:fscr;1d4bd:hscr;1d4be:iscr;1d4bf:jscr;1d4c0:kscr;1d4c1:lscr;1d4c2:mscr;1d4c3:nscr;1d4c5:pscr;1d4c6:qscr;1d4c7:rscr;1d4c8:sscr;1d4c9:tscr;1d4ca:uscr;1d4cb:vscr;1d4cc:wscr;1d4cd:xscr;1d4ce:yscr;1d4cf:zscr;1d504:Afr;1d505:Bfr;1d507:Dfr;1d508:Efr;1d509:Ffr;1d50a:Gfr;1d50d:Jfr;1d50e:Kfr;1d50f:Lfr;1d510:Mfr;1d511:Nfr;1d512:Ofr;1d513:Pfr;1d514:Qfr;1d516:Sfr;1d517:Tfr;1d518:Ufr;1d519:Vfr;1d51a:Wfr;1d51b:Xfr;1d51c:Yfr;1d51e:afr;1d51f:bfr;1d520:cfr;1d521:dfr;1d522:efr;1d523:ffr;1d524:gfr;1d525:hfr;1d526:ifr;1d527:jfr;1d528:kfr;1d529:lfr;1d52a:mfr;1d52b:nfr;1d52c:ofr;1d52d:pfr;1d52e:qfr;1d52f:rfr;1d530:sfr;1d531:tfr;1d532:ufr;1d533:vfr;1d534:wfr;1d535:xfr;1d536:yfr;1d537:zfr;1d538:Aopf;1d539:Bopf;1d53b:Dopf;1d53c:Eopf;1d53d:Fopf;1d53e:Gopf;1d540:Iopf;1d541:Jopf;1d542:Kopf;1d543:Lopf;1d544:Mopf;1d546:Oopf;1d54a:Sopf;1d54b:Topf;1d54c:Uopf;1d54d:Vopf;1d54e:Wopf;1d54f:Xopf;1d550:Yopf;1d552:aopf;1d553:bopf;1d554:copf;1d555:dopf;1d556:eopf;1d557:fopf;1d558:gopf;1d559:hopf;1d55a:iopf;1d55b:jopf;1d55c:kopf;1d55d:lopf;1d55e:mopf;1d55f:nopf;1d560:oopf;1d561:popf;1d562:qopf;1d563:ropf;1d564:sopf;1d565:topf;1d566:uopf;1d567:vopf;1d568:wopf;1d569:xopf;1d56a:yopf;1d56b:zopf';
const ENTITY_NAMES_BY_CHAR = new Map<string, string[]>();
const ENTITY_CHAR_BY_NAME = new Map<string, string>();
for (const entry of ENTITY_TABLE.split(';')) {
  const colon = entry.indexOf(':');
  const ch = String.fromCodePoint(parseInt(entry.slice(0, colon), 16));
  const names = entry.slice(colon + 1).split(',');
  ENTITY_NAMES_BY_CHAR.set(ch, names);
  for (const name of names) ENTITY_CHAR_BY_NAME.set(name, ch);
}
// Lookalike names encoders emit for ASCII characters.
ENTITY_NAMES_BY_CHAR.set('-', ['hyphen', 'minus']);
// Lookalike alternate names some encoders emit for ASCII characters.
for (const [ch, names] of Object.entries({
  '<': ['LessThan'],
  '>': ['GreaterThan'],
  '=': ['Equal'],
  '|': ['VerticalLine'],
  '/': ['sol'],
})) {
  ENTITY_NAMES_BY_CHAR.set(ch, [
    ...(ENTITY_NAMES_BY_CHAR.get(ch) ?? []),
    ...names,
  ]);
  for (const name of names) ENTITY_CHAR_BY_NAME.set(name, ch);
}
ENTITY_CHAR_BY_NAME.set('hyphen', '-');
ENTITY_CHAR_BY_NAME.set('minus', '-');


const ENTITY_CHAR_BY_LOWER_NAME = new Map<string, string>();
for (const [name, ch] of ENTITY_CHAR_BY_NAME) {
  if (!ENTITY_CHAR_BY_LOWER_NAME.has(name.toLowerCase())) {
    ENTITY_CHAR_BY_LOWER_NAME.set(name.toLowerCase(), ch);
  }
}

function entityNamesFor(ch: string): string[] {
  return ENTITY_NAMES_BY_CHAR.get(ch) ?? [];
}

function hexPattern(hex: string): string {
  return [...hex]
    .map((c) => (/[a-f]/.test(c) ? `[${c}${c.toUpperCase()}]` : c))
    .join('');
}

const charPatternCache = new Map<string, string>();

function charPattern(ch: string): string {
  const cached = charPatternCache.get(ch);
  if (cached) return cached;
  const pattern = buildCharPattern(ch);
  if (charPatternCache.size > 4096) charPatternCache.clear();
  charPatternCache.set(ch, pattern);
  return pattern;
}

function buildCharPattern(ch: string): string {
  const alts: string[] = [];
  // Unicode escape per code unit, so astral characters match their
  // surrogate-pair form and Go or PHP HTML escapes match too.
  let unicode = '';
  for (let i = 0; i < ch.length; i++) {
    unicode += `\\\\u${hexPattern(ch.charCodeAt(i).toString(16).padStart(4, '0'))}`;
  }
  alts.push(unicode);
  const entities: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '(?:&apos;|&#0*39;|&#[xX]0*27;)',
  };
  if (entities[ch]) alts.push(entities[ch]);
  const code = ch.codePointAt(0) as number;
  alts.push(`&#0*${code};`, `&#[xX]0*${hexPattern(code.toString(16))};`);
  // Named entities: the name must be this character's own, in any
  // casing. Accepting any name lets a chunk match at an offset through
  // a run of entities and leaves the tail of an echo behind.
  for (const entityName of entityNamesFor(ch)) {
    const namePattern = [...entityName]
      .map((c) => (/[a-zA-Z]/.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c))
      .join('');
    alts.push(`&${namePattern};`);
  }
  // Percent-encoded UTF-8 bytes, hex in any casing.
  try {
    const bytes = new TextEncoder().encode(ch);
    alts.push(
      [...bytes]
        .map((b) => `%${hexPattern(b.toString(16).padStart(2, '0'))}`)
        .join(''),
    );
  } catch {
    // A lone surrogate cannot percent-encode; other forms still apply.
  }
  const jsonEscapes: Record<string, string> = {
    '"': '\\\\"',
    '\\': '\\\\\\\\',
    '/': '\\\\/',
    '\b': '\\\\b',
    '\f': '\\\\f',
    '\n': '\\\\n',
    '\r': '\\\\r',
    '\t': '\\\\t',
  };
  if (jsonEscapes[ch]) alts.push(jsonEscapes[ch]);
  if (code < 256) {
    alts.push(`\\\\[xX]${hexPattern(code.toString(16).padStart(2, '0'))}`);
  }
  if (ch === ' ') alts.push('\\+', '&nbsp;');
  alts.push(ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return `(?:${alts.join('|')})`;
}

/**
 * A newline in any line-ending form. Form encoding and many downstreams
 * convert LF to CRLF on the way back, and a CRLF secret can return as
 * LF, so the spellings, raw, percent, JSON, unicode, and entity, all
 * match one newline unit in the secret.
 */
function newlinePattern(): string {
  const alts = [
    '\r\n',
    '\n',
    '\r',
    '%0[dD]%0[aA]',
    '%0[aA]',
    '%0[dD]',
    '\\\\r\\\\n',
    '\\\\n',
    '\\\\r',
    '\\\\u000[dD]\\\\u000[aA]',
    '\\\\u000[aA]',
    '\\\\u000[dD]',
    '&#0*13;&#0*10;',
    '&#0*10;',
    '&#0*13;',
    '&#[xX]0*[dD];&#[xX]0*[aA];',
    '&#[xX]0*[aA];',
    '&#[xX]0*[dD];',
    '&NewLine;',
    '\\\\[xX]0[dD]\\\\[xX]0[aA]',
    '\\\\[xX]0[aA]',
    '\\\\[xX]0[dD]',
  ];
  return `(?:${alts.join('|')})`;
}

function secretPattern(value: string): RegExp {
  const chars = [...value];
  let source = '';
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '\r' && chars[i + 1] === '\n') {
      source += newlinePattern();
      i++;
    } else if (chars[i] === '\n' || chars[i] === '\r') {
      source += newlinePattern();
    } else {
      source += charPattern(chars[i]);
    }
  }
  return new RegExp(source, 'g');
}

/**
 * Patterns for one secret, chunked at 64 characters. One giant regex
 * for a long secret is a liability twice over: past a few thousand
 * characters String.replace overflows the stack, and the thrown error
 * carries the pattern, which encodes the secret, into logs. Near-miss
 * cost also grows with pattern length against a large body. Chunk
 * patterns redact an encoded echo chunk by chunk, and a chunk
 * occurrence in innocent text is the same substring trade as before,
 * bounded at 64 characters of context.
 */
interface SecretMatcher {
  value: string;
  /** Finds candidate starts: the first chunk, anywhere. */
  search: RegExp;
  chars: string[];
  /** Chunk start offsets into chars, plus the end offset. */
  starts: number[];
  /** Chunk patterns, sticky, compiled lazily on first use. A workflow
   * with many long secrets and an innocent step output should not pay
   * to compile thousands of chunk regexes that never match. */
  chunks: (RegExp | null)[];
  /** Secret characters folded for fragment comparison. */
  folded: string[];
  kmpPrefix: number[] | null;
  /** Secret with newline and nbsp spellings normalized for search. */
  normalized: string;
}

const foldChar = (c: string): string =>
  c === '\u00a0'
    ? ' '
    : c.charCodeAt(0) < 128
      ? c.toLowerCase()
      : c.normalize('NFKC').toLowerCase();

function secretMatcher(value: string): SecretMatcher {
  const chars = [...value];
  const starts: number[] = [0];
  let i = 0;
  while (i < chars.length) {
    let end = Math.min(i + 64, chars.length);
    // Never split a CRLF pair across chunks: each half would claim the
    // whole line ending and the second chunk would miss.
    if (chars[end - 1] === '\r' && chars[end] === '\n') end--;
    starts.push(end);
    i = end;
  }
  const matcher: SecretMatcher = {
    value,
    search: null as unknown as RegExp,
    chars,
    starts,
    chunks: new Array(starts.length - 1).fill(null),
    folded: chars.map(foldChar),
    kmpPrefix: null,
    normalized: value
      .replace(/\r\n|\r/g, '\n')
      .replace(/\u00a0/g, ' '),
  };
  matcher.search = new RegExp(chunkRegex(matcher, 0).source, 'g');
  return matcher;
}

function chunkRegex(matcher: SecretMatcher, index: number): RegExp {
  let regex = matcher.chunks[index];
  if (!regex) {
    const chunk = matcher.chars
      .slice(matcher.starts[index], matcher.starts[index + 1])
      .join('');
    regex = new RegExp(secretPattern(chunk).source, 'y');
    matcher.chunks[index] = regex;
  }
  return regex;
}

/**
 * Redact every encoded echo of one secret. Chunks must match in
 * sequence, immediately adjacent: redacting chunks independently lets
 * a repetitive secret match at offset positions and leaves fragments
 * between the matches. Candidate starts come from the first chunk; a
 * failed candidate advances by one character, since a true echo can
 * start inside a false match. Near-miss text (a body of the secret's
 * first character, say) makes that quadratic, so chunk attempts are
 * budgeted by a shared deadline, checked between search windows:
 * past it, the raw value still redacts literally and the encoded
 * search stops, so scrubbing stays time-bounded at any body size.
 */
function scrubSecret(
  text: string,
  matcher: SecretMatcher,
  deadline: number,
): string {
  let out = '';
  let pos = 0;
  let attempts = 0;
  let overBudget = false;
  // Candidate search runs in windows so the deadline can interrupt a
  // first chunk that never matches: one regex scan over a huge body
  // cannot be interrupted, and near-miss scans are the expensive case.
  // The overlap covers a first chunk straddling a window edge; the
  // sequence match itself runs on the full text from the candidate.
  const WINDOW = 2_048;
  const OVERLAP = 2_304;
  while (pos < text.length) {
    if (Date.now() > deadline) {
      overBudget = true;
      break;
    }
    const sliceEnd = Math.min(text.length, pos + WINDOW + OVERLAP);
    matcher.search.lastIndex = 0;
    const found = matcher.search.exec(text.slice(pos, sliceEnd));
    if (!found) {
      if (sliceEnd >= text.length) break;
      out += text.slice(pos, pos + WINDOW);
      pos += WINDOW;
      continue;
    }
    const candidate = {
      index: pos + found.index,
      0: found[0],
    };
    if (candidate.index >= pos + WINDOW && sliceEnd < text.length) {
      out += text.slice(pos, pos + WINDOW);
      pos += WINDOW;
      continue;
    }
    let end = candidate.index + candidate[0].length;
    let matched = true;
    for (let c = 1; c < matcher.chunks.length; c++) {
      if (++attempts % 4096 === 0 && Date.now() > deadline) {
        overBudget = true;
        break;
      }
      const chunk = chunkRegex(matcher, c);
      chunk.lastIndex = end;
      const part = chunk.exec(text);
      if (!part) {
        matched = false;
        break;
      }
      end += part[0].length;
    }
    if (overBudget) {
      // Past the deadline the encoded search stops and the raw value
      // still redacts by literal replacement, which is fast at any
      // size. Scrubbing stays time-bounded instead of blocking the
      // worker on an adversarial body and secret set.
      const rest = text.slice(pos);
      return out + (rest.includes(matcher.value)
        ? rest.split(matcher.value).join('[redacted]')
        : rest);
    }
    if (matched) {
      out += text.slice(pos, candidate.index) + '[redacted]';
      pos = end;
    } else {
      out += text.slice(pos, candidate.index + 1);
      pos = candidate.index + 1;
    }
  }
  if (overBudget) {
    const rest = text.slice(pos);
    return out + (rest.includes(matcher.value)
      ? rest.split(matcher.value).join('[redacted]')
      : rest);
  }
  return out + text.slice(pos);
}

/**
 * One scrubbing pass over one output: matchers are built once per
 * top-level call and dropped with it, so secret values are never
 * retained in a process-level cache past the run that loaded them.
 */
interface ScrubContext {
  values: string[];
  matchers: SecretMatcher[];
  /** Shared sequential-search deadline for this scrub pass. */
  deadline: number;
  maxSecretLength: number;
  /** Decoded characters left for the decode-then-search phase. */
  decodeBudget: number;
}

function makeScrubContext(secrets: Map<string, string>): ScrubContext {
  const values = [...new Set(secrets.values())].filter((v) => v.length > 0);
  for (const value of [...values]) {
    const trimmed = value.trim();
    if (trimmed.length > 0 && trimmed !== value && !values.includes(trimmed)) {
      values.push(trimmed);
    }
  }
  values.sort((a, b) => b.length - a.length);
  return {
    values,
    matchers: values.map(secretMatcher),
    deadline: Date.now() + 750,
    decodeBudget: 8_000_000,
    maxSecretLength: Math.max(...values.map((v) => [...v].length), 0),
  };
}

/**
 * Truncation fragments. A secret straddling the stored-body limit
 * leaves a fragment at the end of the string that matches no full
 * pattern, in whatever encoding the downstream used, any casing, with
 * or without leading zeros, possibly cut mid-token. Concrete encoded
 * forms cannot cover that spelling space, so the tail is decoded
 * instead: percent, JSON and hex escapes, named and numeric entities,
 * and form plus all decode back to characters, and a suffix whose
 * decoding is a prefix of a secret (at least 4 decoded characters, at
 * least 8 encoded) is stripped. Innocent text ending in the start of a
 * secret is the same trade as substring scrubbing, taken deliberately.
 */
interface DecodedTail {
  /** Decoded characters, one entry per character. */
  chars: string[];
  /** Start offset in the original text for each decoded character. */
  starts: number[];
  /** End offset in the original text for each decoded character. */
  ends: number[];
}

function decodeTail(
  text: string,
  from: number,
  plusAsSpace = true,
): DecodedTail {
  const chars: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let i = from;
  const push = (ch: string, start: number, end: number) => {
    for (const c of ch) {
      chars.push(c);
      starts.push(start);
      ends.push(end);
    }
  };
  while (i < text.length) {
    const head = text[i];
    if (head !== '%' && head !== '\\' && head !== '&' && head !== '+') {
      const ch = String.fromCodePoint(text.codePointAt(i) as number);
      push(ch, i, i + ch.length);
      i += ch.length;
      continue;
    }
    const rest = text.slice(i, i + 40);
    let m: RegExpExecArray | null;
    if ((m = /^%[0-9a-fA-F]{2}/.exec(rest))) {
      // A run of percent bytes decodes as UTF-8 together.
      const bytes: number[] = [];
      const byteStarts: number[] = [];
      while (i < text.length && /^%[0-9a-fA-F]{2}/.test(text.slice(i, i + 3))) {
        bytes.push(parseInt(text.slice(i + 1, i + 3), 16));
        byteStarts.push(i);
        i += 3;
      }
      // Decode complete UTF-8 sequences only: a fragment cut mid
      // character leaves incomplete trailing bytes, which are dropped
      // from the decoding but still inside the stripped range.
      let byteIndex = 0;
      while (byteIndex < bytes.length) {
        const lead = bytes[byteIndex];
        const width =
          lead < 0x80 ? 1 : lead < 0xc0 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
        if (byteIndex + width > bytes.length) break;
        let code = width === 1 ? lead : lead & (0x7f >> width);
        let valid = true;
        for (let k = 1; k < width; k++) {
          const cont = bytes[byteIndex + k];
          if ((cont & 0xc0) !== 0x80) valid = false;
          code = (code << 6) | (cont & 0x3f);
        }
        push(
          valid && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd',
          byteStarts[byteIndex],
          byteStarts[byteIndex + width - 1] + 3,
        );
        byteIndex += width;
      }
      continue;
    }
    if ((m = /^\\u([0-9a-fA-F]{4})/.exec(rest))) {
      const code = parseInt(m[1], 16);
      const next = /^\\u([0-9a-fA-F]{4})/.exec(text.slice(i + 6, i + 12));
      if (code >= 0xd800 && code <= 0xdbff && next) {
        const low = parseInt(next[1], 16);
        if (low >= 0xdc00 && low <= 0xdfff) {
          push(String.fromCharCode(code, low), i, i + 12);
          i += 12;
          continue;
        }
      }
      // A lone high surrogate at the cut is a partial character: drop
      // it from the decoding, the strip range still covers it.
      if (!(code >= 0xd800 && code <= 0xdbff && i + 6 >= text.length)) {
        push(String.fromCharCode(code), i, i + 6);
      }
      i += 6;
      continue;
    }
    if ((m = /^\\[xX]([0-9a-fA-F]{2})/.exec(rest))) {
      push(String.fromCharCode(parseInt(m[1], 16)), i, i + 4);
      i += 4;
      continue;
    }
    if ((m = /^\\(.)/s.exec(rest))) {
      const escapes: Record<string, string> = {
        n: '\n', r: '\r', t: '\t', b: '\b', f: '\f',
        '/': '/', '\\': '\\', '"': '"', "'": "'",
      };
      push(escapes[m[1]] ?? m[0], i, i + 2);
      i += 2;
      continue;
    }
    if ((m = /^&#0*(\d+);/.exec(rest))) {
      const code = parseInt(m[1], 10);
      if (code <= 0x10ffff) push(String.fromCodePoint(code), i, i + m[0].length);
      else for (let k = 0; k < m[0].length; k++) push(m[0][k], i + k, i + k + 1);
      i += m[0].length;
      continue;
    }
    if ((m = /^&#[xX]0*([0-9a-fA-F]+);/.exec(rest))) {
      const code = parseInt(m[1], 16);
      if (code <= 0x10ffff) push(String.fromCodePoint(code), i, i + m[0].length);
      else for (let k = 0; k < m[0].length; k++) push(m[0][k], i + k, i + k + 1);
      i += m[0].length;
      continue;
    }
    if ((m = /^&([a-zA-Z][a-zA-Z0-9]{1,31});/.exec(rest))) {
      const named =
        ENTITY_CHAR_BY_NAME.get(m[1]) ??
        ENTITY_CHAR_BY_LOWER_NAME.get(m[1].toLowerCase());
      if (named) push(named, i, i + m[0].length);
      else for (let k = 0; k < m[0].length; k++) push(m[0][k], i + k, i + k + 1);
      i += m[0].length;
      continue;
    }
    if (text[i] === '+' && plusAsSpace) {
      push(' ', i, i + 1);
      i++;
      continue;
    }
    const ch = String.fromCodePoint(text.codePointAt(i) as number);
    push(ch, i, i + ch.length);
    i += ch.length;
  }
  const mergedChars: string[] = [];
  const mergedStarts: number[] = [];
  const mergedEnds: number[] = [];
  for (let k = 0; k < chars.length; k++) {
    const code = chars[k].charCodeAt(0);
    const next = k + 1 < chars.length ? chars[k + 1].charCodeAt(0) : 0;
    if (
      chars[k].length === 1 && code >= 0xd800 && code <= 0xdbff &&
      next >= 0xdc00 && next <= 0xdfff
    ) {
      mergedChars.push(chars[k] + chars[k + 1]);
      mergedStarts.push(starts[k]);
      mergedEnds.push(ends[k + 1]);
      k++;
    } else {
      mergedChars.push(chars[k]);
      mergedStarts.push(starts[k]);
      mergedEnds.push(ends[k]);
    }
  }
  return { chars: mergedChars, starts: mergedStarts, ends: mergedEnds };
}

/**
 * Longest prefix of `secret` that is a suffix of the decoded tail, by
 * KMP scan, so a repetitive tail cannot make this quadratic. Returns
 * the decoded length matched and where that fragment starts in the
 * original text, or null when under the fragment bar.
 */
function fragmentMatch(
  tail: DecodedTail,
  matcher: SecretMatcher,
  textLength: number,
  hasPartial: boolean,
): { decodedLength: number; start: number } | null {
  // Case and compatibility insensitive: an all-uppercase entity name is
  // ambiguous between the upper and lower case characters it can name,
  // math alphanumeric names fold through NFKC, and the pattern matcher
  // already accepts any casing. A decoded space also matches a plus in
  // the secret, since form decoding cannot tell them apart.
  const pattern = matcher.folded;
  const tailChars = tail.chars.map(foldChar);
  if (pattern.length === 0) return null;
  if (!matcher.kmpPrefix) {
    const prefix = new Array<number>(pattern.length).fill(0);
    for (let i = 1, len = 0; i < pattern.length; i++) {
      while (len > 0 && pattern[i] !== pattern[len]) len = prefix[len - 1];
      if (pattern[i] === pattern[len]) len++;
      prefix[i] = len;
    }
    matcher.kmpPrefix = prefix;
  }
  const prefix = matcher.kmpPrefix;
  const equal = (decoded: string, expected: string) =>
    decoded === expected ||
    (decoded === ' ' && expected === '+') ||
    (decoded === '+' && expected === ' ');
  let len = 0;
  for (let i = 0; i < tailChars.length; i++) {
    while (len > 0 && !equal(tailChars[i], pattern[len])) {
      len = prefix[len - 1];
    }
    if (equal(tailChars[i], pattern[len])) len++;
    if (len === pattern.length && i < tailChars.length - 1) {
      len = prefix[len - 1];
    }
  }
  // A whole secret at the end is a fragment too when it arrived in an
  // encoding the pattern missed; stripping it is still correct.
  const start = tail.starts[tail.chars.length - len];
  const encodedLength = textLength - start;
  // Bar: 4 decoded characters, or 3 plus a partial token at the cut,
  // or 2 characters in a long encoding. Innocent short tails stay.
  const overBar =
    len >= 4 ||
    (len >= 3 && hasPartial) ||
    (len >= 2 && encodedLength >= 24);
  if (!overBar || encodedLength < 8) return null;
  return { decodedLength: len, start };
}

function stripTruncatedFragment(text: string, ctx: ScrubContext): string {
  let out = text;
  if (out.length < 8 || Date.now() > ctx.deadline) return out;
  // A trailing partial token (cut mid-entity, mid-escape, mid-percent)
  // belongs to the fragment: decode up to it, then count it in.
  const partial =
    /(?:%[0-9a-fA-F]?|\\u[0-9a-fA-F]{0,3}|\\[xX][0-9a-fA-F]?|&[a-zA-Z#][a-zA-Z0-9#xX]{0,31}|\\$)$/.exec(
      out,
    );
  const decodeEnd = partial ? out.length - partial[0].length : out.length;
  // Bound the decode: a fragment longer than the longest secret encoded
  // at roughly 12 chars per character cannot be one secret's fragment.
  const maxSecret = ctx.maxSecretLength;
  const from = Math.max(0, decodeEnd - (maxSecret * 12 + 64));
  const tail = decodeTail(out.slice(0, decodeEnd), from);
  // A trailing lone high surrogate is a partial character too, cut
  // between surrogate halves in a CESU or entity spelling: exclude
  // it from the match, the strip range still covers it.
  let hasPartial = partial !== null;
  const lastChar = tail.chars[tail.chars.length - 1];
  if (
    lastChar && lastChar.length === 1 &&
    lastChar.charCodeAt(0) >= 0xd800 && lastChar.charCodeAt(0) <= 0xdbff
  ) {
    tail.chars.pop();
    tail.starts.pop();
    tail.ends.pop();
    hasPartial = true;
  }
  for (const matcher of ctx.matchers) {
    const match = fragmentMatch(tail, matcher, decodeEnd, hasPartial);
    if (match) {
      out = `${out.slice(0, match.start)}[redacted]`;
      break;
    }
  }
  return out;
}

/**
 * Replace every secret value in a string with [redacted], so a value that
 * an endpoint echoed back (in a response body or an error) never lands in
 * the ledger, a log, or an API response. Encoded echoes count too (see
 * charPattern): step outputs feed later steps now, so an encoded echo
 * forwarded downstream would leak exactly like the raw value. Three
 * edges ride along: a secret with leading or trailing whitespace echoed
 * through a header returns trimmed, so the trimmed core is scrubbed as
 * well; scrubbing one secret can synthesize another (a secret whose
 * value starts with the literal text [redacted]), so passes repeat to a
 * fixpoint; and a truncation fragment at the end of the string is
 * stripped. Longest secrets first, so a secret that contains another is
 * scrubbed whole.
 */

function scrubDecodedEchoes(text: string, ctx: ScrubContext): string {
  // Every string up to 2M chars gets its decoding, so early fields
  // cannot starve a later field's encoded echo; only larger strings
  // draw on a shared budget across the value.
  if (text.length < 4) return text;
  if (text.length > 2_000_000) {
    if (ctx.decodeBudget < text.length) return text;
    ctx.decodeBudget -= text.length;
  }
  const spans: [number, number][] = [];
  const variants = text.includes('+') ? [true, false] : [true];
  for (const plusAsSpace of variants) {
    const decoded = decodeTail(text, 0, plusAsSpace);
    const chars: string[] = [];
    const starts: number[] = [];
    const ends: number[] = [];
    for (let i = 0; i < decoded.chars.length; i++) {
      let c = decoded.chars[i];
      if (c === '\r') {
        if (decoded.chars[i + 1] === '\n') {
          chars.push('\n');
          starts.push(decoded.starts[i]);
          ends.push(decoded.ends[i + 1]);
          i++;
          continue;
        }
        c = '\n';
      }
      chars.push(c === '\u00a0' ? ' ' : c);
      starts.push(decoded.starts[i]);
      ends.push(decoded.ends[i]);
    }
    const joined = chars.join('');
    const offsets: number[] = [];
    let offset = 0;
    for (const c of chars) {
      offsets.push(offset);
      offset += c.length;
    }
    for (const matcher of ctx.matchers) {
      const needle = matcher.normalized;
      if (needle.length === 0) continue;
      let at = joined.indexOf(needle);
      while (at !== -1) {
        let lo = 0;
        let hi = offsets.length - 1;
        let first = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (offsets[mid] === at) { first = mid; break; }
          if (offsets[mid] < at) lo = mid + 1;
          else hi = mid - 1;
        }
        if (first !== -1) {
          const last = first + [...needle].length - 1;
          spans.push([starts[first], ends[last]]);
        }
        at = joined.indexOf(needle, at + 1);
      }
    }
  }
  if (spans.length === 0) return text;
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = '';
  let cursor = 0;
  for (const [start, end] of spans) {
    if (end <= cursor) continue;
    if (start < cursor) {
      // Overlapping secrets redact their union: a short secret must
      // not win the overlap and leave the long one's tail behind.
      cursor = end;
      continue;
    }
    out += text.slice(cursor, start) + '[redacted]';
    cursor = end;
  }
  return out + text.slice(cursor);
}

function scrubText(text: string, ctx: ScrubContext): string {
  let out = text;
  let settled = false;
  for (let pass = 0; pass < 10; pass++) {
    const before = out;
    out = scrubDecodedEchoes(out, ctx);
    for (let mi = 0; mi < ctx.matchers.length; mi++) {
      const remaining = ctx.deadline - Date.now();
      const slice =
        remaining > 0
          ? Date.now() +
            Math.max(25, remaining / (ctx.matchers.length - mi))
          : ctx.deadline;
      out = scrubSecret(out, ctx.matchers[mi], slice);
    }
    // Inside the loop, not after it: stripping a fragment can join text
    // into another secret, and the next pass must catch that.
    out = stripTruncatedFragment(out, ctx);
    if (out === before) {
      settled = true;
      break;
    }
  }
  // A secret equal to [redacted] itself, or a synthesis chain longer
  // than the pass cap: the whole string goes rather than a secret. A
  // settled pass already proved no echo remains, so it skips this.
  if (
    !settled &&
    ctx.matchers.some(
      (matcher) => scrubSecret(out, matcher, ctx.deadline) !== out,
    )
  ) {
    out = '[redacted]';
  }
  return out;
}

export function scrubSecrets(text: string, secrets: Map<string, string>): string {
  try {
    return scrubText(text, makeScrubContext(secrets));
  } catch {
    // Scrubbing runs inside error handling too, and a thrown error here
    // could carry a pattern that encodes the secret. Redact whole.
    return '[redacted]';
  }
}

/**
 * Recursive version of scrubSecrets for a step output (any JSON value).
 * Keys are scrubbed too: a downstream that echoes a secret as a JSON key
 * (or a header name) would otherwise land the value in the ledger and in
 * every later step that reads the output. Two keys that scrub to the
 * same name collapse, last one wins, which is the right trade for a
 * record that must not carry the secret at all.
 */
export function scrubValue(value: unknown, secrets: Map<string, string>): unknown {
  try {
    return scrubValueWithContext(value, makeScrubContext(secrets));
  } catch {
    return '[redacted]';
  }
}

function scrubValueWithContext(value: unknown, ctx: ScrubContext): unknown {
  if (typeof value === 'string') return scrubText(value, ctx);
  if (Array.isArray(value)) {
    return value.map((v) => scrubValueWithContext(v, ctx));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // defineProperty so a "__proto__" key survives as data (see
      // interpolate.ts); assignment would set the prototype and drop it.
      Object.defineProperty(out, scrubText(k, ctx), {
        value: scrubValueWithContext(v, ctx),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}
