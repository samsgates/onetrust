import { createHash, createHmac, createPrivateKey, createPublicKey } from 'node:crypto';
import { SignJWT, importPKCS8 } from 'jose';
import type { HttpClient } from '../types.js';

/**
 * Shared authentication helpers for the cloud and data platform connectors.
 * Token exchanges go through the connector's HttpClient, so they get the same SSRF checks,
 * timeouts and retries as every other connector call, and tests can stub them.
 */

const sha256hex = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const hmac = (key: string | Buffer, s: string) => createHmac('sha256', key).update(s).digest();
const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// ---------- token cache ----------

const tokens = new Map<string, { token: string; exp: number }>();
async function cached(key: string, mint: () => Promise<{ token: string; ttlSeconds?: number }>): Promise<string> {
  const hit = tokens.get(key);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const { token, ttlSeconds } = await mint();
  if (typeof token !== 'string' || !token) throw new Error('Token endpoint returned no access_token');
  if (tokens.size > 5000) tokens.clear();
  const ttl = Number.isFinite(ttlSeconds) && Number(ttlSeconds) > 0 ? Number(ttlSeconds) * 1000 : 3600_000;
  tokens.set(key, { token, exp: Date.now() + ttl });
  return token;
}
/** Test hook: forget cached tokens. */
export function clearCloudTokenCache() { tokens.clear(); }

/**
 * OAuth 2.0 client credentials through the connector HttpClient. The cache key is bound to a digest of the
 * secret so a token minted for one tenant is never served to another that does not hold the same secret.
 */
export async function oauthClientCredentials(http: HttpClient, tokenUrl: string, clientId: string, clientSecret: string, opts: { scope?: string; basicAuth?: boolean } = {}): Promise<string> {
  if (!clientId || !clientSecret) throw new Error('Credential needs client_id and client_secret');
  const key = `cc|${tokenUrl}|${clientId}|${sha256hex(clientSecret)}|${opts.scope ?? ''}`;
  return cached(key, async () => {
    const body = new URLSearchParams({ grant_type: 'client_credentials', ...(opts.scope ? { scope: opts.scope } : {}) });
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
    if (opts.basicAuth) headers.authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
    else { body.set('client_id', clientId); body.set('client_secret', clientSecret); }
    const j: any = await http.json(tokenUrl, { method: 'POST', headers, body: body.toString(), retries: 1 });
    return { token: j?.access_token, ttlSeconds: Number(j?.expires_in) };
  });
}

// ---------- AWS Signature Version 4 ----------

export interface AwsCredentials { access_key_id: string; secret_access_key: string; session_token?: string }

export function awsCredentials(c: Record<string, string>): AwsCredentials {
  const access_key_id = c.access_key_id ?? c.aws_access_key_id ?? c.AccessKeyId;
  const secret_access_key = c.secret_access_key ?? c.aws_secret_access_key ?? c.SecretAccessKey;
  const session_token = c.session_token ?? c.aws_session_token ?? c.SessionToken;
  if (!access_key_id || !secret_access_key) throw new Error('AWS credential needs access_key_id and secret_access_key');
  return { access_key_id, secret_access_key, ...(session_token ? { session_token } : {}) };
}

