export interface Decision {
  decision_id: string;
  decision: 'allow' | 'deny' | 'require_approval' | 'throttle' | 'route' | 'redact' | 'transform';
  reasons: string[];
  target_model?: string;
  redact_entities?: string[];
  redacted_content?: string[];
  approval?: { required: boolean; request_id?: string; status?: string; route?: string; timeout_s?: number; on_timeout?: string };
  retry_after_s?: number;
  bundle_revision?: number;
  latency_ms?: number;
  /** Multi-agent systems: the delegation the gateway checked; for phase delegate, the headers for the sub-agent. */
  delegation?: { parent_agent: string; root_agent: string; target_agent?: string; depth: number; declared: boolean; headers?: Record<string, string> };
  [k: string]: unknown;
}

/** Headers that say which agent delegated the work. */
export const DELEGATION_HEADERS = {
  parent: 'x-agent-parent', root: 'x-agent-root', depth: 'x-agent-delegation-depth', chain: 'x-agent-delegation-chain'
} as const;

/**
 * Who delegated the current work to this agent. An orchestrator gets one per sub-agent from
 * `Gateway.delegate()`; a sub-agent service reads it from the incoming request with
 * `delegationFromHeaders()` and passes it on, so its calls are checked against the
 * orchestrator's limits and billed to the orchestrator.
 */
export interface DelegationContext { parentAgent: string; rootAgent?: string; depth: number; chain: string[] }

export function delegationHeaders(d: DelegationContext): Record<string, string> {
  const h: Record<string, string> = { [DELEGATION_HEADERS.parent]: d.parentAgent, [DELEGATION_HEADERS.depth]: String(d.depth) };
  if (d.rootAgent) h[DELEGATION_HEADERS.root] = d.rootAgent;
  if (d.chain.length) h[DELEGATION_HEADERS.chain] = d.chain.join(',');
  return h;
}

/** Read the delegation headers of an incoming request; undefined when the call is not delegated. */
export function delegationFromHeaders(headers: Record<string, string | string[] | undefined> | Headers): DelegationContext | undefined {
  const get = (k: string): string => {
    if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(k) ?? '';
    const e = Object.entries(headers as Record<string, string | string[] | undefined>).find(([n]) => n.toLowerCase() === k);
    const v = e?.[1];
    return (Array.isArray(v) ? v.join(',') : v) ?? '';
  };
  const chain = get(DELEGATION_HEADERS.chain).split(',').map((c) => c.trim()).filter(Boolean);
  const parent = get(DELEGATION_HEADERS.parent).trim() || chain.at(-1) || '';
  if (!parent) return undefined;
  const rawDepth = get(DELEGATION_HEADERS.depth).trim();
  const parsedDepth = /^\d+$/.test(rawDepth) ? Number.parseInt(rawDepth, 10) : NaN;
  const depth = Number.isFinite(parsedDepth) && parsedDepth > 0 && parsedDepth < 256 ? parsedDepth : Math.max(chain.length, 1);
  const rootAgent = get(DELEGATION_HEADERS.root).trim() || undefined;
  return { parentAgent: parent, rootAgent, depth, chain };
}

export interface DecideInput {
  phase: 'model_call' | 'tool_call' | 'output' | 'delegate';
  /** Phase delegate: the sub-agent (id or slug) the caller is about to hand work to. */
  targetAgent?: string;
  tool?: string;
  operation?: 'read' | 'write';
  model?: string;
  content?: string[];
  resource?: Record<string, unknown>;
  traceId?: string;
  context?: Record<string, unknown>;
  /** The registered MCP server (slug) the tool belongs to. Implied for "<slug>.<tool>" names on registered servers. */
  mcpServer?: string;
}

export interface GatewayOptions {
  url?: string;
  agentKey?: string;
  timeoutMs?: number;
  /** Only when the gateway cannot be reached. Policy answers are never overridden. */
  failOpen?: boolean;
  fetch?: typeof fetch;
  /** Set when this agent works for another agent (multi-agent systems). */
  delegation?: DelegationContext;
}

export class Blocked extends Error {
  constructor(public readonly decision: Decision) {
    super(`${decision.decision}: ${(decision.reasons ?? []).join('; ') || 'blocked by policy'}`);
    this.name = 'Blocked';
  }
}
export class ApprovalTimeout extends Blocked { override name = 'ApprovalTimeout'; }

const env = (k: string) => {
  const v = typeof process !== 'undefined' ? process.env[k]?.trim() : undefined;
  return v ? v : undefined;
};
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(t); reject(signal?.reason ?? new Error('aborted')); };
  signal?.addEventListener('abort', onAbort, { once: true });
});
const ALLOWED = new Set(['allow', 'redact', 'transform', 'route']);

