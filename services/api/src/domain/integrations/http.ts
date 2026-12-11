import type { HttpClient } from './types.js';

export class ConnectorHttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** HTTP client for connectors: timeouts, retry with backoff on 429/5xx honouring Retry-After. */
export function httpClient(defaultHeaders: () => Promise<Record<string, string>> = async () => ({})): HttpClient {
  async function go(url: string, init: RequestInit & { retries?: number } = {}): Promise<Response> {
    const retries = init.retries ?? 3;
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, { ...init, headers: { accept: 'application/json', ...(await defaultHeaders()), ...(init.headers as Record<string, string> ?? {}) }, signal: AbortSignal.timeout(60_000) });
      if (res.ok) return res;
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const ra = Number(res.headers.get('retry-after'));
        await new Promise((r) => setTimeout(r, Number.isFinite(ra) && ra > 0 ? Math.min(ra, 60) * 1000 : 500 * 2 ** attempt));
        continue;
      }
      const body = await res.text().catch(() => '');
      throw new ConnectorHttpError(res.status, `${init.method ?? 'GET'} ${new URL(url).pathname} failed with ${res.status}: ${body.slice(0, 300)}`);
    }
  }
  return {
    async json(url, init) { const r = await go(url, init); const t = await r.text(); return t ? JSON.parse(t) : {}; },
    async text(url, init) { return (await go(url, init)).text(); }
  };
}

/** OAuth 2.0 client credentials token with in-memory caching. */
const tokens = new Map<string, { token: string; exp: number }>();
export async function clientCredentialsToken(tokenUrl: string, clientId: string, clientSecret: string, scope?: string, extra: Record<string, string> = {}): Promise<string> {
  const key = `${tokenUrl}|${clientId}|${scope}`;
  const hit = tokens.get(key);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, ...(scope ? { scope } : {}), ...extra });
  const res = await fetch(tokenUrl, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new ConnectorHttpError(res.status, `Token request failed with ${res.status}`);
  const j = await res.json() as any;
  tokens.set(key, { token: j.access_token, exp: Date.now() + (Number(j.expires_in ?? 3600) * 1000) });
  return j.access_token;
}
