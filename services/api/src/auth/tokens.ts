import { SignJWT, jwtVerify, createRemoteJWKSet, type JWTPayload } from 'jose';
import { config } from '../config.js';
import { unauthorized } from '../lib/errors.js';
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

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
const IDP_ALGS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'];

/** Verify an ID or access token from the customer's IdP (Entra ID, Okta, Ping). */
export async function verifyIdpToken(token: string, expectedIssuer?: string): Promise<JWTPayload> {
  const cfg = config();
  const issuer = expectedIssuer || cfg.OIDC_ISSUER;
  if (!issuer) throw unauthorized('Single sign-on is not configured');
  const audience = cfg.OIDC_AUDIENCE ?? cfg.OIDC_CLIENT_ID;
  if (!audience) throw unauthorized('OIDC audience or client id is not configured');
  let jwks = jwksCache.get(issuer);
  if (!jwks) {
    const uri = (!expectedIssuer && cfg.OIDC_JWKS_URI) ? cfg.OIDC_JWKS_URI : (await discoverJwksUri(issuer));
    jwks = createRemoteJWKSet(new URL(uri));
    jwksCache.set(issuer, jwks);
  }
  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer,
      audience,
      algorithms: IDP_ALGS
    });
    return payload;
  } catch (e) {
    throw unauthorized(`Identity provider token rejected: ${(e as Error).message}`);
  }
}

async function discoverJwksUri(issuer: string): Promise<string> {
  const res = await fetch(`${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`, {
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) throw unauthorized('Could not load OpenID configuration');
  const doc = (await res.json()) as { jwks_uri?: string };
  if (!doc.jwks_uri) throw unauthorized('OpenID configuration has no jwks_uri');
  return doc.jwks_uri;
}
