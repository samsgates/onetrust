import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface Config { url: string; apiKey: string }

const JSON_CT = /^application\/(?:[a-z0-9.+-]+\+)?json\b/i;

export function atomicWriteSecret(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const wfd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(wfd, text, undefined, 'utf8');
  } finally {
    closeSync(wfd);
  }
  try {
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore cleanup errors */ }
    throw err;
  }
}

export function configPath(slug: string): string {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, slug, 'cli.json');
}

const stripSlashes = (u: string) => u.replace(/\/+$/, '');

/** Env wins over the saved file so CI never depends on a developer's login. */
export function loadConfig(slug: string): Config {
  const envUrl = process.env.CT_API_URL?.trim() || undefined;
  const envKey = process.env.CT_API_KEY?.trim() || undefined;
  if (envUrl && envKey) return { url: stripSlashes(envUrl), apiKey: envKey };
  const p = configPath(slug);
  if (!existsSync(p)) throw new Error(`Not logged in. Run "login --url <api url> --api-key <sk.…>" or set CT_API_URL and CT_API_KEY.`);
  const c = JSON.parse(readFileSync(p, 'utf8')) as Config;
  const url = envUrl ?? c.url;
  const apiKey = envKey ?? c.apiKey;
  if (!url || !apiKey) throw new Error('Saved CLI config is incomplete. Re-run login.');
  return { url: stripSlashes(url), apiKey };
}

export function saveConfig(slug: string, c: Config): string {
  const p = configPath(slug);
  atomicWriteSecret(p, JSON.stringify({ url: stripSlashes(c.url), apiKey: c.apiKey }, null, 2) + '\n');
  return p;
}

export class Api {
  private readonly baseUrl: string;
  constructor(private readonly c: Config, private readonly f: typeof fetch = fetch, private readonly timeoutMs = 60_000) {
    this.baseUrl = stripSlashes(c.url);
  }
  async req<T = any>(method: string, path: string, body?: unknown, contentType?: string): Promise<T> {
    const isText = typeof body === 'string';
    const headers: Record<string, string> = { authorization: `Bearer ${this.c.apiKey}` };
    if (body !== undefined) headers['content-type'] = contentType ?? (isText ? 'text/plain' : 'application/json');
    if (method !== 'GET') headers['idempotency-key'] = crypto.randomUUID();
    const r = await this.f(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : isText ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const ct = r.headers.get('content-type') ?? '';
    const isJson = JSON_CT.test(ct) && !/ndjson|jsonl|json-seq/i.test(ct);
    const payload = r.status === 204 ? undefined : isJson ? await r.json() : await r.text();
    if (!r.ok) {
      const p = payload as any;
      const missing = Array.isArray(p?.missing) && p.missing.length ? `\nMissing: ${p.missing.join(', ')}` : '';
      const errors = p?.errors ? `\n${JSON.stringify(p.errors, null, 2)}` : '';
      throw new Error(`${r.status} ${p?.title ?? ''}${p?.detail ? `: ${p.detail}` : typeof p === 'string' ? `: ${p.slice(0, 500)}` : ''}${missing}${errors}`);
    }
    return payload as T;
  }
  get<T = any>(p: string) { return this.req<T>('GET', p); }
  post<T = any>(p: string, b?: unknown, ct?: string) { return this.req<T>('POST', p, b ?? {}, ct); }
  put<T = any>(p: string, b: unknown) { return this.req<T>('PUT', p, b); }
  patch<T = any>(p: string, b: unknown) { return this.req<T>('PATCH', p, b); }
}
