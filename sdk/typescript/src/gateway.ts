export interface Decision {
  decision_id: string;
  decision: 'allow' | 'deny' | 'require_approval' | 'throttle' | 'route' | 'redact' | 'transform';
  reasons: string[];
  target_model?: string;
  redacted_content?: string[];
  approval?: { required: boolean; request_id?: string; status?: string; route?: string; timeout_s?: number; on_timeout?: string };
  retry_after_s?: number;
  [k: string]: unknown;
}

export interface DecideInput {
  phase: 'model_call' | 'tool_call' | 'output';
  tool?: string;
  operation?: 'read' | 'write';
  model?: string;
  content?: string[];
  resource?: Record<string, unknown>;
  traceId?: string;
  context?: Record<string, unknown>;
}

export interface GatewayOptions {
  url?: string;
  agentKey?: string;
  timeoutMs?: number;
  /** Only when the gateway cannot be reached. Policy answers are never overridden. */
  failOpen?: boolean;
  fetch?: typeof fetch;
}

export class Blocked extends Error {
  constructor(public readonly decision: Decision) {
    super(`${decision.decision}: ${decision.reasons.join('; ') || 'blocked by policy'}`);
    this.name = 'Blocked';
  }
}
export class ApprovalTimeout extends Blocked { override name = 'ApprovalTimeout'; }

const env = (k: string) => (typeof process !== 'undefined' ? process.env[k] : undefined);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ALLOWED = new Set(['allow', 'redact', 'transform', 'route']);

export class Gateway {
  readonly url: string;
  private readonly key: string;
  private readonly timeoutMs: number;
  private readonly failOpen: boolean;
  private readonly f: typeof fetch;

  constructor(o: GatewayOptions = {}) {
    this.url = (o.url ?? env('CT_GATEWAY_URL') ?? '').replace(/\/$/, '');
    this.key = o.agentKey ?? env('CT_AGENT_KEY') ?? '';
    if (!this.url || !this.key) throw new Error('gateway url and agent key are required (CT_GATEWAY_URL, CT_AGENT_KEY)');
    this.timeoutMs = o.timeoutMs ?? 5000;
    this.failOpen = o.failOpen ?? false;
    this.f = o.fetch ?? fetch;
  }

  private async call(path: string, init: RequestInit): Promise<Response> {
    return this.f(`${this.url}${path}`, { ...init, headers: { 'x-agent-key': this.key, 'content-type': 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs) });
  }

  async decide(i: DecideInput): Promise<Decision> {
    const action: Record<string, string> = {};
    if (i.tool) action.tool = i.tool;
    if (i.operation) action.operation = i.operation;
    const body = { phase: i.phase, action, model: i.model, content: i.content, resource: i.resource, trace_id: i.traceId, context: i.context };
    let r: Response;
    try {
      r = await this.call('/v1/decide', { method: 'POST', body: JSON.stringify(body) });
    } catch (e) {
      if (this.failOpen) return { decision_id: '', decision: 'allow', reasons: ['gateway unreachable; failing open by caller choice'] };
      throw e;
    }
    if (r.status >= 500 && this.failOpen) return { decision_id: '', decision: 'allow', reasons: [`gateway error ${r.status}; failing open by caller choice`] };
    if (!r.ok) throw new Error(`gateway ${r.status}: ${await r.text()}`);
    const d = (await r.json()) as Decision;
    d.reasons ??= [];
    return d;
  }

  async holdStatus(requestId: string): Promise<{ request_id: string; status: string }> {
    const r = await this.call(`/v1/holds/${encodeURIComponent(requestId)}`, { method: 'GET' });
    if (!r.ok) throw new Error(`gateway ${r.status}`);
    return r.json() as Promise<{ request_id: string; status: string }>;
  }

  async waitForApproval(d: Decision, o: { pollMs?: number; maxWaitMs?: number } = {}): Promise<Decision> {
    const id = d.approval?.request_id;
    if (d.decision !== 'require_approval' || !id) return d;
    const deadline = Date.now() + (o.maxWaitMs ?? (d.approval?.timeout_s ?? 900) * 1000);
    while (Date.now() < deadline) {
      const { status } = await this.holdStatus(id);
      if (status === 'approved') return { ...d, decision: 'allow', reasons: ['approved by a person'], approval: { ...d.approval!, status } };
      if (['rejected', 'expired', 'cancelled'].includes(status)) throw new Blocked({ ...d, decision: 'deny', reasons: [`approval ${status}`] });
      await sleep(o.pollMs ?? 3000);
    }
    if (d.approval?.on_timeout === 'allow') return { ...d, decision: 'allow', reasons: ['approval timed out; policy allows on timeout'] };
    throw new ApprovalTimeout({ ...d, decision: 'deny', reasons: ['approval timed out'] });
  }

  /** decide() plus enforcement: waits for approvals and throws Blocked on deny or throttle. */
  async check(i: DecideInput): Promise<Decision> {
    const d = await this.decide(i);
    if (d.decision === 'require_approval') return this.waitForApproval(d);
    if (!ALLOWED.has(d.decision)) throw new Blocked(d);
    return d;
  }

  /** Wrap a tool function so every call is governed. */
  guardTool<A extends unknown[], R>(tool: string, fn: (...a: A) => Promise<R> | R, o: { operation?: 'read' | 'write'; resource?: (...a: A) => Record<string, unknown> } = {}) {
    return async (...a: A): Promise<R> => {
      await this.check({ phase: 'tool_call', tool, operation: o.operation, resource: o.resource?.(...a) });
      return fn(...a);
    };
  }
}
