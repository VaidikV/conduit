import { Pool } from 'pg';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

pool.on('error', (err) => {
  console.error('[db] unexpected pool error', err);
});

export default pool;

/**
 * Retry a transaction that Postgres aborted as a deadlock victim
 * (SQLSTATE 40P01) or serialization failure (40001). Lock ordering
 * between the cancel, replay, and reaper transactions cannot be made
 * identical everywhere (one locks the run row first, another locks job
 * rows first), so a rare deadlock is resolved by retrying the whole
 * transaction a few times instead of surfacing a 500 to the operator.
 * The retried function must be a self-contained transaction.
 */
export async function retryOnDeadlock<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if ((code !== '40P01' && code !== '40001') || attempt >= 4) throw err;
      await new Promise((r) => setTimeout(r, attempt * 50));
    }
  }
}
