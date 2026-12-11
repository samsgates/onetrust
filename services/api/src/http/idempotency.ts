import type { FastifyReply, FastifyRequest } from 'fastify';
import { withTenant, one } from '../db/pool.js';
import { sha256 } from '../lib/crypto.js';
import { canonicalJson } from '../lib/canonical.js';
import { conflict } from '../lib/errors.js';

/** Idempotency-Key support for POST (section 9.1), retained for 24 hours. */
export async function idempotencyPreHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const key = req.headers['idempotency-key'];
  if (req.method !== 'POST' || !key || !req.principal || typeof key !== 'string') return;
  if (key.length > 200) throw conflict('Idempotency-Key is too long');
  const p = req.principal;
  const hash = sha256(canonicalJson(req.body ?? null));
  const path = req.url.split('?')[0];
  const existing = await withTenant(p.tenantId, async (db) => {
    const row = await one(db, `SELECT * FROM idempotency_key WHERE tenant_id = $1 AND key = $2 AND created_at > now() - interval '24 hours'`, [p.tenantId, key]);
    if (!row) {
      await db.query(`DELETE FROM idempotency_key WHERE tenant_id = $1 AND key = $2`, [p.tenantId, key]);
      await db.query(`INSERT INTO idempotency_key (tenant_id, key, method, path, request_hash) VALUES ($1,$2,$3,$4,$5)`, [p.tenantId, key, req.method, path, hash]);
    }
    return row;
  });
  if (!existing) { (req as any).idempotencyKey = key; return; }
  if (existing.request_hash !== hash || existing.path !== path) throw conflict('Idempotency-Key was already used with a different request');
  if (existing.status_code === null) throw conflict('A request with this Idempotency-Key is still in progress');
  reply.header('idempotent-replayed', 'true');
  await reply.code(existing.status_code).send(existing.response_body);
}

export async function idempotencyOnSend(req: FastifyRequest, reply: FastifyReply, payload: unknown): Promise<unknown> {
  const key = (req as any).idempotencyKey as string | undefined;
  if (!key || !req.principal) return payload;
  const p = req.principal;
  let body: unknown = null;
  try { body = typeof payload === 'string' && payload ? JSON.parse(payload) : null; } catch { body = null; }
  if (reply.statusCode >= 500) {
    await withTenant(p.tenantId, (db) => db.query(`DELETE FROM idempotency_key WHERE tenant_id = $1 AND key = $2`, [p.tenantId, key]));
  } else {
    await withTenant(p.tenantId, (db) => db.query(`UPDATE idempotency_key SET status_code = $3, response_body = $4 WHERE tenant_id = $1 AND key = $2`, [p.tenantId, key, reply.statusCode, body === null ? null : JSON.stringify(body)]));
  }
  return payload;
}
