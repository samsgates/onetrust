import { X509Certificate, randomBytes } from 'node:crypto';
import { DOMParser } from '@xmldom/xmldom';
import { SAML, ValidateInResponseTo, type CacheProvider, type Profile } from '@node-saml/node-saml';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Router } from '../http/app.js';
import { config } from '../config.js';
import { withTenant, withTx, one, type Db } from '../db/pool.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { badRequest, forbidden, unauthorized } from '../lib/errors.js';
import { isUuid } from '../lib/uuid.js';
import { parse } from '../http/context.js';
import { audit } from '../services/audit.js';
import { ROLES, type Role } from './rbac.js';
import { issueSession } from './routes.js';
import { normalizeAllowedDomains } from '../domain/admin/tenant-config.js';
import { assertSafeOutboundUrlSync } from '../lib/outbound.js';

/**
 * SAML 2.0 service provider (SP-initiated, HTTP-Redirect AuthnRequest, HTTP-POST response).
 *
 * Flow:
 *  1. The console navigates to GET /v1/auth/saml/:tenant/login. We store the AuthnRequest ID
 *     with a hash of a random browser-binding value, set that value in an httpOnly cookie, and
 *     redirect to the IdP.
 *  2. The IdP posts the response to /v1/auth/saml/:tenant/acs. node-saml checks the XML
 *     signature against the tenant's pinned IdP certificates, the audience, the destination,
 *     the time window and InResponseTo (which must name one of our outstanding requests).
 *     Assertion IDs are remembered until expiry, so a response cannot be replayed.
 *  3. On success we mint a one-time code (60 s) and redirect to /signin#saml_code=…; the
 *     console swaps it at POST /v1/auth/saml/exchange. The exchange requires the binding
 *     cookie from step 1, so a response captured for one browser cannot sign in another
 *     (login CSRF), and the session cookie is only ever set on a same-origin request.
 */

const BINDING_COOKIE = 'platform_saml_binding';
const REQUEST_TTL_MS = 10 * 60_000;
const CODE_TTL_SECONDS = 60;
const CLOCK_SKEW_MS = 60_000;
const TRANSIENT = 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient';

export interface TenantSamlRow {
  tenant_id: string;
  enabled: boolean;
  label: string;
  idp_entity_id: string | null;
  idp_sso_url: string | null;
  idp_certs: string[];
  email_attribute: string | null;
  name_attribute: string | null;
  want_response_signed: boolean;
  default_role: Role;
  allowed_domains: string[];
  updated_by: string | null;
  updated_at: string | null;
}

export async function loadTenantSaml(db: Db, tenantId: string): Promise<TenantSamlRow> {
  const row = await one(db, `SELECT * FROM tenant_saml_config WHERE tenant_id = $1`, [tenantId]);
  if (row) return row as TenantSamlRow;
  return {
    tenant_id: tenantId, enabled: false, label: 'SAML single sign-on', idp_entity_id: null, idp_sso_url: null,
    idp_certs: [], email_attribute: null, name_attribute: null, want_response_signed: false,
    default_role: 'viewer', allowed_domains: [], updated_by: null, updated_at: null
  };
}

export function samlReady(c: TenantSamlRow): boolean {
  return c.enabled && Boolean(c.idp_sso_url) && c.idp_certs.length > 0;
}

const base = () => config().PUBLIC_BASE_URL.replace(/\/+$/, '');
const consoleBase = () => (config().CONSOLE_ORIGIN || config().PUBLIC_BASE_URL).replace(/\/+$/, '');
export const spEntityId = (slug: string) => `${base()}/v1/auth/saml/${encodeURIComponent(slug)}/metadata`;
export const acsUrl = (slug: string) => `${base()}/v1/auth/saml/${encodeURIComponent(slug)}/acs`;
export const loginPath = (slug: string) => `/v1/auth/saml/${encodeURIComponent(slug)}/login`;
const cookieSecure = () => config().COOKIE_SECURE === 'true' || (config().COOKIE_SECURE !== 'false' && config().NODE_ENV === 'production');

export function safeNextPath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\') || raw.length > 512) return '/';
  return raw;
}

// ---------- certificates and metadata ----------

