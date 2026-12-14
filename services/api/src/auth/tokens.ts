import { SignJWT, jwtVerify, createRemoteJWKSet, type JWTPayload } from 'jose';
import { config } from '../config.js';
import { unauthorized } from '../lib/errors.js';
import { assertSafeOutboundUrl } from '../lib/outbound.js';
import type { RoleGrant } from './rbac.js';

const ISSUER = 'platform-api';

export interface AccessClaims extends JWTPayload {
  tid: string;              // tenant id
  kind: 'user' | 'client';
  name: string;
  email?: string;
  roles: RoleGrant[];
  pid?: string | null;      // person id
  scopes?: string[];        // client token scopes
}

const secret = () => new TextEncoder().encode(config().AUTH_TOKEN_SECRET);

export async function issueAccessToken(sub: string, claims: Omit<AccessClaims, 'sub'>, ttl = config().AUTH_ACCESS_TTL_SECONDS): Promise<string> {
  return new SignJWT({ ...claims })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(sub)
    .setIssuer(ISSUER)
    .setAudience('platform')
    .setIssuedAt()
    .setExpirationTime(`${ttl}s`)
    .sign(secret());
}

export async function verifyAccessToken(token: string): Promise<AccessClaims & { sub: string }> {
  try {
    const { payload } = await jwtVerify(token, secret(), { issuer: ISSUER, audience: 'platform', algorithms: ['HS256'] });
    return payload as AccessClaims & { sub: string };
  } catch {
    throw unauthorized('Invalid or expired access token');
  }
}

export interface OidcDiscoveryDoc {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
}

export interface VerifyIdpOptions {
  issuer: string;
  audience: string;
  jwksUri?: string | null;
  expectedNonce?: string | null;
}

const DISCOVERY_TTL_MS = 10 * 60_000;
const discoveryCache = new Map<string, { doc: OidcDiscoveryDoc; at: number }>();
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
const IDP_ALGS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'];

export function clearOidcCache(issuer?: string): void {
  if (!issuer) {
    discoveryCache.clear();
    jwksCache.clear();
    return;
  }
  const norm = issuer.replace(/\/+$/, '');
  discoveryCache.delete(norm);
  for (const k of jwksCache.keys()) {
    if (k.startsWith(`${norm}|`)) jwksCache.delete(k);
  }
}

function oidcUrlOpts(resolveDns: boolean) {
  const allowPrivate = process.env.ALLOW_PRIVATE_OUTBOUND_URLS === 'true';
  return { requireHttps: !allowPrivate, allowPrivate, resolveDns };
}

/** Load and cache an IdP's OpenID Connect discovery metadata with SSRF protection. */
export async function discoverOidc(issuer: string, skipCache = false): Promise<OidcDiscoveryDoc> {
  const norm = issuer.trim().replace(/\/+$/, '');
  const now = Date.now();
  if (!skipCache) {
    const hit = discoveryCache.get(norm);
    if (hit && now - hit.at < DISCOVERY_TTL_MS) return hit.doc;
  }
  const wellKnown = `${norm}/.well-known/openid-configuration`;
  await assertSafeOutboundUrl(wellKnown, oidcUrlOpts(true));
  const res = await fetch(wellKnown, {
    redirect: 'error',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000)
  }).catch((e) => {
    throw unauthorized(`Could not reach OpenID discovery endpoint: ${(e as Error).message}`);
  });
  if (!res.ok) throw unauthorized(`Could not load OpenID configuration (HTTP ${res.status})`);
  const doc = (await res.json()) as Partial<OidcDiscoveryDoc>;
  if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) {
    throw unauthorized('OpenID configuration is missing authorization_endpoint, token_endpoint, or jwks_uri');
  }
  await assertSafeOutboundUrl(doc.authorization_endpoint, oidcUrlOpts(false));
  await assertSafeOutboundUrl(doc.token_endpoint, oidcUrlOpts(false));
  await assertSafeOutboundUrl(doc.jwks_uri, oidcUrlOpts(false));
  const out: OidcDiscoveryDoc = {
    issuer: doc.issuer || norm,
    authorization_endpoint: doc.authorization_endpoint,
    token_endpoint: doc.token_endpoint,
    jwks_uri: doc.jwks_uri,
    userinfo_endpoint: doc.userinfo_endpoint
  };
  if (discoveryCache.size >= 256) discoveryCache.clear();
  discoveryCache.set(norm, { doc: out, at: now });
  return out;
}

/**
 * Exchange an OIDC authorization code (with PKCE and optional encrypted client_secret) server-side.
 * Doing the exchange on the API eliminates browser CORS/CSP issues and keeps client secrets private.
 */
export async function exchangeOidcCode(opts: {
  issuer: string;
  clientId: string;
  clientSecret?: string | null;
  code: string;
  codeVerifier: string;
  redirectUri: string;
}): Promise<{ id_token: string; access_token?: string }> {
  const doc = await discoverOidc(opts.issuer);
  await assertSafeOutboundUrl(doc.token_endpoint, oidcUrlOpts(true));
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: opts.code,
    redirect_uri: opts.redirectUri,
    client_id: opts.clientId,
    code_verifier: opts.codeVerifier
  });
  if (opts.clientSecret) body.set('client_secret', opts.clientSecret);
  const res = await fetch(doc.token_endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(15_000)
  }).catch((e) => {
    throw unauthorized(`Identity provider token exchange failed: ${(e as Error).message}`);
  });
  const tok = (await res.json().catch(() => ({}))) as { id_token?: string; access_token?: string; error_description?: string; error?: string };
  if (!res.ok || !tok.id_token) {
    throw unauthorized(tok.error_description || tok.error || `Identity provider refused the sign-in (HTTP ${res.status})`);
  }
  return { id_token: tok.id_token, access_token: tok.access_token };
}

/** Verify an ID or access token from the tenant's configured IdP (Entra ID, Okta, Google, Auth0, Keycloak). */
export async function verifyIdpToken(token: string, opts: VerifyIdpOptions): Promise<JWTPayload> {
  const issuer = opts.issuer.trim();
  if (!issuer) throw unauthorized('Single sign-on is not configured');
  const audience = opts.audience.trim();
  if (!audience) throw unauthorized('OIDC audience or client id is not configured');
  const norm = issuer.replace(/\/+$/, '');
  const jwksUri = opts.jwksUri?.trim() || (await discoverOidc(norm)).jwks_uri;
  await assertSafeOutboundUrl(jwksUri, oidcUrlOpts(false));
  const cacheKey = `${norm}|${jwksUri}`;
  let jwks = jwksCache.get(cacheKey);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(jwksUri));
    if (jwksCache.size >= 256) jwksCache.clear();
    jwksCache.set(cacheKey, jwks);
  }
  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer,
      audience,
      algorithms: IDP_ALGS
    });
    if (opts.expectedNonce && payload.nonce !== opts.expectedNonce) {
      throw new Error('nonce mismatch');
    }
    return payload;
  } catch (e) {
    throw unauthorized(`Identity provider token rejected: ${(e as Error).message}`);
  }
}
