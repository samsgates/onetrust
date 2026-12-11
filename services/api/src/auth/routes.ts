import { z } from 'zod';
import type { Router } from '../http/app.js';
import { config } from '../config.js';
import { withTenant, withTx, one, many, type Db } from '../db/pool.js';
import { hashPassword, randomToken, sha256, verifyPassword, safeEqual } from '../lib/crypto.js';
import { badRequest, forbidden, unauthorized, notFound } from '../lib/errors.js';
import { uuidv7 } from '../lib/uuid.js';
import { parse } from '../http/context.js';
import { audit } from '../services/audit.js';
import { issueAccessToken, verifyIdpToken } from './tokens.js';
import { ROLES, type RoleGrant, type Role, permissionsOf } from './rbac.js';
import { brand } from '../brand.js';

const REFRESH_COOKIE = 'platform_refresh';
const MAX_FAILED = 5;

async function tenantBySlug(slug: string | undefined) {
  const s = slug ?? config().DEFAULT_TENANT_SLUG;
  if (!s) throw badRequest('tenant is required');
  const t = await withTx((db) => one(db, `SELECT tenant_id, slug, name, region, status FROM tenant WHERE slug = $1`, [s]));
  if (!t || t.status !== 'active') throw unauthorized('Unknown or suspended tenant');
  return t;
}

export async function rolesOf(db: Db, userId: string): Promise<RoleGrant[]> {
  // Standing roles plus approved, unexpired just-in-time elevations.
  return (await many(db, `SELECT role, bu_ids FROM user_role WHERE user_id = $1
    UNION SELECT privilege AS role, NULL::uuid[] AS bu_ids FROM elevation WHERE user_id = $1 AND status = 'active' AND expires_at > now()`, [userId]))
    .map((r) => ({ role: r.role as Role, bu_ids: r.bu_ids }));
}

async function issueSession(db: Db, tenantId: string, user: any, reply: any, familyId = uuidv7()) {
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
    secure: config().COOKIE_SECURE !== 'false' && config().NODE_ENV === 'production'
  });
  return { access_token: access, token_type: 'Bearer', expires_in: config().AUTH_ACCESS_TTL_SECONDS, user: publicUser(user, roles) };
}

function publicUser(u: any, roles: RoleGrant[]) {
  return { user_id: u.user_id, email: u.email, display_name: u.display_name, theme: u.theme, locale: u.locale, roles, person_id: u.person_id };
}

