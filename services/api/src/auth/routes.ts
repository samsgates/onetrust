import { z } from 'zod';
import type { Router } from '../http/app.js';
import { config } from '../config.js';
import { withTenant, withTx, one, many, type Db } from '../db/pool.js';
import { FieldCipher, hashPassword, randomToken, sha256, verifyPassword, safeEqual } from '../lib/crypto.js';
import { badRequest, forbidden, unauthorized, notFound } from '../lib/errors.js';
import { isUuid, uuidv7 } from '../lib/uuid.js';
import { parse } from '../http/context.js';
import { audit } from '../services/audit.js';
import { discoverOidc, exchangeOidcCode, issueAccessToken, verifyIdpToken } from './tokens.js';
import { ROLES, type RoleGrant, type Role, permissionsOf } from './rbac.js';
import { brand } from '../brand.js';
import { loadTenantSaml, samlReady, loginPath as samlLoginPath } from './saml.js';

const REFRESH_COOKIE = 'platform_refresh';
const MAX_FAILED = 5;
// Constant-time dummy hash used when a login email does not exist so timing does not leak account existence.
let dummyHashPromise: Promise<string> | undefined;
const dummyHash = () => (dummyHashPromise ??= hashPassword('dummy-timing-equalisation-password'));
const cookieSecure = () => config().COOKIE_SECURE === 'true' || (config().COOKIE_SECURE !== 'false' && config().NODE_ENV === 'production');

export interface TenantSsoRow {
  tenant_id: string;
  enabled: boolean;
  provider: string;
  issuer: string | null;
  client_id: string | null;
  client_secret_enc: string | null;
  audience: string | null;
  jwks_uri: string | null;
  scopes: string;
  default_role: Role;
  allowed_domains: string[];
  tenant_claim: string | null;
  local_auth_enabled: boolean;
  updated_by: string | null;
  updated_at: string | null;
}

export async function loadTenantSso(db: Db, tenantId: string): Promise<TenantSsoRow> {
  const row = await one(db, `SELECT * FROM tenant_sso_config WHERE tenant_id = $1`, [tenantId]);
  if (row) return row as TenantSsoRow;
  return {
    tenant_id: tenantId,
    enabled: false,
    provider: 'custom',
    issuer: null,
    client_id: null,
    client_secret_enc: null,
    audience: null,
    jwks_uri: null,
    scopes: 'openid profile email',
    default_role: 'viewer',
    allowed_domains: [],
    tenant_claim: null,
    local_auth_enabled: true,
    updated_by: null,
    updated_at: null
  };
}

async function tenantBySlug(slug: string | undefined) {
  const s = slug ?? config().DEFAULT_TENANT_SLUG;
  if (!s) throw badRequest('tenant is required');
  const t = await withTx((db) => one(db, `SELECT tenant_id, slug, name, region, status FROM tenant WHERE slug = $1`, [s]));
  if (!t || t.status !== 'active') throw unauthorized('Unknown or suspended tenant');
  return t;
}

function allowedRedirectUris(): string[] {
  const cfg = config();
  const uris = new Set<string>();
  if (cfg.PUBLIC_BASE_URL) uris.add(`${cfg.PUBLIC_BASE_URL.replace(/\/+$/, '')}/signin`);
  if (cfg.CONSOLE_ORIGIN) uris.add(`${cfg.CONSOLE_ORIGIN.replace(/\/+$/, '')}/signin`);
  return [...uris];
}

export async function rolesOf(db: Db, userId: string): Promise<RoleGrant[]> {
  // Standing roles plus approved, unexpired just-in-time elevations.
  return (await many(db, `SELECT role, bu_ids FROM user_role WHERE user_id = $1
    UNION SELECT privilege AS role, NULL::uuid[] AS bu_ids FROM elevation WHERE user_id = $1 AND status = 'active' AND expires_at > now()`, [userId]))
    .map((r) => ({ role: r.role as Role, bu_ids: r.bu_ids }));
}

export async function issueSession(db: Db, tenantId: string, user: any, reply: any, familyId = uuidv7()) {
  const roles = await rolesOf(db, user.user_id);
  const access = await issueAccessToken(user.user_id, {
    tid: tenantId, kind: 'user', name: user.display_name, email: user.email, roles, pid: user.person_id
  });
  const refresh = randomToken(32);
  const ttl = config().AUTH_REFRESH_TTL_SECONDS;
  await db.query(
    `INSERT INTO refresh_token (tenant_id, user_id, token_hash, family_id, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(secs => $5))`,
    [tenantId, user.user_id, sha256(refresh), familyId, ttl]
  );
  reply.setCookie(REFRESH_COOKIE, `${tenantId}.${refresh}`, {
    httpOnly: true, sameSite: 'strict', path: '/v1/auth', maxAge: ttl,
    secure: cookieSecure()
  });
  return { access_token: access, token_type: 'Bearer', expires_in: config().AUTH_ACCESS_TTL_SECONDS, user: publicUser(user, roles) };
}

