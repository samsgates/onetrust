// Live monitor data: polls the telemetry and guardrail endpoints, merges runs and gateway
// decisions into one event stream, and derives a live state for every agent. The pure
// functions are exported for tests; useLiveMonitor wires them to the API.
import { useCallback, useEffect, useRef, useState } from 'react';
import { get, qs } from './api';

export type LiveState = 'working' | 'idle' | 'error' | 'blocked' | 'waiting' | 'paused' | 'offline';

export const LIVE_STATES: LiveState[] = ['working', 'idle', 'waiting', 'blocked', 'error', 'paused', 'offline'];

export const STATE_META: Record<LiveState, { label: string; tone: 'pos' | 'neg' | 'warn' | 'info' | undefined; color: string; hint: string }> = {
  working: { label: 'Working', tone: 'info', color: '#2f80ed', hint: 'Ran or was checked at the gateway in the last 3 minutes' },
  idle: { label: 'Idle', tone: 'pos', color: '#27ae60', hint: 'Live and healthy, no activity in the last 3 minutes' },
  waiting: { label: 'Waiting for a person', tone: 'warn', color: '#f2b51d', hint: 'An action is held for approval' },
  blocked: { label: 'Blocked', tone: 'warn', color: '#f2792b', hint: 'A guardrail denied or throttled a call in the last 3 minutes' },
  error: { label: 'Error', tone: 'neg', color: '#e5484d', hint: 'A run failed in the last 3 minutes' },
  paused: { label: 'Paused', tone: 'neg', color: '#8e8e93', hint: 'Paused by the kill switch or retiring' },
  offline: { label: 'Not live', tone: undefined, color: '#b8b8be', hint: 'Registered or approved, not yet sending telemetry' }
};

/** Window in which activity counts as "now". */
export const RECENT_MS = 3 * 60_000;
const WAITING_MS = 5 * 60_000;

export interface LiveEvent {
  id: string;
  kind: 'run' | 'decision';
  ts: number;
  agent_id: string | null;
  agent_name: string;
  /** ok | error for runs; the gateway decision for decisions. */
  outcome: string;
  title: string;
  detail: string;
  latency_ms: number | null;
  trace_id: string | null;
}

export interface LiveAgent {
  agent_id: string;
  name: string;
  platform: string | null;
  bu_name: string | null;
  risk_tier: number | null;
  lifecycle_state: string | null;
  state: LiveState;
  runs: number;
  success_rate: number | null;
  p95_ms: number | null;
  cost: number;
  tokens: number;
  quality: number | null;
  last_event_at: number | null;
  recent_runs: number;
  recent_errors: number;
  recent_blocks: number;
}

export interface MinuteBucket { t: number; ok: number; errors: number; blocked: number; allowed: number }

export interface LiveSnapshot {
  at: number;
  telemetryAvailable: boolean;
  summary: any | null;
  guard: any | null;
  trend: { t: string; runs: number; errors: number; p95_ms: number }[];
  agents: LiveAgent[];
  events: LiveEvent[];
  /** Events first seen in this poll (empty on the first poll). */
  fresh: LiveEvent[];
  perMinute: MinuteBucket[];
  counts: Record<LiveState, number>;
  eventsPerMinute: number;
}