export function authRoutes(r: Router) {
  // Sign-in screen metadata: tenant, region, which sign-in methods are enabled.
  r.route('GET', '/v1/auth/config', null, async (ctx) => {
    const q = parse(z.object({ tenant: z.string().optional() }), ctx.req.query, 'query');
    const cfg = config();
    let tenant: any = null;
    try { tenant = await tenantBySlug(q.tenant); } catch { tenant = null; }
    return {
      brand, tenant: tenant && { slug: tenant.slug, name: tenant.name, region: tenant.region },
      sso: cfg.OIDC_ISSUER ? { issuer: cfg.OIDC_ISSUER, client_id: cfg.OIDC_CLIENT_ID, audience: cfg.OIDC_AUDIENCE ?? cfg.OIDC_CLIENT_ID } : null,
      local_auth: !!cfg.LOCAL_AUTH_ENABLED
    };
  }, { public: true });

  // Break-glass / local login (disabled unless LOCAL_AUTH_ENABLED=true).
  r.route('POST', '/v1/auth/login', null, async (ctx) => {
    if (!config().LOCAL_AUTH_ENABLED) throw forbidden('Local sign-in is disabled; use single sign-on');
    const b = parse(z.object({ tenant: z.string().optional(), email: z.string().email(), password: z.string().min(1).max(512) }), ctx.req.body, 'body');
    const t = await tenantBySlug(b.tenant);
    return withTenant(t.tenant_id, async (db) => {
      const u = await one(db, `SELECT * FROM app_user WHERE tenant_id = $1 AND lower(email) = lower($2) AND auth_provider = 'local'`, [t.tenant_id, b.email]);
      const fail = async () => {
        if (u) await db.query(`UPDATE app_user SET failed_logins = failed_logins + 1,
          locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + interval '15 minutes' ELSE locked_until END WHERE user_id = $1`, [u.user_id, MAX_FAILED]);
        await audit(db, t.tenant_id, { type: 'user', id: u?.user_id ?? 'unknown' }, { action: 'auth.login_failed', payload: { email_hash: sha256(b.email.toLowerCase()) }, ip: ctx.req.ip });
        return unauthorized('Email or password is incorrect');
      };
      if (!u || u.status !== 'active' || !u.password_hash) throw await fail();
      if (u.locked_until && new Date(u.locked_until) > new Date()) throw unauthorized('Account is temporarily locked after failed attempts');
      if (!(await verifyPassword(b.password, u.password_hash))) throw await fail();
      await db.query(`UPDATE app_user SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE user_id = $1`, [u.user_id]);
      await audit(db, t.tenant_id, { type: 'user', id: u.user_id, name: u.display_name }, { action: u.is_break_glass ? 'auth.break_glass_login' : 'auth.login', ip: ctx.req.ip });
      return issueSession(db, t.tenant_id, u, ctx.reply);
    });
  }, { public: true });

  // Exchange an IdP token (OIDC authorization code + PKCE done in the console) for a session.
  r.route('POST', '/v1/auth/oidc/exchange', null, async (ctx) => {
    const b = parse(z.object({ tenant: z.string().optional(), id_token: z.string().min(20) }), ctx.req.body, 'body');
    const claims = await verifyIdpToken(b.id_token);
    const t = await tenantBySlug(b.tenant);
    const email = String(claims.email ?? claims.preferred_username ?? claims.upn ?? '');
    if (!email) throw unauthorized('Identity token has no email claim');
    const sub = String(claims.oid ?? claims.sub);
    return withTenant(t.tenant_id, async (db) => {
      const tenant = await one(db, `SELECT oidc_tenant_claim FROM tenant WHERE tenant_id = $1`, [t.tenant_id]);
      if (tenant?.oidc_tenant_claim && claims.tid !== tenant.oidc_tenant_claim) throw unauthorized('Identity belongs to another directory');
      let u = await one(db, `SELECT * FROM app_user WHERE tenant_id = $1 AND (external_id = $2 OR lower(email) = lower($3)) ORDER BY external_id = $2 DESC LIMIT 1`, [t.tenant_id, sub, email]);
      if (!u) {
        // Just-in-time provisioning with the default role (SCIM is the managed path).
        u = await one(db, `INSERT INTO app_user (tenant_id, email, display_name, auth_provider, external_id) VALUES ($1,$2,$3,'oidc',$4) RETURNING *`,
          [t.tenant_id, email, String(claims.name ?? email), sub]);
        await db.query(`INSERT INTO user_role (tenant_id, user_id, role) VALUES ($1,$2,$3)`, [t.tenant_id, u.user_id, config().OIDC_DEFAULT_ROLE]);
        const person = await one(db, `SELECT person_id FROM person WHERE tenant_id = $1 AND lower(email) = lower($2)`, [t.tenant_id, email]);
        if (person) await db.query(`UPDATE app_user SET person_id = $2 WHERE user_id = $1`, [u.user_id, person.person_id]);
      } else if (!u.external_id) {
        await db.query(`UPDATE app_user SET external_id = $2 WHERE user_id = $1`, [u.user_id, sub]);
      }
      if (u.status !== 'active') throw forbidden('Your account is disabled');
      await db.query(`UPDATE app_user SET last_login_at = now() WHERE user_id = $1`, [u.user_id]);
      await audit(db, t.tenant_id, { type: 'user', id: u.user_id, name: u.display_name }, { action: 'auth.sso_login', ip: ctx.req.ip });
      u = await one(db, `SELECT * FROM app_user WHERE user_id = $1`, [u.user_id]);
      return issueSession(db, t.tenant_id, u, ctx.reply);
    });
  }, { public: true });

  // Rotating refresh tokens with reuse detection (a reused token revokes the family).
  r.route('POST', '/v1/auth/refresh', null, async (ctx) => {
    const raw = ctx.req.cookies[REFRESH_COOKIE];
    if (!raw || !raw.includes('.')) throw unauthorized('No session');
    const [tenantId, token] = [raw.slice(0, raw.indexOf('.')), raw.slice(raw.indexOf('.') + 1)];
    return withTenant(tenantId, async (db) => {
      const rt = await one(db, `SELECT * FROM refresh_token WHERE token_hash = $1`, [sha256(token)]);
      if (!rt) throw unauthorized('Session expired');
      if (rt.revoked_at) {
        await db.query(`UPDATE refresh_token SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL`, [rt.family_id]);
        throw unauthorized('Session was revoked');
      }
      if (new Date(rt.expires_at) < new Date()) throw unauthorized('Session expired');
      await db.query(`UPDATE refresh_token SET revoked_at = now() WHERE token_id = $1`, [rt.token_id]);
      const u = await one(db, `SELECT * FROM app_user WHERE user_id = $1 AND status = 'active'`, [rt.user_id]);
      if (!u) throw unauthorized('Account disabled');
      return issueSession(db, tenantId, u, ctx.reply, rt.family_id);
    });
  }, { public: true });

  r.route('POST', '/v1/auth/logout', null, async (ctx) => {
    const raw = ctx.req.cookies[REFRESH_COOKIE];
    if (raw?.includes('.')) {
      const tenantId = raw.slice(0, raw.indexOf('.'));
      await withTenant(tenantId, (db) => db.query(`UPDATE refresh_token SET revoked_at = now() WHERE token_hash = $1`, [sha256(raw.slice(raw.indexOf('.') + 1))])).catch(() => undefined);
    }
    ctx.reply.clearCookie(REFRESH_COOKIE, { path: '/v1/auth' });
    return undefined;
  }, { public: true });

  // OAuth 2.0 client credentials (section 9.1) for automation, SCIM and CI.
  r.route('POST', '/v1/oauth/token', null, async (ctx) => {
    const b = parse(z.object({ grant_type: z.literal('client_credentials'), client_id: z.string(), client_secret: z.string() }), ctx.req.body, 'body');
    const c = await withTx(async (db) => {
      // client_id embeds the tenant id: <tenant uuid>.<random>
      const tenantId = b.client_id.split('.')[0];
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      return one(db, `SELECT * FROM api_client WHERE client_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`, [b.client_id]);
    }).catch(() => undefined);
    if (!c || !safeEqual(c.secret_hash, sha256(b.client_secret))) throw unauthorized('Invalid client credentials');
    await withTenant(c.tenant_id, (db) => db.query(`UPDATE api_client SET last_used_at = now() WHERE client_id = $1`, [c.client_id]));
    const roles: RoleGrant[] = c.roles.map((role: Role) => ({ role, bu_ids: c.bu_ids }));
    const token = await issueAccessToken(c.client_id, { tid: c.tenant_id, kind: 'client', name: c.name, roles }, 3600);
    return { access_token: token, token_type: 'Bearer', expires_in: 3600 };
  }, { public: true });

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
                           VALUES ($1,$2,$3,'local',$4,$5) RETURNING *`, [tenantId, email, name, await hashPassword(password), breakGlass]);
  for (const role of roles) {
    if (!ROLES.includes(role)) throw badRequest(`Unknown role ${role}`);
    await db.query(`INSERT INTO user_role (tenant_id, user_id, role) VALUES ($1,$2,$3)`, [tenantId, u.user_id, role]);
  }
  return u;
}