/** Sign a request with AWS SigV4 and return the headers to send. Pure: the clock can be injected for tests. */
export function signAwsRequest(req: { method: string; url: string; body?: string; headers?: Record<string, string> }, creds: AwsCredentials, region: string, service: string, now = new Date()): Record<string, string> {
  const u = new URL(req.url);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const payloadHash = sha256hex(req.body ?? '');
  const headers: Record<string, string> = { ...(req.headers ?? {}), host: u.host, 'x-amz-date': amzDate };
  if (creds.session_token) headers['x-amz-security-token'] = creds.session_token;
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')]));
  const signedHeaders = Object.keys(lower).sort().join(';');
  const canonicalHeaders = Object.keys(lower).sort().map((k) => `${k}:${lower[k]}\n`).join('');
  const canonicalPath = u.pathname.split('/').map((seg) => rfc3986(rfc3986(decodeURIComponent(seg)))).join('/') || '/';
  const canonicalQuery = [...u.searchParams.entries()].map(([k, v]) => [rfc3986(k), rfc3986(v)]).sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
  const canonicalRequest = [req.method.toUpperCase(), canonicalPath, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${creds.secret_access_key}`, day), region), service), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${creds.access_key_id}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}

export function awsRegion(v: unknown): string {
  const r = String(v ?? '').trim();
  if (!/^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d$/.test(r)) throw new Error(`Invalid AWS region '${r}'`);
  return r;
}

// ---------- Google Cloud service account ----------

/** Access token from a service account key (JSON) or a ready-made access token in the credential. */
export async function googleAccessToken(http: HttpClient, c: Record<string, string>, scope = 'https://www.googleapis.com/auth/cloud-platform'): Promise<string> {
  if (c.access_token) return c.access_token;
  if (!c.client_email || !c.private_key) {
    if (c.token) return c.token;
    throw new Error('Google credential needs a service account key (client_email and private_key) or an access_token');
  }
  const tokenUri = c.token_uri || 'https://oauth2.googleapis.com/token';
  const key = `gsa|${tokenUri}|${c.client_email}|${sha256hex(c.private_key)}|${scope}`;
  return cached(key, async () => {
    const pk = await importPKCS8(c.private_key, 'RS256');
    const assertion = await new SignJWT({ scope }).setProtectedHeader({ alg: 'RS256', typ: 'JWT', ...(c.private_key_id ? { kid: c.private_key_id } : {}) })
      .setIssuer(c.client_email).setAudience(tokenUri).setIssuedAt().setExpirationTime('1h').sign(pk);
    const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString();
    const j: any = await http.json(tokenUri, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, retries: 1 });
    return { token: j?.access_token, ttlSeconds: Number(j?.expires_in) };
  });
}

// ---------- Snowflake key pair JWT ----------

/** Snowflake key pair authentication JWT (issuer ACCOUNT.USER.SHA256:<public key fingerprint>). */
export async function snowflakeKeyPairJwt(account: string, user: string, privateKeyPem: string, now = new Date()): Promise<string> {
  const acct = account.toUpperCase().split('.')[0].replace(/\./g, '-');
  const usr = user.toUpperCase();
  const priv = createPrivateKey(privateKeyPem);
  const der = createPublicKey(priv).export({ type: 'spki', format: 'der' });
  const fp = createHash('sha256').update(der).digest('base64');
  const iat = Math.floor(now.getTime() / 1000);
  return new SignJWT({}).setProtectedHeader({ alg: 'RS256', typ: 'JWT' }).setIssuer(`${acct}.${usr}.SHA256:${fp}`).setSubject(`${acct}.${usr}`)
    .setIssuedAt(iat).setExpirationTime(iat + 3600).sign(priv);
}

// ---------- shared ----------

/** Validate a configured base URL and drop trailing slashes. Only https is accepted. */
export function httpsBase(v: unknown, label: string): string {
  const s = String(v ?? '').trim().replace(/\/+$/, '');
  let u: URL;
  try { u = new URL(s); } catch { throw new Error(`Invalid ${label}`); }
  if (u.protocol !== 'https:' || u.username || u.password) throw new Error(`${label} must be an https URL without credentials`);
  return s;
}

/** Guard a pagination link returned by a platform so it cannot redirect us to another origin. */
export function sameOrigin(next: unknown, origin: string): string | undefined {
  if (typeof next !== 'string' || !next) return undefined;
  const u = new URL(next, origin);
  if (u.origin !== origin) throw new Error('Pagination link pointed to an unexpected origin');
  return u.toString();
}

export const MAX_PAGES = 500;
