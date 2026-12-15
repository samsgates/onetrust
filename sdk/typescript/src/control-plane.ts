export interface BusinessEvent { system: string; object: string; record_id: string; event_type: string; ts?: string | Date; fields?: Record<string, unknown>; outcome_ref?: string; agent_id?: string }
export interface HitlRecord { person_id: string; agent_id: string; kind: 'approval' | 'correction' | 'takeover' | 'review'; minutes: number; occurred_at?: string | Date; run_id?: string; rate_key?: string; external_id?: string; source?: string }

const env = (k: string) => {
  const v = typeof process !== 'undefined' ? process.env[k]?.trim() : undefined;
  return v ? v : undefined;
};
const iso = (t?: string | Date) => (t === undefined ? new Date().toISOString() : typeof t === 'string' ? t : t.toISOString());
const JSON_CT = /^application\/(?:[a-z0-9.+-]+\+)?json\b/i;

/** Control-plane API client authenticated with an API client key (sk.<client_id>.<secret>). */
export class ControlPlane {
  readonly url: string;
  private readonly key: string;
  private readonly f: typeof fetch;
  private readonly timeoutMs: number;
  constructor(o: { url?: string; apiKey?: string; fetch?: typeof fetch; timeoutMs?: number } = {}) {
    this.url = (o.url ?? env('CT_API_URL') ?? '').trim().replace(/\/+$/, '');
    this.key = (o.apiKey ?? env('CT_API_KEY') ?? '').trim();
    if (!this.url || !this.key) throw new Error('api url and key are required (CT_API_URL, CT_API_KEY)');
    const timeoutMs = o.timeoutMs ?? 30_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('timeoutMs must be a positive number');
    this.timeoutMs = timeoutMs;
    this.f = o.fetch ?? fetch;
  }

  async request<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const isText = typeof body === 'string';
    const reqHeaders: Record<string, string> = { authorization: `Bearer ${this.key}`, ...headers };
    if (body !== undefined && !isText && !reqHeaders['content-type'] && !reqHeaders['Content-Type']) {
      reqHeaders['content-type'] = 'application/json';
    }
    if (method === 'POST' && !reqHeaders['idempotency-key'] && !reqHeaders['Idempotency-Key']) {
      reqHeaders['idempotency-key'] = crypto.randomUUID();
    }
    const r = await this.f(`${this.url}${path}`, {
      method, body: body === undefined ? undefined : isText ? body : JSON.stringify(body),
      headers: reqHeaders,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!r.ok) throw new Error(`${method} ${path} failed with ${r.status}: ${await r.text()}`);
    if (r.status === 204) return undefined as T;
    const ct = r.headers.get('content-type') ?? '';
    const isJson = JSON_CT.test(ct) && !/ndjson|jsonl|json-seq/i.test(ct);
    if (isJson) return r.json() as Promise<T>;
    if (/text\/html/i.test(ct) || (ct && !/ndjson|jsonl|json-seq|text\/csv|text\/plain/i.test(ct))) {
      throw new Error(`Expected JSON response from ${method} ${path}, got ${ct}`);
    }
    return r.text() as Promise<T>;
  }

