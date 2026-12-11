export interface BusinessEvent { system: string; object: string; record_id: string; event_type: string; ts?: string | Date; fields?: Record<string, unknown>; outcome_ref?: string; agent_id?: string }
export interface HitlRecord { person_id: string; agent_id: string; kind: 'approval' | 'correction' | 'takeover' | 'review'; minutes: number; occurred_at?: string | Date; run_id?: string; rate_key?: string; external_id?: string; source?: string }

const env = (k: string) => (typeof process !== 'undefined' ? process.env[k] : undefined);
const iso = (t?: string | Date) => (t === undefined ? new Date().toISOString() : typeof t === 'string' ? t : t.toISOString());

/** Control-plane API client authenticated with an API client key (sk.<client_id>.<secret>). */
export class ControlPlane {
  readonly url: string;
  private readonly key: string;
  private readonly f: typeof fetch;
  constructor(o: { url?: string; apiKey?: string; fetch?: typeof fetch } = {}) {
    this.url = (o.url ?? env('CT_API_URL') ?? '').replace(/\/$/, '');
    this.key = o.apiKey ?? env('CT_API_KEY') ?? '';
    if (!this.url || !this.key) throw new Error('api url and key are required (CT_API_URL, CT_API_KEY)');
    this.f = o.fetch ?? fetch;
  }

  async request<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const isText = typeof body === 'string';
    const r = await this.f(`${this.url}${path}`, {
      method, body: body === undefined ? undefined : isText ? body : JSON.stringify(body),
      headers: { authorization: `Bearer ${this.key}`, ...(body !== undefined && !isText ? { 'content-type': 'application/json' } : {}), ...headers }
    });
    if (!r.ok) throw new Error(`${method} ${path} failed with ${r.status}: ${await r.text()}`);
    if (r.status === 204) return undefined as T;
    const ct = r.headers.get('content-type') ?? '';
    return (ct.includes('json') ? r.json() : r.text()) as Promise<T>;
  }

  async sendEvents(events: BusinessEvent[], batch = 5000): Promise<number> {
    let sent = 0;
    for (let i = 0; i < events.length; i += batch) {
      const chunk = events.slice(i, i + batch).map((e) => ({ ...e, ts: iso(e.ts), fields: e.fields ?? {} }));
      await this.request('POST', '/v1/events', { events: chunk });
      sent += chunk.length;
    }
    return sent;
  }

  async hitl(records: HitlRecord[]): Promise<void> {
    await this.request('POST', '/v1/hitl-records', { records: records.map((r) => ({ source: 'api', ...r, occurred_at: iso(r.occurred_at) })) });
  }
}
