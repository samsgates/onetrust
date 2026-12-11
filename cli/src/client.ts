import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface Config { url: string; apiKey: string }

export function configPath(slug: string): string {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, slug, 'cli.json');
}

/** Env wins over the saved file so CI never depends on a developer's login. */
export function loadConfig(slug: string): Config {
  const url = process.env.CT_API_URL, apiKey = process.env.CT_API_KEY;
  if (url && apiKey) return { url: url.replace(/\/$/, ''), apiKey };
  const p = configPath(slug);
  if (!existsSync(p)) throw new Error(`Not logged in. Run "login --url <api url> --api-key <sk.…>" or set CT_API_URL and CT_API_KEY.`);
  const c = JSON.parse(readFileSync(p, 'utf8')) as Config;
  return { url: (url ?? c.url).replace(/\/$/, ''), apiKey: apiKey ?? c.apiKey };
}

export function saveConfig(slug: string, c: Config): string {
  const p = configPath(slug);
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  writeFileSync(p, JSON.stringify(c, null, 2), { mode: 0o600 });
  chmodSync(p, 0o600);
  return p;
}

export class Api {
  constructor(private readonly c: Config, private readonly f: typeof fetch = fetch) {}
  async req<T = any>(method: string, path: string, body?: unknown, contentType?: string): Promise<T> {
    const isText = typeof body === 'string';
    const headers: Record<string, string> = { authorization: `Bearer ${this.c.apiKey}` };
    if (body !== undefined) headers['content-type'] = contentType ?? (isText ? 'text/plain' : 'application/json');
    if (method !== 'GET') headers['idempotency-key'] = crypto.randomUUID();
    const r = await this.f(`${this.c.url}${path}`, { method, headers, body: body === undefined ? undefined : isText ? body : JSON.stringify(body) });
    const ct = r.headers.get('content-type') ?? '';
    const payload = r.status === 204 ? undefined : ct.includes('json') ? await r.json() : await r.text();
    if (!r.ok) {
      const p = payload as any;
      throw new Error(`${r.status} ${p?.title ?? ''}${p?.detail ? `: ${p.detail}` : typeof p === 'string' ? `: ${p.slice(0, 500)}` : ''}${p?.errors ? `\n${JSON.stringify(p.errors, null, 2)}` : ''}`);
    }
    return payload as T;
  }
  get<T = any>(p: string) { return this.req<T>('GET', p); }
  post<T = any>(p: string, b?: unknown, ct?: string) { return this.req<T>('POST', p, b ?? {}, ct); }
  put<T = any>(p: string, b: unknown) { return this.req<T>('PUT', p, b); }
  patch<T = any>(p: string, b: unknown) { return this.req<T>('PATCH', p, b); }
}