  async agents(o: { q?: string; limit?: number } = {}): Promise<any[]> {
    const items: any[] = [];
    const pageSize = Math.min(Math.max(1, o.limit ?? 500), 500);
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const qs = new URLSearchParams({ limit: String(pageSize) });
      if (o.q) qs.set('q', o.q);
      if (cursor) qs.set('cursor', cursor);
      const r = await this.request<{ items: any[]; next_cursor?: string }>('GET', `/v1/agents?${qs.toString()}`);
      items.push(...(r.items ?? []));
      if (!r.next_cursor || !r.items?.length || (o.limit !== undefined && items.length >= o.limit)) break;
      cursor = r.next_cursor;
    }
    return o.limit !== undefined ? items.slice(0, o.limit) : items;
  }

  async sendEvents(events: BusinessEvent[], batch = 5000): Promise<number> {
    if (!Number.isInteger(batch) || batch < 1 || batch > 10_000) throw new Error('batch must be an integer between 1 and 10000');
    let sent = 0;
    for (let i = 0; i < events.length; i += batch) {
      const chunk = events.slice(i, i + batch).map((e) => ({ ...e, ts: iso(e.ts), fields: e.fields ?? {} }));
      await this.request('POST', '/v1/events', { events: chunk });
      sent += chunk.length;
    }
    return sent;
  }

  async outcome(event: BusinessEvent): Promise<void> {
    await this.sendEvents([event]);
  }

  async hitl(records: HitlRecord[], batch = 5000): Promise<void> {
    if (records.length === 0) return;
    if (!Number.isInteger(batch) || batch < 1 || batch > 10_000) throw new Error('batch must be an integer between 1 and 10000');
    for (let i = 0; i < records.length; i += batch) {
      const chunk = records.slice(i, i + batch).map((r) => ({ source: 'api', ...r, occurred_at: iso(r.occurred_at) }));
      await this.request('POST', '/v1/hitl-records', { records: chunk });
    }
  }

  /**
   * End-user feedback (thumbs up or down, a label or a score) on a trace, span or session. `positive: true`
   * sends `thumbs_up`. With `userId` a user's later vote on the same target replaces their earlier one.
   */
  async feedback(f: Feedback): Promise<{ annotation_id: string; name: string; label: string | null; score: number | null }> {
    if (!f.traceId && !f.sessionId) throw new Error('traceId or sessionId is required');
    const label = f.positive === undefined ? f.label : f.positive ? 'thumbs_up' : 'thumbs_down';
    const body: Record<string, unknown> = { name: f.name ?? 'user_feedback' };
    const put = (k: string, v: unknown) => { if (v !== undefined && v !== null) body[k] = v; };
    put('trace_id', f.traceId); put('span_id', f.spanId); put('session_id', f.sessionId); put('label', label); put('score', f.score);
    put('comment', f.comment); put('user_id', f.userId); put('agent_id', f.agentId); put('metadata', f.metadata);
    return this.request('POST', '/v1/feedback', body);
  }

  // ---- Datasets and experiments ----

  /** Create a dataset. Each example has `input` and optional `expected_output` and `metadata`. */
  async createDataset(d: { name: string; description?: string; agentId?: string; examples?: DatasetExample[] }): Promise<any> {
    return this.request('POST', '/v1/datasets', { name: d.name, description: d.description ?? '', agent_id: d.agentId ?? null, examples: d.examples ?? [] });
  }

  /** Add examples to a dataset (by id or name). Each call makes a new dataset version. */
  async addExamples(dataset: string, examples: DatasetExample[]): Promise<any> {
    return this.request('POST', `/v1/datasets/${encodeURIComponent(dataset)}/examples`, { examples });
  }

  /**
   * Run `task` over every example of a dataset and let the control plane score the outputs. `task` returns the
   * agent's output (non-strings are sent as JSON); a thrown error is recorded as a failed example. Evaluators are
   * built-in template names, `{ evaluator: 'saved name' }` or full specs. Resolves to the completed experiment,
   * whose `passed` says whether it met `requiredPassRate`.
   */
  async runExperiment(o: ExperimentRun): Promise<any> {
    const body: Record<string, unknown> = {
      name: o.name, evaluators: (o.evaluators ?? ['contains_expected']).map((e) => (typeof e === 'string' ? { template: e } : e)),
      required_pass_rate: o.requiredPassRate ?? 0.8, source: o.source ?? 'sdk', metadata: o.metadata ?? {}
    };
    if (o.agentId) body.agent_id = o.agentId;
    if (o.agentVersion) body.agent_version = o.agentVersion;
    if (o.baselineExperimentId) body.baseline_experiment_id = o.baselineExperimentId;
    const x = await this.request('POST', `/v1/datasets/${encodeURIComponent(o.dataset)}/experiments`, body);
    const size = Math.min(Math.max(1, o.batch ?? 100), 500);
    let pending: Record<string, unknown>[] = [];
    const flush = async () => {
      if (!pending.length) return;
      const results = pending; pending = [];
      await this.request('POST', `/v1/dataset-experiments/${x.experiment_id}/results`, { results });
    };
    for (const ex of x.examples) {
      const started = Date.now();
      const r: Record<string, unknown> = { example_id: ex.example_id };
      try {
        const out = await o.task(ex);
        r.output = typeof out === 'string' || out === null || out === undefined ? out ?? null : JSON.stringify(out);
      } catch (e) {
        r.error = `${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}`.slice(0, 4000);
      }
      r.latency_ms = Date.now() - started;
      pending.push(r);
      if (pending.length >= size) await flush();
    }
    await flush();
    return this.request('POST', `/v1/dataset-experiments/${x.experiment_id}/complete`);
  }

  /** Whether an agent's current version has passed the quality gate. */
  async qualityGate(agentId: string): Promise<{ required: boolean; passed: boolean; reason: string; [k: string]: unknown }> {
    return this.request('GET', `/v1/agents/${encodeURIComponent(agentId)}/quality-gate`);
  }

  // ---- MCP server registry ----

  /** Registered MCP servers, optionally filtered by status (Discovered, Intake, Approved, Restricted, Suspended, Rejected, Retired). */
  async mcpServers(status?: string): Promise<any[]> {
    return (await this.request('GET', `/v1/mcp-servers${status ? `?status=${encodeURIComponent(status)}` : ''}`)).items;
  }

  /** Register an MCP server with its tool catalogue; `submit: true` sends it for approval at once (needs an owner). */
  async registerMcpServer(server: McpServerInput & { submit?: boolean; note?: string }): Promise<any> {
    return this.request('POST', '/v1/mcp-servers', server);
  }

  /** Submit a server for approval; the tools named (default: all not blocked) are approved with it. */
  async submitMcpServer(id: string, o: { tools?: string[]; note?: string } = {}): Promise<any> {
    return this.request('POST', `/v1/mcp-servers/${encodeURIComponent(id)}/submit`, o);
  }

  /** Calls, blocks, errors, latency and cost per tool and agent for one server. */
  async mcpUsage(id: string, hours = 168): Promise<any> {
    return this.request('GET', `/v1/mcp-servers/${encodeURIComponent(id)}/usage?hours=${hours}`);
  }
}