/** Accepts PEM or bare base64 DER; returns normalised PEM or throws. */
export function normalizeCert(raw: string): { pem: string; subject: string; notAfter: string; fingerprint256: string } {
  const body = raw.replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '');
  if (!body || !/^[A-Za-z0-9+/=]+$/.test(body)) throw badRequest('IdP certificate must be a PEM or base64 X.509 certificate');
  const pem = `-----BEGIN CERTIFICATE-----\n${body.match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
  let x: X509Certificate;
  try { x = new X509Certificate(pem); } catch { throw badRequest('IdP certificate could not be parsed'); }
  return { pem, subject: x.subject, notAfter: new Date(x.validTo).toISOString(), fingerprint256: x.fingerprint256 };
}

const MD = 'urn:oasis:names:tc:SAML:2.0:metadata';
const DS = 'http://www.w3.org/2000/09/xmldsig#';
const REDIRECT_BINDING = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';

/** Reads entity ID, SSO URL (HTTP-Redirect) and signing certificates from IdP metadata XML. */
export function parseIdpMetadata(xml: string): { entity_id: string | null; sso_url: string | null; certs: string[] } {
  if (xml.length > 1_000_000) throw badRequest('Metadata is too large');
  if (/<!DOCTYPE/i.test(xml)) throw badRequest('Metadata with a DOCTYPE is not accepted');
  let doc: Document;
  try {
    doc = new DOMParser({ onError: (level: string, msg: string) => { if (level !== 'warning') throw new Error(msg); } } as any)
      .parseFromString(xml, 'text/xml') as unknown as Document;
  } catch {
    throw badRequest('Metadata is not well-formed XML');
  }
  const ed = doc.getElementsByTagNameNS(MD, 'EntityDescriptor')[0];
  const idp = doc.getElementsByTagNameNS(MD, 'IDPSSODescriptor')[0];
  if (!ed || !idp) throw badRequest('Metadata has no IDPSSODescriptor');
  let ssoUrl: string | null = null;
  const services = idp.getElementsByTagNameNS(MD, 'SingleSignOnService');
  for (let i = 0; i < services.length; i++) {
    if (services[i].getAttribute('Binding') === REDIRECT_BINDING) { ssoUrl = services[i].getAttribute('Location'); break; }
  }
  const certs = new Set<string>();
  const keys = idp.getElementsByTagNameNS(MD, 'KeyDescriptor');
  for (let i = 0; i < keys.length; i++) {
    const use = keys[i].getAttribute('use');
    if (use && use !== 'signing') continue;
    const x = keys[i].getElementsByTagNameNS(DS, 'X509Certificate');
    for (let j = 0; j < x.length; j++) {
      const text = (x[j].textContent ?? '').trim();
      if (text) certs.add(normalizeCert(text).pem);
    }
  }
  return { entity_id: ed.getAttribute('entityID'), sso_url: ssoUrl, certs: [...certs] };
}

// ---------- node-saml wiring ----------

interface RequestContext { tenantId: string; bindingHash?: string; nextPath?: string; consumed?: { binding_hash: string; next_path: string } }

function cacheProvider(rc: RequestContext): CacheProvider {
  return {
    async saveAsync(key, value) {
      if (!rc.bindingHash) throw new Error('No browser binding for SAML request');
      await withTenant(rc.tenantId, (db) => db.query(
        `INSERT INTO saml_request (tenant_id, request_id, binding_hash, next_path, expires_at)
         VALUES ($1,$2,$3,$4, now() + make_interval(secs => $5))`,
        [rc.tenantId, key, rc.bindingHash, rc.nextPath ?? '/', REQUEST_TTL_MS / 1000]));
      return { value, createdAt: Date.now() };
    },
    async getAsync(key) {
      const row = await withTenant(rc.tenantId, (db) => one(db,
        `SELECT created_at FROM saml_request WHERE tenant_id = $1 AND request_id = $2 AND expires_at > now()`, [rc.tenantId, key]));
      return row ? new Date(row.created_at).toISOString() : null;
    },
    async removeAsync(key) {
      if (!key) return null;
      const row = await withTenant(rc.tenantId, (db) => one(db,
        `DELETE FROM saml_request WHERE tenant_id = $1 AND request_id = $2 RETURNING created_at`, [rc.tenantId, key]));
      return row ? new Date(row.created_at).toISOString() : null;
    },
    async consumeAsync(key) {
      const row = await withTenant(rc.tenantId, (db) => one(db,
        `DELETE FROM saml_request WHERE tenant_id = $1 AND request_id = $2 AND expires_at > now()
         RETURNING created_at, binding_hash, next_path`, [rc.tenantId, key]));
      if (!row) return null;
      rc.consumed = { binding_hash: row.binding_hash, next_path: row.next_path };
      return new Date(row.created_at).toISOString();
    },
    async saveIfAbsentAsync(key, _value, expiresAtMs) {
      const row = await withTenant(rc.tenantId, (db) => one(db,
        `INSERT INTO saml_assertion_seen (tenant_id, assertion_id, expires_at) VALUES ($1,$2,$3)
         ON CONFLICT DO NOTHING RETURNING 1 AS ok`, [rc.tenantId, sha256(key), new Date(expiresAtMs)]));
      return Boolean(row);
    }
  };
}

export function buildSaml(slug: string, cfg: TenantSamlRow, rc: RequestContext): SAML {
  return new SAML({
    issuer: spEntityId(slug),
    callbackUrl: acsUrl(slug),
    audience: spEntityId(slug),
    entryPoint: cfg.idp_sso_url ?? undefined,
    idpCert: cfg.idp_certs,
    idpIssuer: cfg.idp_entity_id ?? undefined,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: cfg.want_response_signed,
    validateInResponseTo: ValidateInResponseTo.always,
    requestIdExpirationPeriodMs: REQUEST_TTL_MS,
    rejectReplayedAssertions: true,
    acceptedClockSkewMs: CLOCK_SKEW_MS,
    maxAssertionAgeMs: REQUEST_TTL_MS,
    identifierFormat: null,
    disableRequestedAuthnContext: true,
    signatureAlgorithm: 'sha256',
    generateUniqueId: () => `_${randomBytes(20).toString('hex')}`,
    cacheProvider: cacheProvider(rc)
  });
}

// ---------- attribute mapping ----------

const EMAIL_KEYS = ['email', 'mail', 'urn:oid:0.9.2342.19200300.100.1.3',
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn'];
const NAME_KEYS = ['displayName', 'name', 'urn:oid:2.16.840.1.113730.3.1.241',
  'http://schemas.microsoft.com/identity/claims/displayname', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name'];

function attr(profile: Profile, key: string | null | undefined): string | null {
  if (!key) return null;
  const v = profile[key] ?? (profile.attributes as Record<string, unknown> | undefined)?.[key];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === 'string' && s.trim() ? s.trim() : null;
}

export function mapProfile(profile: Profile, cfg: Pick<TenantSamlRow, 'email_attribute' | 'name_attribute'>) {
  let email = attr(profile, cfg.email_attribute);
  for (const k of EMAIL_KEYS) email ??= attr(profile, k);
  if (!email && profile.nameID && /^[^@\s]+@[^@\s]+$/.test(profile.nameID)) email = profile.nameID;
  let name = attr(profile, cfg.name_attribute);
  for (const k of NAME_KEYS) name ??= attr(profile, k);
  const given = attr(profile, 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname') ?? attr(profile, 'givenName');
  const sur = attr(profile, 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname') ?? attr(profile, 'sn');
  name ??= [given, sur].filter(Boolean).join(' ') || null;
  const persistent = profile.nameID && profile.nameIDFormat !== TRANSIENT ? profile.nameID : null;
  return {
    email: email?.toLowerCase() ?? null,
    name: (name ?? email ?? '').slice(0, 200),
    externalId: persistent ? `saml:${persistent}`.slice(0, 512) : null
  };
}

// ---------- routes ----------

async function tenantBySlug(slug: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/i.test(slug)) throw unauthorized('Unknown or suspended tenant');
  const t = await withTx((db) => one(db, `SELECT tenant_id, slug, status FROM tenant WHERE slug = $1`, [slug]));
  if (!t || t.status !== 'active') throw unauthorized('Unknown or suspended tenant');
  return t as { tenant_id: string; slug: string };
}

function failRedirect(reply: FastifyReply, req: FastifyRequest, slug: string, reason: string) {
  const msg = `SAML sign-in failed: ${reason} (trace ${req.traceId})`;
  return reply.code(303).header('cache-control', 'no-store')
    .redirect(`${consoleBase()}/signin?tenant=${encodeURIComponent(slug)}#saml_error=${encodeURIComponent(msg)}`, 303);
}

