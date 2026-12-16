import { sha256 } from '../../lib/crypto.js';
import { assertSafeOutboundUrl, safeFetch } from '../../lib/outbound.js';
import type { HttpClient } from './types.js';

export class ConnectorHttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** HTTP client for connectors: SSRF-safe outbound requests, timeouts, retry with backoff on 429/5xx honouring Retry-After. */
export function httpClient(defaultHeaders: () => Promise<Record<string, string>> = async () => ({})): HttpClient {
  async function go(url: string, init: RequestInit & { retries?: number } = {}): Promise<Response> {
    const parsed = await assertSafeOutboundUrl(url, { resolveDns: true });
    const retries = init.retries ?? 3;
    for (let attempt = 0; ; attempt++) {
      const res = await safeFetch(parsed, {
        ...init,
        redirect: 'manual',
        headers: { accept: 'application/json', ...(await defaultHeaders()), ...(init.headers as Record<string, string> ?? {}) },
        signal: AbortSignal.timeout(60_000)
      });
      if (res.ok) return res;
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        throw new ConnectorHttpError(res.status, `${init.method ?? 'GET'} ${parsed.pathname} returned an unsupported redirect (${res.status})`);
      }
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await res.body?.cancel().catch(() => undefined);
        const ra = Number(res.headers.get('retry-after'));
        await new Promise((r) => setTimeout(r, Number.isFinite(ra) && ra > 0 ? Math.min(ra, 60) * 1000 : 500 * 2 ** attempt));
        continue;
      }
      await res.body?.cancel().catch(() => undefined);
      throw new ConnectorHttpError(res.status, `${init.method ?? 'GET'} ${parsed.pathname} failed with HTTP ${res.status}`);
    }
  }
  return {
    async json(url, init) { const r = await go(url, init); const t = await r.text(); return t ? JSON.parse(t) : {}; },
    async text(url, init) { return (await go(url, init)).text(); }
  };
}

/** OAuth 2.0 client credentials token with secret-bound in-memory caching. */
const tokens = new Map<string, { token: string; exp: number }>();
export async function clientCredentialsToken(tokenUrl: string, clientId: string, clientSecret: string, scope?: string, extra: Record<string, string> = {}): Promise<string> {
  const parsed = await assertSafeOutboundUrl(tokenUrl, { resolveDns: true });
  // Bind cache key to a digest of clientSecret so another tenant cannot reuse a cached token without holding the secret.
  const key = `${parsed.origin}${parsed.pathname}|${clientId}|${sha256(clientSecret)}|${scope ?? ''}`;
  const hit = tokens.get(key);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, ...(scope ? { scope } : {}), ...extra });
  const res = await safeFetch(parsed, { method: 'POST', body, redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new ConnectorHttpError(res.status, `Token request failed with ${res.status}`);
  }
  const j = await res.json() as any;
  if (typeof j?.access_token !== 'string' || !j.access_token) throw new ConnectorHttpError(502, 'Token endpoint returned no access_token');
  const expiresIn = Number(j.expires_in);
  const ttlMs = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 3600_000;
  if (tokens.size > 5000) tokens.clear();
  tokens.set(key, { token: j.access_token, exp: Date.now() + ttlMs });
  return j.access_token;
}
