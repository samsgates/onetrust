import type { Db } from '../db/pool.js';
import { getPool } from '../db/pool.js';

export interface EnqueueOpts { runAt?: Date; dedupeKey?: string; maxAttempts?: number; createdBy?: string }

/** Enqueue a durable job. With dedupeKey, a queued or running duplicate is ignored. */
export async function enqueue(db: Db | null, tenantId: string | null, kind: string, payload: Record<string, unknown> = {}, opts: EnqueueOpts = {}): Promise<string | null> {
  const dedupeKey = opts.dedupeKey ? (tenantId && !opts.dedupeKey.includes(tenantId) ? `${tenantId}:${opts.dedupeKey}` : opts.dedupeKey) : null;
  const q = `INSERT INTO job (tenant_id, kind, payload, run_at, dedupe_key, max_attempts, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status = 'queued' DO NOTHING
             RETURNING job_id`;
  const params = [tenantId, kind, payload, opts.runAt ?? new Date(), dedupeKey, opts.maxAttempts ?? 5, opts.createdBy ?? null];
  const r = db ? await db.query(q, params) : await getPool().query(q, params);
  return r.rows[0]?.job_id ?? null;
}
