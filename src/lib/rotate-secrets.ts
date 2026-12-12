// Operator CLI for master-key rotation: `npm run secrets:rotate`.
//
// Procedure: set CONDUIT_SECRETS_KEY to the new key and
// CONDUIT_SECRETS_KEY_PREVIOUS to the old key, restart every process (env
// is read at boot: new secrets then wrap under the new key, old ones
// decrypt through the previous-key fallback), run this once, then remove
// CONDUIT_SECRETS_KEY_PREVIOUS, restart every process again, and rerun
// this command to verify. The re-wrap is one transaction:
// either every secret ends up under the new key or nothing changes. With no
// previous key set, this only verifies that every stored secret unwraps
// and decrypts under the current key. Keys and secret values are never printed.
import 'dotenv/config';
import pool from './db.js';
import { getPreviousMasterKey, rotateSecrets } from './secrets.js';

async function main(): Promise<void> {
  const result = await rotateSecrets();
  console.log(
    `[secrets:rotate] ${result.total} secrets: ${result.rotated} re-wrapped ` +
      `under CONDUIT_SECRETS_KEY, ${result.alreadyCurrent} already current`,
  );
  if (getPreviousMasterKey()) {
    console.log(
      '[secrets:rotate] safe to remove CONDUIT_SECRETS_KEY_PREVIOUS, restart every process, then rerun to verify',
    );
  }
  await pool.end();
}

main().catch(async (err) => {
  // pg connection failures can carry an empty message; fall back to the
  // error code so the operator never gets a blank reason.
  const reason =
    err instanceof Error && err.message
      ? err.message
      : ((err as { code?: string })?.code ?? String(err));
  console.error(`[secrets:rotate] ${reason}`);
  await pool.end().catch(() => undefined);
  process.exit(1);
});
