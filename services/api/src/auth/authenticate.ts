import type { FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { safeEqual } from '../lib/crypto.js';
import { unauthorized } from '../lib/errors.js';
import { isUuid } from '../lib/uuid.js';
import { verifyAccessToken } from './tokens.js';
import { withTx, one } from '../db/pool.js';
import { sha256 } from '../lib/crypto.js';
import type { Role } from './rbac.js';

/**
 * Static API keys for machine callers that cannot run an OAuth flow (SCIM provisioning from
 * Entra or Okta, systems of record pushing events): "sk.<client_id>.<secret>".
 */
async function apiKeyPrincipal(token: string) {
  const parts = token.split('.');
  if (parts.length !== 4) throw unauthorized('Malformed API key');
  const clientId = `${parts[1]}.${parts[2]}`;
  if (!isUuid(parts[1])) throw unauthorized('Malformed API key');
  const c = await withTx(async (db) => {
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [parts[1]]);
    const row = await one(db, `SELECT * FROM api_client WHERE client_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`, [clientId]);
    if (row) await db.query(`UPDATE api_client SET last_used_at = now() WHERE client_id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '5 minutes')`, [clientId]);
    return row;
  });
  if (!c || !safeEqual(c.secret_hash, sha256(parts[3]))) throw unauthorized('Invalid API key');
  return { kind: 'client' as const, id: c.client_id, name: c.name, tenantId: c.tenant_id, roles: (c.roles as Role[]).map((role) => ({ role, bu_ids: c.bu_ids })), personId: null, scopes: c.scopes as string[] };
}

/**
 * Resolves the caller. Console users and API clients present platform access tokens
 * (issued after SSO exchange, break-glass login or client credentials). Internal
 * services (gateway, ingest) present the shared service token plus x-tenant-id.
 */
export async function authenticate(req: FastifyRequest): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw unauthorized();
  const token = header.slice(7).trim();

  if (req.url.startsWith('/internal/')) {
    if (!safeEqual(token, config().INTERNAL_SERVICE_TOKEN)) throw unauthorized('Invalid service token');
    const tenantId = req.headers['x-tenant-id'];
    req.principal = {
      kind: 'service', id: String(req.headers['x-service-name'] ?? 'internal'), name: 'internal service',
      tenantId: isUuid(tenantId) ? tenantId : '00000000-0000-0000-0000-000000000000', roles: []
    };
    return;
  }

  if (token.startsWith('sk.')) {
    const p = await apiKeyPrincipal(token);
    // SCIM keys may only call SCIM endpoints.
    if (p.scopes.includes('scim') !== req.url.startsWith('/scim/')) throw unauthorized('This key is not valid for this endpoint');
    req.principal = p;
    return;
  }
  const claims = await verifyAccessToken(token);
  req.principal = {
    kind: claims.kind, id: claims.sub, name: claims.name, email: claims.email,
    tenantId: claims.tid, roles: claims.roles ?? [], personId: claims.pid ?? null
  };
}