function publicUser(u: any, roles: RoleGrant[]) {
  return { user_id: u.user_id, email: u.email, display_name: u.display_name, theme: u.theme, locale: u.locale, roles, person_id: u.person_id };
}

export function authRoutes(r: Router) {
  // Sign-in screen metadata: tenant, region, and tenant-configured sign-in methods.
  r.route('GET', '/v1/auth/config', null, async (ctx) => {
    const q = parse(z.object({ tenant: z.string().optional() }), ctx.req.query, 'query');
    let tenant: any = null;
    try { tenant = await tenantBySlug(q.tenant); } catch { tenant = null; }
    if (!tenant) {
      return { brand, tenant: null, sso: null, saml: null, local_auth: true };
    }
    const [ssoCfg, samlCfg] = await withTenant(tenant.tenant_id, async (db) =>
      [await loadTenantSso(db, tenant.tenant_id), await loadTenantSaml(db, tenant.tenant_id)] as const);
    let sso: Record<string, unknown> | null = null;
    if (ssoCfg.enabled && ssoCfg.issuer && ssoCfg.client_id) {
      let authorizationEndpoint: string | null = null;
      let discoveryError: string | undefined;
      try {
        const doc = await discoverOidc(ssoCfg.issuer);
        authorizationEndpoint = doc.authorization_endpoint;
      } catch (e) {
        discoveryError = (e as Error).message;
      }
      sso = {
        provider: ssoCfg.provider,
        issuer: ssoCfg.issuer,
        client_id: ssoCfg.client_id,
        audience: ssoCfg.audience ?? ssoCfg.client_id,
        scopes: ssoCfg.scopes || 'openid profile email',
        authorization_endpoint: authorizationEndpoint,
        ...(discoveryError ? { discovery_error: discoveryError } : {})
      };
    }
    return {
      brand,
      tenant: { slug: tenant.slug, name: tenant.name, region: tenant.region },
      sso,
      saml: samlReady(samlCfg) ? { label: samlCfg.label, login_url: samlLoginPath(tenant.slug) } : null,
      local_auth: ssoCfg.local_auth_enabled
    };
  }, { public: true });

  // Break-glass / local login (controlled per tenant in Admin -> SSO settings).
  r.route('POST', '/v1/auth/login', null, async (ctx) => {
    const b = parse(z.object({ tenant: z.string().optional(), email: z.string().email(), password: z.string().min(1).max(512) }), ctx.req.body, 'body');
    const t = await tenantBySlug(b.tenant);
    // Return a result object instead of throwing inside withTenant so failed-login counters
    // and audit events actually commit rather than getting rolled back.
    const outcome = await withTenant(t.tenant_id, async (db) => {
      const ssoCfg = await loadTenantSso(db, t.tenant_id);
      if (!ssoCfg.local_auth_enabled) {
        return { ok: false as const, err: forbidden('Local password sign-in is disabled for this tenant; use single sign-on') };
      }
      const u = await one(db, `SELECT * FROM app_user WHERE tenant_id = $1 AND lower(email) = lower($2) AND auth_provider = 'local'`, [t.tenant_id, b.email]);
      const recordFail = async () => {
        if (u) await db.query(`UPDATE app_user SET failed_logins = failed_logins + 1,
          locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + interval '15 minutes' ELSE locked_until END WHERE user_id = $1`, [u.user_id, MAX_FAILED]);
        await audit(db, t.tenant_id, { type: 'user', id: u?.user_id ?? 'unknown' }, { action: 'auth.login_failed', payload: { email_hash: sha256(b.email.toLowerCase()) }, ip: ctx.req.ip });
        return { ok: false as const, err: unauthorized('Email or password is incorrect') };
      };
      if (!u || u.status !== 'active' || !u.password_hash) {
        await verifyPassword(b.password, await dummyHash()).catch(() => false);
        return recordFail();
      }
      if (u.locked_until && new Date(u.locked_until) > new Date()) {
        await verifyPassword(b.password, await dummyHash()).catch(() => false);
        await audit(db, t.tenant_id, { type: 'user', id: u.user_id }, { action: 'auth.login_locked', payload: { email_hash: sha256(b.email.toLowerCase()) }, ip: ctx.req.ip });
        return { ok: false as const, err: unauthorized('Email or password is incorrect') };
      }
      if (!(await verifyPassword(b.password, u.password_hash))) return recordFail();
      await db.query(`UPDATE app_user SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE user_id = $1`, [u.user_id]);
      await audit(db, t.tenant_id, { type: 'user', id: u.user_id, name: u.display_name }, { action: u.is_break_glass ? 'auth.break_glass_login' : 'auth.login', ip: ctx.req.ip });
      return { ok: true as const, session: await issueSession(db, t.tenant_id, u, ctx.reply) };
    });
    if (!outcome.ok) throw outcome.err;
    return outcome.session;
  }, { public: true, authRateLimit: true });

  // Exchange either an OIDC authorization code (+ PKCE, exchanged server-side) or a direct id_token for a session.
  r.route('POST', '/v1/auth/oidc/exchange', null, async (ctx) => {
    const b = parse(z.union([
      z.object({
        tenant: z.string().optional(),
        code: z.string().min(1).max(4096),
        code_verifier: z.string().min(32).max(256),
        redirect_uri: z.string().url(),
        nonce: z.string().min(8).max(256).optional()
      }),
      z.object({
        tenant: z.string().optional(),
        id_token: z.string().min(20),
        nonce: z.string().min(8).max(256).optional()
      })
    ]), ctx.req.body, 'body');
    const t = await tenantBySlug(b.tenant);
    const ssoCfg = await withTenant(t.tenant_id, (db) => loadTenantSso(db, t.tenant_id));
    if (!ssoCfg.enabled || !ssoCfg.issuer || !ssoCfg.client_id) {
      throw unauthorized('Single sign-on is not enabled for this tenant');
    }

    let idToken: string;
    if ('code' in b) {
      const allowed = allowedRedirectUris();
      if (!allowed.includes(b.redirect_uri)) {
        throw badRequest('Invalid OIDC redirect_uri');
      }
      const clientSecret = ssoCfg.client_secret_enc
        ? FieldCipher.fromConfig().decrypt(ssoCfg.client_secret_enc, `sso:${t.tenant_id}:client_secret`)
        : null;
      const exchanged = await exchangeOidcCode({
        issuer: ssoCfg.issuer,
        clientId: ssoCfg.client_id,
        clientSecret,
        code: b.code,
        codeVerifier: b.code_verifier,
        redirectUri: b.redirect_uri
      });
      idToken = exchanged.id_token;
    } else {
      // A bare id_token is a bearer credential with no proof it was issued to this browser; anyone who
      // obtains one (logs, another app with the same client) could replay it until it expires.
      if (!config().OIDC_ALLOW_ID_TOKEN_EXCHANGE) throw badRequest('Sign in with the authorization code flow; direct id_token exchange is disabled');
      idToken = b.id_token;
    }

    const claims = await verifyIdpToken(idToken, {
      issuer: ssoCfg.issuer,
      audience: ssoCfg.audience || ssoCfg.client_id,
      jwksUri: ssoCfg.jwks_uri,
      expectedNonce: b.nonce
    });
    const email = String(claims.email ?? claims.preferred_username ?? claims.upn ?? '').trim().toLowerCase();
    if (!email) throw unauthorized('Identity token has no email claim');
    if (ssoCfg.allowed_domains.length > 0) {
      const domain = email.split('@')[1]?.toLowerCase() ?? '';
      const permitted = ssoCfg.allowed_domains.map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
      if (permitted.length > 0 && !permitted.includes(domain)) {
        throw forbidden(`Email domain '${domain || 'unknown'}' is not allowed for this tenant`);
      }
    }
    const rawSub = claims.oid ?? claims.sub;
    if (typeof rawSub !== 'string' || !rawSub.trim()) throw unauthorized('Identity token has no subject claim');
    const sub = rawSub.trim();
    return withTenant(t.tenant_id, async (db) => {
      if (ssoCfg.tenant_claim && claims.tid !== ssoCfg.tenant_claim) throw unauthorized('Identity belongs to another directory');
      // First look up by immutable external_id; only fall back to email matching for verified
      // non-local, non-break-glass accounts so SSO cannot hijack local break-glass admins.
      let u = await one(db, `SELECT * FROM app_user WHERE tenant_id = $1 AND external_id = $2`, [t.tenant_id, sub]);
      if (!u && claims.email_verified !== false) {
        u = await one(db, `SELECT * FROM app_user WHERE tenant_id = $1 AND lower(email) = lower($2) AND auth_provider <> 'local' AND is_break_glass = false`, [t.tenant_id, email]);
      }
      if (!u) {
        // Just-in-time provisioning with the tenant's configured default role (SCIM is the managed path).
        u = await one(db, `INSERT INTO app_user (tenant_id, email, display_name, auth_provider, external_id) VALUES ($1,$2,$3,'oidc',$4) RETURNING *`,
          [t.tenant_id, email, String(claims.name ?? email), sub]);
        await db.query(`INSERT INTO user_role (tenant_id, user_id, role) VALUES ($1,$2,$3)`, [t.tenant_id, u.user_id, ssoCfg.default_role || 'viewer']);
        const person = await one(db, `SELECT person_id FROM person WHERE tenant_id = $1 AND lower(email) = lower($2)`, [t.tenant_id, email]);
        if (person) await db.query(`UPDATE app_user SET person_id = $2 WHERE user_id = $1`, [u.user_id, person.person_id]);
      } else if (!u.external_id) {
        await db.query(`UPDATE app_user SET external_id = $2 WHERE user_id = $1`, [u.user_id, sub]);
      }
      if (u.status !== 'active') throw forbidden('Your account is disabled');
      await db.query(`UPDATE app_user SET last_login_at = now() WHERE user_id = $1`, [u.user_id]);
      await audit(db, t.tenant_id, { type: 'user', id: u.user_id, name: u.display_name }, { action: 'auth.sso_login', payload: { provider: ssoCfg.provider }, ip: ctx.req.ip });
      u = await one(db, `SELECT * FROM app_user WHERE user_id = $1`, [u.user_id]);
      return issueSession(db, t.tenant_id, u, ctx.reply);
    });
  }, { public: true, authRateLimit: true });

  // Rotating refresh tokens with reuse detection (a reused token revokes the family).
  r.route('POST', '/v1/auth/refresh', null, async (ctx) => {
    const raw = ctx.req.cookies[REFRESH_COOKIE];
    if (!raw || !raw.includes('.')) throw unauthorized('No session');
    const [tenantId, token] = [raw.slice(0, raw.indexOf('.')), raw.slice(raw.indexOf('.') + 1)];
    if (!isUuid(tenantId) || !token) throw unauthorized('No session');
    const activeTenant = await withTx((db) => one(db, `SELECT 1 FROM tenant WHERE tenant_id = $1 AND status = 'active'`, [tenantId]));
    if (!activeTenant) throw unauthorized('Unknown or suspended tenant');
    // Return error sentinel from withTenant so family revocation commits on reuse detection.
    const outcome = await withTenant(tenantId, async (db) => {
      const rt = await one(db, `SELECT * FROM refresh_token WHERE token_hash = $1 FOR UPDATE`, [sha256(token)]);
      if (!rt) return { ok: false as const, err: unauthorized('Session expired') };
      if (rt.revoked_at) {
        await db.query(`UPDATE refresh_token SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL`, [rt.family_id]);
        await audit(db, tenantId, { type: 'user', id: rt.user_id }, { action: 'auth.refresh_reuse_detected', payload: { family_id: rt.family_id }, ip: ctx.req.ip });
        return { ok: false as const, err: unauthorized('Session was revoked') };
      }
      if (new Date(rt.expires_at) < new Date()) return { ok: false as const, err: unauthorized('Session expired') };
      await db.query(`UPDATE refresh_token SET revoked_at = now() WHERE token_id = $1 AND revoked_at IS NULL`, [rt.token_id]);
      const u = await one(db, `SELECT * FROM app_user WHERE user_id = $1 AND status = 'active'`, [rt.user_id]);
      if (!u) return { ok: false as const, err: unauthorized('Account disabled') };
      return { ok: true as const, session: await issueSession(db, tenantId, u, ctx.reply, rt.family_id) };
    });
    if (!outcome.ok) throw outcome.err;
    return outcome.session;
  }, { public: true });

  r.route('POST', '/v1/auth/logout', null, async (ctx) => {
    const raw = ctx.req.cookies[REFRESH_COOKIE];
    if (raw?.includes('.')) {
      const tenantId = raw.slice(0, raw.indexOf('.'));
      const token = raw.slice(raw.indexOf('.') + 1);
      if (isUuid(tenantId) && token) {
        await withTenant(tenantId, async (db) => {
          const rt = await one(db, `SELECT family_id FROM refresh_token WHERE token_hash = $1`, [sha256(token)]);
          if (rt) await db.query(`UPDATE refresh_token SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL`, [rt.family_id]);
        }).catch(() => undefined);
      }
    }
    ctx.reply.clearCookie(REFRESH_COOKIE, { path: '/v1/auth', httpOnly: true, sameSite: 'strict', secure: cookieSecure() });
    return undefined;
  }, { public: true });

  // OAuth 2.0 client credentials (section 9.1) for automation, SCIM and CI.
  r.route('POST', '/v1/oauth/token', null, async (ctx) => {
    const b = parse(z.object({ grant_type: z.literal('client_credentials'), client_id: z.string(), client_secret: z.string() }), ctx.req.body, 'body');
    const tenantId = b.client_id.split('.')[0];
    if (!isUuid(tenantId)) throw unauthorized('Invalid client credentials');
    const secretDigest = sha256(b.client_secret);
    const c = await withTx(async (db) => {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      return one(db, `SELECT c.* FROM api_client c
        JOIN tenant t ON t.tenant_id = c.tenant_id
        WHERE c.client_id = $1 AND t.status = 'active' AND c.revoked_at IS NULL AND (c.expires_at IS NULL OR c.expires_at > now())`, [b.client_id]);
    }).catch(() => undefined);
    if (!c || !safeEqual(c.secret_hash, secretDigest)) throw unauthorized('Invalid client credentials');
    const scopes: string[] = Array.isArray(c.scopes) ? c.scopes : [];
    // Prevent SCIM-scoped clients (which may hold tenant_admin for provisioning) from minting general API JWTs.
    if (scopes.includes('scim')) throw forbidden('SCIM clients must authenticate directly to /scim/v2 with their API key');
    await withTenant(c.tenant_id, (db) => db.query(`UPDATE api_client SET last_used_at = now() WHERE client_id = $1`, [c.client_id]));
    const roles: RoleGrant[] = c.roles.map((role: Role) => ({ role, bu_ids: c.bu_ids }));
    const token = await issueAccessToken(c.client_id, { tid: c.tenant_id, kind: 'client', name: c.name, roles, scopes }, 3600);
    return { access_token: token, token_type: 'Bearer', expires_in: 3600 };
  }, { public: true, authRateLimit: true });

  r.route('GET', '/v1/me', null, async (ctx) => {
    const perms = [...permissionsOf(ctx.p)];
    if (ctx.p.kind !== 'user') return { kind: ctx.p.kind, id: ctx.p.id, name: ctx.p.name, roles: ctx.p.roles, permissions: perms };
    return ctx.tx(async (db) => {
      const u = await one(db, `SELECT * FROM app_user WHERE user_id = $1`, [ctx.p.id]);
      if (!u) throw notFound('User');
      const t = await one(db, `SELECT slug, name, region, deployment_mode, reporting_currency, settings FROM tenant WHERE tenant_id = $1`, [ctx.tenantId]);
      return { ...publicUser(u, ctx.p.roles), permissions: perms, tenant: { ...t, default_theme: t.settings?.default_theme ?? 'system' } };
    });
  });

  // Theme and locale persist per user (FR-ADM-04).
  r.route('PATCH', '/v1/me/preferences', null, async (ctx) => {
    const b = ctx.body(z.object({ theme: z.enum(['light', 'dark', 'system']).optional(), locale: z.string().max(20).optional() }));
    if (ctx.p.kind !== 'user') throw forbidden('Only users have preferences');
    return ctx.tx(async (db) => one(db, `UPDATE app_user SET theme = coalesce($2, theme), locale = coalesce($3, locale) WHERE user_id = $1 RETURNING theme, locale`, [ctx.p.id, b.theme ?? null, b.locale ?? null]));
  });
}

export async function createLocalUser(db: Db, tenantId: string, email: string, name: string, password: string, roles: Role[], breakGlass = false) {
  if (password.length < 14) throw badRequest('Password must be at least 14 characters');
  const u = await one(db, `INSERT INTO app_user (tenant_id, email, display_name, auth_provider, password_hash, is_break_glass)
                           VALUES ($1,$2,$3,'local',$4,$5) RETURNING *`, [tenantId, email.trim().toLowerCase(), name, await hashPassword(password), breakGlass]);
  for (const role of roles) {
    if (!ROLES.includes(role)) throw badRequest(`Unknown role ${role}`);
    await db.query(`INSERT INTO user_role (tenant_id, user_id, role) VALUES ($1,$2,$3)`, [tenantId, u.user_id, role]);
  }
  return u;
}