export interface DatasetExample { input: string | Record<string, unknown>; expected_output?: string | Record<string, unknown> | null; metadata?: Record<string, unknown> }
export interface ExperimentExample { example_id: string; input: string; expected_output: string | null; metadata: Record<string, unknown> }
export interface ExperimentRun {
  dataset: string; name: string; task: (example: ExperimentExample) => unknown | Promise<unknown>;
  evaluators?: (string | Record<string, unknown>)[]; agentId?: string; agentVersion?: number; requiredPassRate?: number;
  baselineExperimentId?: string; source?: 'sdk' | 'ci' | 'api'; metadata?: Record<string, unknown>; batch?: number;
}
export interface Feedback {
  traceId?: string; spanId?: string; sessionId?: string; positive?: boolean; label?: string; score?: number; comment?: string;
  userId?: string; agentId?: string; name?: string; metadata?: Record<string, unknown>;
}

export interface McpToolInput {
  name: string; description?: string; operation?: 'read' | 'write'; risk?: 'low' | 'medium' | 'high' | 'critical';
  status?: 'Pending' | 'Approved' | 'Blocked'; requires_approval?: boolean; price_per_call?: number | null;
  input_schema?: Record<string, unknown>; annotations?: Record<string, unknown>;
}
export interface McpServerInput {
  name: string; slug?: string; description?: string; endpoint_url?: string | null; transport?: 'streamable_http' | 'sse' | 'stdio'; source?: 'internal' | 'vendor' | 'community';
  auth_mode?: 'none' | 'gateway_credential' | 'passthrough' | 'oauth';
  vendor?: string | null; owner_id?: string | null; tech_owner_id?: string | null; bu_id?: string | null; risk_tier?: 1 | 2 | 3 | 4; data_classes?: string[];
  unlisted_tools?: 'deny' | 'allow'; pin_definitions?: boolean; price_per_call?: number; currency?: string; tags?: string[]; tools?: McpToolInput[];
}
