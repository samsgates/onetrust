import pg from 'pg';
import { config } from '../config.js';
import { isUuid } from '../lib/uuid.js';

// numeric -> number (amounts are numeric(18,4); well inside double precision), int8 -> number
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
// date stays a 'YYYY-MM-DD' string so no timezone shift happens
pg.types.setTypeParser(1082, (v) => v);

export type Db = pg.PoolClient;
let pool: pg.Pool | undefined;

export function getPool(): pg.Pool {
  if (!pool) {
    const cfg = config();
    pool = new pg.Pool({
      connectionString: cfg.DATABASE_URL,
      max: cfg.DATABASE_POOL_MAX,
      ssl: cfg.DATABASE_SSL ? { rejectUnauthorized: true } : undefined,
      application_name: 'platform-api',
      statement_timeout: 30_000,
      idle_in_transaction_session_timeout: 60_000
    });
    pool.on('error', (err) => {
      // Prevent unhandled 'error' events on idle clients from crashing the process.
      console.error('pg pool error:', err.message);
    });
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) { await pool.end(); pool = undefined; }
}

/** Run fn in a transaction scoped to one tenant; RLS policies read app.tenant_id. */
export async function withTenant<T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  if (!isUuid(tenantId)) throw new Error('Invalid tenant id');
  const client = await getPool().connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => { destroy = true; });
    throw e;
  } finally {
    client.release(destroy);
  }
}

/** Transaction without tenant context (tenant lookup, job queue). */
export async function withTx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => { destroy = true; });
    throw e;
  } finally {
    client.release(destroy);
  }
}

export async function one<T = any>(db: Db, sql: string, params: unknown[] = []): Promise<T | undefined> {
  const r = await db.query(sql, params);
  return r.rows[0] as T | undefined;
}
export async function many<T = any>(db: Db, sql: string, params: unknown[] = []): Promise<T[]> {
  const r = await db.query(sql, params);
  return r.rows as T[];
}
