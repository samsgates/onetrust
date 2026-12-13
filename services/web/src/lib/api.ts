// API client: bearer access token held in memory, refreshed from the httpOnly refresh
// cookie on 401. Errors follow RFC 9457 problem details.

export class ApiError extends Error {
  status: number;
  detail: string;
  problem: any;
  constructor(status: number, problem: any) {
    super(problem?.detail || problem?.title || `Request failed (${status})`);
    this.status = status;
    this.detail = problem?.detail ?? '';
    this.problem = problem;
  }
}

let accessToken: string | null = null;
let refreshing: Promise<boolean> | null = null;
let onSignedOut: () => void = () => {};

export function setAccessToken(t: string | null) { accessToken = t; }
export function getAccessToken() { return accessToken; }
export function onSessionEnded(fn: () => void) { onSignedOut = fn; }

export async function refreshSession(): Promise<boolean> {
  if (!refreshing) {
    refreshing = fetch('/v1/auth/refresh', { method: 'POST', credentials: 'include' })
      .then(async (r) => {
        if (!r.ok) return false;
        const b = await r.json();
        accessToken = b.access_token;
        return true;
      })
      .catch(() => false)
      .finally(() => { setTimeout(() => { refreshing = null; }, 0); });
  }
  return refreshing;
}

type Opts = { method?: string; body?: unknown; raw?: boolean; headers?: Record<string, string>; idempotent?: boolean; signal?: AbortSignal };

const JSON_CT = /^application\/(?:[a-z0-9.+-]+\+)?json\b/i;

function randomUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function api<T = any>(path: string, opts: Opts = {}, retried = false): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;
  let body: BodyInit | undefined;
  if (opts.body instanceof FormData || typeof opts.body === 'string') body = opts.body as BodyInit;
  else if (opts.body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(opts.body); }
  if (opts.idempotent && opts.method && opts.method !== 'GET') headers['idempotency-key'] = randomUuid();
  const res = await fetch(path, { method: opts.method ?? 'GET', headers, body, credentials: 'include', signal: opts.signal });
  if (res.status === 401 && !retried && !path.startsWith('/v1/auth/')) {
    if (await refreshSession()) return api<T>(path, opts, true);
    accessToken = null;
    onSignedOut();
  }
  if (!res.ok) {
    let problem: any = null;
    try { problem = await res.json(); } catch { /* not JSON */ }
    throw new ApiError(res.status, problem);
  }
  if (opts.raw) return res as unknown as T;
  if (res.status === 204) return undefined as T;
  const ct = res.headers.get('content-type') ?? '';
  const isJson = JSON_CT.test(ct) && !/ndjson|jsonl|json-seq/i.test(ct);
  return (isJson ? res.json() : res.text()) as Promise<T>;
}

export const get = <T = any>(path: string, signal?: AbortSignal) => api<T>(path, signal ? { signal } : {});
export const post = <T = any>(path: string, body?: unknown) => api<T>(path, { method: 'POST', body: body ?? {}, idempotent: true });
export const patch = <T = any>(path: string, body: unknown) => api<T>(path, { method: 'PATCH', body });
export const put = <T = any>(path: string, body: unknown) => api<T>(path, { method: 'PUT', body });
export const del = <T = any>(path: string) => api<T>(path, { method: 'DELETE' });

/** Download a file through the authenticated client. */
export async function download(path: string, filename: string) {
  const res = await api<Response>(path, { raw: true });
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function qs(params: Record<string, unknown>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}
