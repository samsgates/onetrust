import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createHash } from 'node:crypto';
import { resolveFileVars } from '../config.js';

/**
 * Forward-only SQL migrations with checksums, run under an advisory lock so that
 * several replicas (or a Helm hook and a compose run) never race.
 */
export function migrationsDir(): string {
  if (process.env.MIGRATIONS_DIR) return process.env.MIGRATIONS_DIR;
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i++) {
    dir = resolve(dir, '..');
    try { readdirSync(resolve(dir, 'migrations')); return resolve(dir, 'migrations'); } catch { /* keep looking */ }
  }
  throw new Error('migrations directory not found');
}

export async function migrate(databaseUrl: string, log: (m: string) => void = console.log): Promise<string[]> {
  const sslEnabled = process.env.DATABASE_SSL === 'true' || process.env.DATABASE_SSL === '1';
  const client = new pg.Client({ connectionString: databaseUrl, ssl: sslEnabled ? { rejectUnauthorized: true } : undefined });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock(727274)');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Map((await client.query('SELECT version, checksum FROM schema_migrations')).rows.map((r) => [r.version, r.checksum]));
    const dir = migrationsDir();
    const files = readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
    for (const f of files) {
      const sql = readFileSync(resolve(dir, f), 'utf8');
      const sum = createHash('sha256').update(sql).digest('hex');
      const version = f.replace(/\.sql$/, '');
      if (done.has(version)) {
        if (done.get(version) !== sum) throw new Error(`Migration ${version} was changed after it was applied`);
        continue;
      }
      log(`applying ${version}`);
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [version, sum]);
        await client.query('COMMIT');
        applied.push(version);
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(`Migration ${version} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(727274)').catch(() => undefined);
    await client.end();
  }
  return applied;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  Object.assign(process.env, resolveFileVars(process.env));
  if (!process.env.MIGRATE_DATABASE_URL && process.env.MIGRATE_DATABASE_URL_FILE) process.env.MIGRATE_DATABASE_URL = readFileSync(process.env.MIGRATE_DATABASE_URL_FILE, 'utf8').trim();
  const url = process.env.MIGRATE_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) { console.error('Set MIGRATE_DATABASE_URL or DATABASE_URL'); process.exit(2); }
  migrate(url).then((a) => { console.log(`migrations complete (${a.length} applied)`); }).catch((e) => { console.error(e.message); process.exit(1); });
}