function collectStrings(v: unknown, out: string[]): void {
  if (typeof v === 'string') { if (v.length > 0) out.push(v); return; }
  if (Array.isArray(v)) { for (const x of v) collectStrings(x, out); return; }
  if (v && typeof v === 'object') { for (const x of Object.values(v)) collectStrings(x, out); }
}

export class Gateway {
  readonly url: string;
  private readonly key: string;
  private readonly timeoutMs: number;
  private readonly failOpen: boolean;
  private readonly f: typeof fetch;
  readonly delegation?: DelegationContext;

  constructor(o: GatewayOptions = {}) {
    this.url = (o.url ?? env('CT_GATEWAY_URL') ?? '').trim().replace(/\/+$/, '');
    this.key = (o.agentKey ?? env('CT_AGENT_KEY') ?? '').trim();
    if (!this.url || !this.key) throw new Error('gateway url and agent key are required (CT_GATEWAY_URL, CT_AGENT_KEY)');
    const timeoutMs = o.timeoutMs ?? 5000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('timeoutMs must be a positive number');
    this.timeoutMs = timeoutMs;
    this.failOpen = o.failOpen ?? false;
    this.f = o.fetch ?? fetch;
    this.delegation = o.delegation;
  }

  /** Headers for model or MCP calls through the gateway proxy: the agent key plus delegation. */
  proxyHeaders(): Record<string, string> {
    return { 'x-agent-key': this.key, ...(this.delegation ? delegationHeaders(this.delegation) : {}) };
  }

  /**
   * The governed URL of a registered MCP server: point the agent's MCP client here (streamable
   * HTTP) with `proxyHeaders()`. The gateway lets through approved servers and tools only.
   */
  mcpUrl(server: string): string {
    return `${this.url}/mcp/${encodeURIComponent(server)}`;
  }

  /** A client for a sub-agent running in this process, with the context `delegate()` returned. */
  forSubAgent(agentKey: string, delegation: DelegationContext): Gateway {
    return new Gateway({ url: this.url, agentKey, timeoutMs: this.timeoutMs, failOpen: this.failOpen, fetch: this.f, delegation });
  }

  private async call(path: string, init: RequestInit): Promise<Response> {
    const headers: Record<string, string> = { ...this.proxyHeaders() };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    return this.f(`${this.url}${path}`, { ...init, headers, signal: AbortSignal.timeout(this.timeoutMs) });
  }

  async decide(i: DecideInput): Promise<Decision> {
    const action: Record<string, string> = {};
    if (i.tool) action.tool = i.tool;
    if (i.operation) action.operation = i.operation;
    if (i.phase === 'delegate' && !i.targetAgent) throw new Error('phase delegate needs targetAgent');
    const body = JSON.stringify({ phase: i.phase, action, model: i.model, content: i.content, resource: i.resource, trace_id: i.traceId, context: i.context, target_agent: i.targetAgent, mcp_server: i.mcpServer });
    let r: Response;
    let d: Decision;
    try {
      r = await this.call('/v1/decide', { method: 'POST', body });
      if (r.status >= 500 && this.failOpen) {
        await r.body?.cancel();
        return { decision_id: '', decision: 'allow', reasons: [`gateway error ${r.status}; failing open by caller choice`] };
      }
      if (!r.ok) {
        const text = await r.text();
        throw Object.assign(new Error(`gateway ${r.status}: ${text}`), { httpStatus: r.status });
      }
      d = (await r.json()) as Decision;
    } catch (e: any) {
      if (e && typeof e.httpStatus === 'number') throw e;
      if (this.failOpen) return { decision_id: '', decision: 'allow', reasons: ['gateway unreachable; failing open by caller choice'] };
      throw e;
    }
    d.reasons ??= [];
    return d;
  }

