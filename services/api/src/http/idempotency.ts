import type { FastifyReply, FastifyRequest } from 'fastify';
import { withTenant, one } from '../db/pool.js';
import { sha256 } from '../lib/crypto.js';
import { canonicalJson } from '../lib/canonical.js';
import { conflict } from '../lib/errors.js';

// Endpoints that return one-time secrets must never persist response bodies in plaintext replay cache.
const SENSITIVE_ROUTES = new Set([
  '/v1/agents/:id/keys',
  '/v1/admin/api-clients',
  '/v1/admin/webhooks',
  '/v1/auth/login',
  '/v1/auth/oidc/exchange',
  '/v1/oauth/token'
]);

/** Idempotency-Key support for POST (section 9.1), scoped per principal and retained for 24 hours. */
export async function idempotencyPreHandler(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const key = req.headers['idempotency-key'];
  if (req.method !== 'POST' || !key || !req.principal || typeof key !== 'string') return;
  if (key.length > 200) throw conflict('Idempotency-Key is too long');
  const routeUrl = req.routeOptions?.url ?? req.url.split('?')[0];
  if (SENSITIVE_ROUTES.has(routeUrl)) return;

  const p = req.principal;
  // Scope the stored key to the caller's principal so another user in the same tenant cannot replay it.
  const scopedKey = `${p.id}:${key}`;
  const path = req.url;
  const hash = sha256(canonicalJson({ path, body: req.body ?? null }));

  const existing = await withTenant(p.tenantId, async (db) => {
    // Clean up expired rows or stale in-progress rows from crashed workers (> 5 min).
    await db.query(
      `DELETE FROM idempotency_key
       WHERE tenant_id = $1 AND key = $2
         AND (created_at <= now() - interval '24 hours'
              OR (status_code IS NULL AND created_at <= now() - interval '5 minutes'))`,
      [p.tenantId, scopedKey]
    );
    const ins = await db.query(
      `INSERT INTO idempotency_key (tenant_id, key, method, path, request_hash)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id, key) DO NOTHING`,
      [p.tenantId, scopedKey, req.method, path, hash]
    );
    if ((ins.rowCount ?? 0) > 0) return undefined;
    return one(db, `SELECT * FROM idempotency_key WHERE tenant_id = $1 AND key = $2`, [p.tenantId, scopedKey]);
  });

  if (!existing) { (req as any).idempotencyKey = scopedKey; return; }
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
  // Only cache successful 2xx responses; release the key on 4xx/5xx so corrected retries succeed.
  if (reply.statusCode >= 400) {
    await withTenant(p.tenantId, (db) => db.query(`DELETE FROM idempotency_key WHERE tenant_id = $1 AND key = $2`, [p.tenantId, key]));
  } else {
    await withTenant(p.tenantId, (db) => db.query(
      `UPDATE idempotency_key SET status_code = $3, response_body = $4 WHERE tenant_id = $1 AND key = $2`,
      [p.tenantId, key, reply.statusCode, body === null ? null : JSON.stringify(body)]
    ));
  }
  return payload;
}