/** ClickHouse returns "YYYY-MM-DD HH:MM:SS.fff" in UTC without a zone; ISO strings pass through. */
export function parseTs(v: string | number | null | undefined): number {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') return v;
  const s = /[Zz]|[+-]\d{2}:?\d{2}$/.test(v) ? v : `${v.replace(' ', 'T')}Z`;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

const BLOCKING = new Set(['deny', 'throttle']);

export function toEvents(runs: any[], decisions: any[], names: Map<string, string>): LiveEvent[] {
  const out: LiveEvent[] = [];
  for (const r of runs) {
    const name = names.get(r.agent_id) ?? r.agent_name ?? 'Unknown agent';
    out.push({
      id: `run:${r.run_id}`, kind: 'run', ts: parseTs(r.start_ts), agent_id: r.agent_id ?? null, agent_name: name,
      outcome: r.status === 'error' ? 'error' : 'ok',
      title: r.status === 'error' ? `Run failed${r.error_type ? `: ${r.error_type}` : ''}` : 'Run completed',
      detail: [r.model, r.tool_calls ? `${r.tool_calls} tool calls` : null, r.total_tokens ? `${Number(r.total_tokens).toLocaleString()} tokens` : null].filter(Boolean).join(' · '),
      latency_ms: r.duration_ms === undefined || r.duration_ms === null ? null : Number(r.duration_ms), trace_id: r.trace_id || null
    });
  }
  for (const d of decisions) {
    const name = (d.agent_id && names.get(d.agent_id)) || d.agent_name || 'Unknown agent';
    const verb: Record<string, string> = { allow: 'Allowed', deny: 'Denied', throttle: 'Throttled', redact: 'Redacted', require_approval: 'Held for approval', route: 'Routed', reroute: 'Rerouted' };
    out.push({
      id: `dec:${d.decision_id}`, kind: 'decision', ts: parseTs(d.ts), agent_id: d.agent_id ?? null, agent_name: name, outcome: d.decision ?? 'allow',
      title: `${verb[d.decision] ?? 'Decided'} ${String(d.phase ?? 'call').replace(/_/g, ' ')}`,
      detail: [d.tool || d.model, d.rule ? `${d.policy}/${d.rule}` : null].filter(Boolean).join(' · '),
      latency_ms: d.latency_ms ?? null, trace_id: d.trace_id || null
    });
  }
  return out.sort((a, b) => b.ts - a.ts);
}

/** Decide what an agent is doing right now from its lifecycle and its recent events. */
export function deriveState(lifecycle: string | null | undefined, events: LiveEvent[], now: number): LiveState {
  if (lifecycle === 'Paused' || lifecycle === 'Retiring' || lifecycle === 'Retired') return 'paused';
  const recent = events.filter((e) => now - e.ts <= RECENT_MS);
  if (recent.some((e) => e.kind === 'run' && e.outcome === 'error')) return 'error';
  if (recent.some((e) => e.kind === 'decision' && BLOCKING.has(e.outcome))) return 'blocked';
  if (events.some((e) => e.outcome === 'require_approval' && now - e.ts <= WAITING_MS)) return 'waiting';
  if (recent.length) return 'working';
  if (lifecycle === 'Active' || lifecycle === 'Restricted') return 'idle';
  return events.length ? 'idle' : 'offline';
}

const ROSTER_STATES = new Set(['Active', 'Restricted', 'Paused', 'Approved', 'Registered', 'Retiring']);

export function buildAgents(registry: any[], telemetryAgents: any[], events: LiveEvent[], now: number): LiveAgent[] {
  const tel = new Map(telemetryAgents.map((t) => [t.agent_id, t]));
  const byAgent = new Map<string, LiveEvent[]>();
  for (const e of events) if (e.agent_id) (byAgent.get(e.agent_id) ?? byAgent.set(e.agent_id, []).get(e.agent_id)!).push(e);
  const seen = new Set<string>();
  const rows: LiveAgent[] = [];
  const add = (a: any) => {
    if (!a?.agent_id || seen.has(a.agent_id)) return;
    seen.add(a.agent_id);
    const t = tel.get(a.agent_id) ?? {};
    const ev = byAgent.get(a.agent_id) ?? [];
    const recent = ev.filter((e) => now - e.ts <= RECENT_MS);
    rows.push({
      agent_id: a.agent_id, name: a.name ?? t.name ?? ev[0]?.agent_name ?? a.agent_id.slice(0, 8), platform: a.platform ?? t.platform ?? null,
      bu_name: a.bu_name ?? null, risk_tier: a.risk_tier ?? null, lifecycle_state: a.lifecycle_state ?? null,
      state: deriveState(a.lifecycle_state ?? (ev.length ? 'Active' : null), ev, now),
      runs: Number(t.runs ?? 0), success_rate: t.success_rate ?? null, p95_ms: t.p95_ms || null, cost: Number(t.cost ?? 0), tokens: Number(t.tokens ?? 0),
      quality: t.quality ?? null, last_event_at: ev[0]?.ts ?? null,
      recent_runs: recent.filter((e) => e.kind === 'run').length,
      recent_errors: recent.filter((e) => e.kind === 'run' && e.outcome === 'error').length,
      recent_blocks: recent.filter((e) => e.kind === 'decision' && BLOCKING.has(e.outcome)).length
    });
  };
  for (const a of registry) if (ROSTER_STATES.has(a.lifecycle_state) || tel.has(a.agent_id) || byAgent.has(a.agent_id)) add(a);
  for (const t of telemetryAgents) add(t);
  for (const [id, ev] of byAgent) add({ agent_id: id, name: ev[0].agent_name });
  const order: Record<LiveState, number> = { error: 0, blocked: 1, waiting: 2, working: 3, idle: 4, paused: 5, offline: 6 };
  return rows.sort((a, b) => order[a.state] - order[b.state] || b.runs - a.runs || a.name.localeCompare(b.name));
}

export function bucketByMinute(events: LiveEvent[], now: number, minutes = 30): MinuteBucket[] {
  const end = Math.floor(now / 60_000) * 60_000;
  const start = end - (minutes - 1) * 60_000;
  const buckets: MinuteBucket[] = Array.from({ length: minutes }, (_, i) => ({ t: start + i * 60_000, ok: 0, errors: 0, blocked: 0, allowed: 0 }));
  for (const e of events) {
    const i = Math.floor((e.ts - start) / 60_000);
    if (i < 0 || i >= minutes) continue;
    const b = buckets[i];
    if (e.kind === 'run') { if (e.outcome === 'error') b.errors++; else b.ok++; }
    else if (BLOCKING.has(e.outcome)) b.blocked++;
    else b.allowed++;
  }
  return buckets;
}

export function countStates(agents: LiveAgent[]): Record<LiveState, number> {
  const c = Object.fromEntries(LIVE_STATES.map((s) => [s, 0])) as Record<LiveState, number>;
  for (const a of agents) c[a.state]++;
  return c;
}

export function buildSnapshot(input: { now: number; registry: any[]; telemetryAgents: any[]; runs: any[]; decisions: any[]; summary: any; guard: any; trend: any[]; seen?: Set<string> }): LiveSnapshot {
  const names = new Map<string, string>();
  for (const a of input.registry) names.set(a.agent_id, a.name);
  for (const a of input.telemetryAgents) if (a.name && !names.has(a.agent_id)) names.set(a.agent_id, a.name);
  const events = toEvents(input.runs, input.decisions, names);
  const agents = buildAgents(input.registry, input.telemetryAgents, events, input.now);
  const seen = input.seen;
  const fresh = seen && seen.size ? events.filter((e) => !seen.has(e.id)) : [];
  if (seen) for (const e of events) seen.add(e.id);
  const perMinute = bucketByMinute(events, input.now);
  const last5 = perMinute.slice(-5);
  const eventsPerMinute = last5.reduce((s, b) => s + b.ok + b.errors + b.blocked + b.allowed, 0) / Math.max(1, last5.length);
  return {
    at: input.now,
    telemetryAvailable: input.summary?.telemetry_available !== false && input.guard?.telemetry_available !== false,
    summary: input.summary, guard: input.guard, trend: input.trend, agents, events: events.slice(0, 120), fresh, perMinute,
    counts: countStates(agents), eventsPerMinute
  };
}

const items = (r: PromiseSettledResult<any>) => (r.status === 'fulfilled' ? r.value?.items ?? [] : []);
const value = (r: PromiseSettledResult<any>) => (r.status === 'fulfilled' ? r.value : null);

/** Poll the live endpoints. The registry and the 24-hour trend refresh once a minute. */
export function useLiveMonitor(intervalMs: number, paused: boolean) {
  const [snap, setSnap] = useState<LiveSnapshot | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [polling, setPolling] = useState(false);
  const seen = useRef(new Set<string>());
  const slow = useRef<{ at: number; registry: any[]; trend: any[] }>({ at: 0, registry: [], trend: [] });
  const busy = useRef(false);

  const poll = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setPolling(true);
    try {
      const now = Date.now();
      const refreshSlow = now - slow.current.at > 60_000;
      const [summary, guard, tAgents, runs, decisions, registry, trend] = await Promise.allSettled([
        get('/v1/telemetry/summary?hours=1'),
        get('/v1/guardrails/summary?hours=1'),
        get('/v1/telemetry/agents?hours=1'),
        get(`/v1/telemetry/runs${qs({ hours: 1, limit: 500 })}`),
        get(`/v1/guardrails/decisions${qs({ hours: 1, limit: 300 })}`),
        refreshSlow ? get('/v1/agents?limit=200&sort=name') : Promise.resolve(null),
        refreshSlow ? get('/v1/telemetry/timeseries?hours=24&bucket=hour') : Promise.resolve(null)
      ]);
      if (refreshSlow) {
        slow.current = {
          at: now,
          registry: registry.status === 'fulfilled' ? items(registry) : slow.current.registry,
          trend: trend.status === 'fulfilled' ? items(trend) : slow.current.trend
        };
      }
      const all = [summary, guard, tAgents, runs, decisions];
      if (all.every((r) => r.status === 'rejected')) throw (summary as PromiseRejectedResult).reason;
      setSnap(buildSnapshot({
        now: Date.now(), registry: slow.current.registry, telemetryAgents: items(tAgents), runs: items(runs), decisions: items(decisions),
        summary: value(summary), guard: value(guard), trend: slow.current.trend, seen: seen.current
      }));
      setError(null);
    } catch (e) {
      setError(e as Error);
    } finally {
      busy.current = false;
      setPolling(false);
    }
  }, []);

  useEffect(() => {
    if (paused) return;
    void poll();
    const t = window.setInterval(() => { if (!document.hidden) void poll(); }, intervalMs);
    return () => window.clearInterval(t);
  }, [poll, intervalMs, paused]);

  return { snap, error, polling, refresh: poll };
}