  async holdStatus(requestId: string): Promise<{ request_id: string; status: string }> {
    const r = await this.call(`/v1/holds/${encodeURIComponent(requestId)}`, { method: 'GET' });
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      throw Object.assign(new Error(`gateway ${r.status}${text ? `: ${text.slice(0, 300)}` : ''}`), { httpStatus: r.status });
    }
    return r.json() as Promise<{ request_id: string; status: string }>;
  }

  async waitForApproval(d: Decision, o: { pollMs?: number; maxWaitMs?: number; signal?: AbortSignal } = {}): Promise<Decision> {
    if (d.decision !== 'require_approval') return d;
    const id = d.approval?.request_id?.trim();
    if (!id) {
      throw new Blocked({ ...d, decision: 'deny', reasons: d.reasons?.length ? d.reasons : ['approval hold could not be created'] });
    }
    const timeoutS = d.approval?.timeout_s && d.approval.timeout_s > 0 ? d.approval.timeout_s : 900;
    const maxWaitMs = o.maxWaitMs ?? timeoutS * 1000;
    const pollMs = Math.max(10, o.pollMs ?? 3000);
    const deadline = performance.now() + maxWaitMs;
    let first = true;
    while (first || performance.now() < deadline) {
      first = false;
      if (o.signal?.aborted) throw o.signal.reason ?? new Error('approval wait aborted');
      try {
        const { status } = await this.holdStatus(id);
        if (status === 'approved') return { ...d, decision: 'allow', reasons: ['approved by a person'], approval: { ...d.approval!, status } };
        if (status === 'expired') {
          if (d.approval?.on_timeout === 'allow') return { ...d, decision: 'allow', reasons: ['approval timed out; policy allows on timeout'], approval: { ...d.approval!, status } };
          throw new ApprovalTimeout({ ...d, decision: 'deny', reasons: ['approval expired'], approval: { ...d.approval!, status } });
        }
        if (status === 'rejected' || status === 'cancelled') {
          throw new Blocked({ ...d, decision: 'deny', reasons: [`approval ${status}`], approval: { ...d.approval!, status } });
        }
      } catch (e: any) {
        if (e instanceof Blocked) throw e;
        // Retry transient 5xx or transport errors until deadline; rethrow 4xx auth/not-found errors.
        if (typeof e?.httpStatus === 'number' && e.httpStatus >= 400 && e.httpStatus < 500) throw e;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await sleep(Math.min(pollMs, remaining), o.signal);
    }
    if (d.approval?.on_timeout === 'allow') return { ...d, decision: 'allow', reasons: ['approval timed out; policy allows on timeout'], approval: d.approval ? { ...d.approval, status: 'expired' } : undefined };
    throw new ApprovalTimeout({ ...d, decision: 'deny', reasons: ['approval timed out'], approval: d.approval ? { ...d.approval, status: 'expired' } : undefined });
  }

  /** decide() plus enforcement: waits for approvals and throws Blocked on deny or throttle. */
  async check(i: DecideInput): Promise<Decision> {
    let d = await this.decide(i);
    if (d.decision === 'require_approval') d = await this.waitForApproval(d);
    if (!ALLOWED.has(d.decision)) throw new Blocked(d);
    return d;
  }

  /**
   * Ask before handing work to a sub-agent (id or slug). Throws Blocked when the gateway
   * refuses (not a registered member, too deep, too many sub-agents in this run, a loop or a
   * policy), waits for a person when approval is needed, and returns the sub-agent's context.
   */
  async delegate(targetAgent: string, o: { traceId?: string } = {}): Promise<DelegationContext> {
    const d = await this.check({ phase: 'delegate', targetAgent, traceId: o.traceId });
    const ctx = d.delegation?.headers ? delegationFromHeaders(d.delegation.headers) : undefined;
    if (!ctx) throw new Blocked({ ...d, decision: 'deny', reasons: ['gateway returned no delegation context'] });
    return ctx;
  }

  /**
   * Check one MCP tool call when the agent talks to the server directly (not through `mcpUrl()`):
   * the registry (server approved, tool approved, read-only when restricted), the agent's own
   * tool permissions and policies. Throws Blocked when refused; waits when a person must approve.
   */
  async checkMcpTool(server: string, tool: string, o: { arguments?: Record<string, unknown>; operation?: 'read' | 'write'; content?: string[]; traceId?: string } = {}): Promise<Decision> {
    const content: string[] = [...(o.content ?? [])];
    if (o.arguments) collectStrings(o.arguments, content);
    return this.check({ phase: 'tool_call', tool: `${server}.${tool}`, mcpServer: server, operation: o.operation, resource: o.arguments, content: content.length ? content : undefined, traceId: o.traceId });
  }

  /** Wrap an MCP tool invocation so every call is governed (see `checkMcpTool`). */
  guardMcpTool<A extends Record<string, unknown>, R>(server: string, tool: string, fn: (args: A) => Promise<R> | R, o: { operation?: 'read' | 'write' } = {}) {
    return async (args: A): Promise<R> => {
      await this.checkMcpTool(server, tool, { arguments: args, operation: o.operation });
      return fn(args);
    };
  }

  /** Wrap a tool function so every call is governed. */
  guardTool<A extends unknown[], R>(tool: string, fn: (...a: A) => Promise<R> | R, o: { operation?: 'read' | 'write'; resource?: (...a: A) => Record<string, unknown> } = {}) {
    return async (...a: A): Promise<R> => {
      await this.check({ phase: 'tool_call', tool, operation: o.operation, resource: o.resource?.(...a) });
      return fn(...a);
    };
  }
}