function classify(e: unknown): string {
  const m = (e as Error)?.message ?? '';
  if (/signature/i.test(m)) return 'the response signature could not be verified';
  if (/InResponseTo/i.test(m)) return 'the response does not match a sign-in started here (start again from the sign-in page)';
  if (/already been received/i.test(m)) return 'this response was already used';
  if (/expired|NotOnOrAfter|NotBefore|too old/i.test(m)) return 'the response has expired (check the server clocks)';
  if (/audience/i.test(m)) return 'the response was issued for a different service provider';
  if (/Status|Responder|Requester/i.test(m)) return 'the identity provider refused the sign-in';
  return 'the response was not accepted';
}

export function samlRoutes(r: Router) {
  // Service-provider metadata for the IdP administrator.
  r.route('GET', '/v1/auth/saml/:tenant/metadata', null, async (ctx) => {
    const t = await tenantBySlug(ctx.params.tenant);
    const cfg = await withTenant(t.tenant_id, (db) => loadTenantSaml(db, t.tenant_id));
    const saml = buildSaml(t.slug, { ...cfg, idp_certs: cfg.idp_certs.length ? cfg.idp_certs : ['unused'] }, { tenantId: t.tenant_id });
    const xml = saml.generateServiceProviderMetadata(null, null);
    return ctx.reply.type('application/samlmetadata+xml; charset=utf-8').header('cache-control', 'no-cache').send(xml);
  }, { public: true });

  // Starts SP-initiated sign-in.
  r.route('GET', '/v1/auth/saml/:tenant/login', null, async (ctx) => {
    const q = parse(z.object({ next: z.string().max(512).optional() }), ctx.req.query, 'query');
    const t = await tenantBySlug(ctx.params.tenant);
    const cfg = await withTenant(t.tenant_id, async (db) => {
      // Opportunistic cleanup keeps the state tables small without a scheduled job.
      await db.query(`DELETE FROM saml_request WHERE tenant_id = $1 AND expires_at < now()`, [t.tenant_id]);
      await db.query(`DELETE FROM saml_assertion_seen WHERE tenant_id = $1 AND expires_at < now()`, [t.tenant_id]);
      await db.query(`DELETE FROM saml_login_code WHERE tenant_id = $1 AND expires_at < now() - interval '1 hour'`, [t.tenant_id]);
      return loadTenantSaml(db, t.tenant_id);
    });
    if (!samlReady(cfg)) throw unauthorized('SAML single sign-on is not enabled for this tenant');
    const binding = randomToken(32);
    const url = await buildSaml(t.slug, cfg, { tenantId: t.tenant_id, bindingHash: sha256(binding), nextPath: safeNextPath(q.next) })
      .getAuthorizeUrlAsync('', {});
    ctx.reply.setCookie(BINDING_COOKIE, binding, {
      httpOnly: true, sameSite: 'lax', path: '/v1/auth/saml', maxAge: REQUEST_TTL_MS / 1000, secure: cookieSecure()
    });
    return ctx.reply.header('cache-control', 'no-store').redirect(url, 302);
  }, { public: true, authRateLimit: true });

  // Assertion consumer service: the only route that accepts form posts.
  r.app.register(async (inst: FastifyInstance) => {
    inst.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 1024 * 1024 },
      (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))));
    inst.route({
      method: 'POST', url: '/v1/auth/saml/:tenant/acs',
      config: { public: true, rateLimit: { max: config().AUTH_RATE_LIMIT_PER_MINUTE, timeWindow: '1 minute', keyGenerator: (req: FastifyRequest) => `auth:${req.ip}` } },
      handler: async (req, reply) => {
        const slug = String((req.params as Record<string, string>).tenant ?? '');
        let t: { tenant_id: string; slug: string };
        try { t = await tenantBySlug(slug); } catch { return failRedirect(reply, req, slug, 'unknown organisation'); }
        const body = (req.body ?? {}) as Record<string, string>;
        if (typeof body.SAMLResponse !== 'string' || !body.SAMLResponse) return failRedirect(reply, req, slug, 'no SAMLResponse was posted');
        const cfg = await withTenant(t.tenant_id, (db) => loadTenantSaml(db, t.tenant_id));
        if (!samlReady(cfg)) return failRedirect(reply, req, slug, 'SAML is not enabled for this organisation');
        const rc: RequestContext = { tenantId: t.tenant_id };
        let profile: Profile | null;
        try {
          ({ profile } = await buildSaml(t.slug, cfg, rc).validatePostResponseAsync({ SAMLResponse: body.SAMLResponse }));
        } catch (e) {
          req.log.warn({ err: e, tenant: t.slug }, 'SAML response rejected');
          await withTenant(t.tenant_id, (db) => audit(db, t.tenant_id, { type: 'user', id: 'unknown' },
            { action: 'auth.saml_rejected', payload: { reason: classify(e) }, ip: req.ip, traceId: req.traceId })).catch(() => undefined);
          return failRedirect(reply, req, slug, classify(e));
        }
        if (!profile || !rc.consumed) return failRedirect(reply, req, slug, 'the response was not accepted');
        const mapped = mapProfile(profile, cfg);
        if (!mapped.email) return failRedirect(reply, req, slug, 'the assertion has no email attribute');
        const domain = mapped.email.split('@')[1] ?? '';
        if (cfg.allowed_domains.length && !cfg.allowed_domains.includes(domain)) {
          return failRedirect(reply, req, slug, `email domain '${domain}' is not allowed`);
        }
        const consumed = rc.consumed;
        const outcome = await withTenant(t.tenant_id, async (db) => {
          let u = mapped.externalId
            ? await one(db, `SELECT * FROM app_user WHERE tenant_id = $1 AND external_id = $2`, [t.tenant_id, mapped.externalId])
            : undefined;
          // Email matching never reaches local or break-glass accounts, so SSO cannot take them over.
          u ??= await one(db, `SELECT * FROM app_user WHERE tenant_id = $1 AND lower(email) = lower($2) AND auth_provider <> 'local' AND is_break_glass = false`,
            [t.tenant_id, mapped.email]);
          if (!u) {
            const clash = await one(db, `SELECT 1 FROM app_user WHERE tenant_id = $1 AND lower(email) = lower($2)`, [t.tenant_id, mapped.email]);
            if (clash) return { ok: false as const, reason: 'this email belongs to a local account' };
            u = await one(db, `INSERT INTO app_user (tenant_id, email, display_name, auth_provider, external_id) VALUES ($1,$2,$3,'saml',$4) RETURNING *`,
              [t.tenant_id, mapped.email, mapped.name || mapped.email, mapped.externalId]);
            await db.query(`INSERT INTO user_role (tenant_id, user_id, role) VALUES ($1,$2,$3)`, [t.tenant_id, u.user_id, cfg.default_role || 'viewer']);
            const person = await one(db, `SELECT person_id FROM person WHERE tenant_id = $1 AND lower(email) = lower($2)`, [t.tenant_id, mapped.email]);
            if (person) await db.query(`UPDATE app_user SET person_id = $2 WHERE user_id = $1`, [u.user_id, person.person_id]);
          } else if (!u.external_id && mapped.externalId) {
            await db.query(`UPDATE app_user SET external_id = $2 WHERE user_id = $1`, [u.user_id, mapped.externalId]);
          }
          if (u.status !== 'active') return { ok: false as const, reason: 'your account is disabled' };
          const code = randomToken(32);
          await db.query(`INSERT INTO saml_login_code (tenant_id, code_hash, user_id, binding_hash, next_path, expires_at)
            VALUES ($1,$2,$3,$4,$5, now() + make_interval(secs => $6))`,
            [t.tenant_id, sha256(code), u.user_id, consumed.binding_hash, consumed.next_path, CODE_TTL_SECONDS]);
          return { ok: true as const, code };
        });
        if (!outcome.ok) return failRedirect(reply, req, slug, outcome.reason);
        return reply.code(303).header('cache-control', 'no-store')
          .redirect(`${consoleBase()}/signin?tenant=${encodeURIComponent(t.slug)}#saml_code=${encodeURIComponent(`${t.tenant_id}.${outcome.code}`)}`, 303);
      }
    });
  });

  // Swaps the one-time code for a session; requires the browser that started the sign-in.
  r.route('POST', '/v1/auth/saml/exchange', null, async (ctx) => {
    const b = parse(z.object({ code: z.string().min(40).max(200) }), ctx.req.body, 'body');
    const dot = b.code.indexOf('.');
    const tenantId = b.code.slice(0, dot);
    const code = b.code.slice(dot + 1);
    if (dot < 0 || !isUuid(tenantId) || !code) throw unauthorized('Invalid sign-in code');
    const binding = ctx.req.cookies[BINDING_COOKIE];
    if (!binding) throw unauthorized('Sign-in was started in another browser or has expired; start again');
    const active = await withTx((db) => one(db, `SELECT 1 FROM tenant WHERE tenant_id = $1 AND status = 'active'`, [tenantId]));
    if (!active) throw unauthorized('Unknown or suspended tenant');
    const outcome = await withTenant(tenantId, async (db) => {
      const row = await one(db, `UPDATE saml_login_code SET used_at = now()
        WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING *`, [sha256(code)]);
      if (!row) return { ok: false as const, err: unauthorized('Sign-in code is invalid, used or expired; start again') };
      if (row.binding_hash !== sha256(binding)) return { ok: false as const, err: unauthorized('Sign-in was started in another browser; start again') };
      const u = await one(db, `SELECT * FROM app_user WHERE user_id = $1 AND status = 'active'`, [row.user_id]);
      if (!u) return { ok: false as const, err: forbidden('Your account is disabled') };
      await db.query(`UPDATE app_user SET last_login_at = now() WHERE user_id = $1`, [u.user_id]);
      await audit(db, tenantId, { type: 'user', id: u.user_id, name: u.display_name }, { action: 'auth.sso_login', payload: { provider: 'saml' }, ip: ctx.req.ip, traceId: ctx.req.traceId });
      const session = await issueSession(db, tenantId, u, ctx.reply);
      return { ok: true as const, session: { ...session, next: row.next_path } };
    });
    // Consumed or not, the binding is single use.
    ctx.reply.clearCookie(BINDING_COOKIE, { path: '/v1/auth/saml', httpOnly: true, sameSite: 'lax', secure: cookieSecure() });
    if (!outcome.ok) throw outcome.err;
    return outcome.session;
  }, { public: true, authRateLimit: true });

  // ---- Admin ----
  const updateSchema = z.object({
    enabled: z.boolean(),
    label: z.string().trim().min(1).max(80).default('SAML single sign-on'),
    idp_entity_id: z.string().trim().max(500).nullable().optional(),
    idp_sso_url: z.string().trim().max(1000).nullable().optional(),
    idp_certs: z.array(z.string().max(20_000)).max(4).optional(),
    email_attribute: z.string().trim().max(300).nullable().optional(),
    name_attribute: z.string().trim().max(300).nullable().optional(),
    want_response_signed: z.boolean().default(false),
    default_role: z.enum(ROLES).default('viewer'),
    allowed_domains: z.array(z.string().trim().max(255)).max(100).default([])
  });

  const present = (row: TenantSamlRow, slug: string) => ({
    enabled: row.enabled,
    label: row.label,
    idp_entity_id: row.idp_entity_id,
    idp_sso_url: row.idp_sso_url,
    idp_certs: row.idp_certs.map((pem) => { try { const c = normalizeCert(pem); return { subject: c.subject, not_after: c.notAfter, fingerprint_sha256: c.fingerprint256 }; } catch { return { subject: 'unreadable', not_after: null, fingerprint_sha256: null }; } }),
    email_attribute: row.email_attribute,
    name_attribute: row.name_attribute,
    want_response_signed: row.want_response_signed,
    default_role: row.default_role,
    allowed_domains: row.allowed_domains,
    sp_entity_id: spEntityId(slug),
    acs_url: acsUrl(slug),
    metadata_url: spEntityId(slug),
    updated_by: row.updated_by,
    updated_at: row.updated_at
  });

  const tenantSlug = async (db: Db, tenantId: string) => (await one(db, `SELECT slug FROM tenant WHERE tenant_id = $1`, [tenantId])).slug as string;

  r.route('GET', '/v1/admin/saml', 'admin:tenant', async (ctx) =>
    ctx.tx(async (db) => present(await loadTenantSaml(db, ctx.tenantId), await tenantSlug(db, ctx.tenantId))));

  r.route('POST', '/v1/admin/saml/parse-metadata', 'admin:tenant', async (ctx) => {
    const b = ctx.body(z.object({ xml: z.string().min(20).max(1_000_000) }));
    const m = parseIdpMetadata(b.xml);
    return { idp_entity_id: m.entity_id, idp_sso_url: m.sso_url, idp_certs: m.certs };
  }, { bodyLimit: 2 * 1024 * 1024 });

  r.route('PUT', '/v1/admin/saml', 'admin:tenant', async (ctx) => {
    const b = ctx.body(updateSchema);
    const ssoUrl = b.idp_sso_url?.trim() || null;
    if (ssoUrl) assertSafeOutboundUrlSync(ssoUrl, { requireHttps: process.env.ALLOW_PRIVATE_OUTBOUND_URLS !== 'true', allowInternalDomains: true });
    const allowedDomains = normalizeAllowedDomains(b.allowed_domains);
    return ctx.tx(async (db) => {
      const prev = await loadTenantSaml(db, ctx.tenantId);
      const certs = b.idp_certs ? b.idp_certs.filter((c) => c.trim()).map((c) => normalizeCert(c).pem) : prev.idp_certs;
      if (b.enabled && (!ssoUrl || certs.length === 0)) throw badRequest('IdP SSO URL and at least one IdP signing certificate are required to enable SAML');
      const saved = await one(db, `
        INSERT INTO tenant_saml_config (tenant_id, enabled, label, idp_entity_id, idp_sso_url, idp_certs, email_attribute, name_attribute,
          want_response_signed, default_role, allowed_domains, updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT (tenant_id) DO UPDATE SET enabled = EXCLUDED.enabled, label = EXCLUDED.label, idp_entity_id = EXCLUDED.idp_entity_id,
          idp_sso_url = EXCLUDED.idp_sso_url, idp_certs = EXCLUDED.idp_certs, email_attribute = EXCLUDED.email_attribute,
          name_attribute = EXCLUDED.name_attribute, want_response_signed = EXCLUDED.want_response_signed,
          default_role = EXCLUDED.default_role, allowed_domains = EXCLUDED.allowed_domains, updated_by = EXCLUDED.updated_by
        RETURNING *`,
      [ctx.tenantId, b.enabled, b.label, b.idp_entity_id?.trim() || null, ssoUrl, certs, b.email_attribute?.trim() || null,
        b.name_attribute?.trim() || null, b.want_response_signed, b.default_role, allowedDomains, ctx.p.name || ctx.p.id]);
      // Turning SAML off must not strand a tenant that has local sign-in off and no OIDC.
      if (!b.enabled) {
        const sso = await one(db, `SELECT enabled, issuer, client_id, local_auth_enabled FROM tenant_sso_config WHERE tenant_id = $1`, [ctx.tenantId]);
        if (sso && !sso.local_auth_enabled && !(sso.enabled && sso.issuer && sso.client_id)) {
          throw badRequest('Re-enable local sign-in or configure OIDC before disabling SAML, so admins are not locked out');
        }
      }
      await ctx.audit(db, {
        action: 'saml.updated', subjectType: 'tenant', subjectId: ctx.tenantId,
        payload: { enabled: b.enabled, idp_entity_id: saved.idp_entity_id, idp_sso_url: ssoUrl, certs: certs.length, default_role: b.default_role, allowed_domains: allowedDomains }
      });
      return present(saved as TenantSamlRow, await tenantSlug(db, ctx.tenantId));
    });
  });
}
