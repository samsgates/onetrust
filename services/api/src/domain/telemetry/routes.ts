import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { many, one } from '../../db/pool.js';
import { assertBuAccess, buScope } from '../../auth/rbac.js';
import { telemetry } from '../../services/clickhouse.js';
import { getAgent } from '../registry/service.js';
import { badRequest, forbidden } from '../../lib/errors.js';

const windowSchema = z.object({ hours: z.coerce.number().int().min(1).max(24 * 90).default(24), agent_id: z.string().uuid().optional() });
const n = (v: unknown) => Number(v ?? 0);

/** Parse a ClickHouse timestamp (either "YYYY-MM-DD HH:MM:SS.fff" or ISO-8601) reliably as UTC ms. */
function parseChTs(ts: string): number {
  if (!ts) return 0;
  const s = /[Zz]|[+-]\d{2}:?\d{2}$/.test(ts) ? ts : `${ts.replace(' ', 'T')}Z`;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

/** Agent ids the caller may see, or null for all (BU scoping applied before telemetry queries). */
async function visibleAgents(ctx: any, perm: 'telemetry:read' | 'costs:read'): Promise<string[] | null> {
  const scope = buScope(ctx.p, perm);
  if (scope === null) return null;
  return ctx.tx(async (db: any) => (await many(db, `SELECT agent_id FROM agent WHERE bu_id = ANY($1::uuid[])`, [scope])).map((r: any) => r.agent_id));
}

/** Resolve and authorize the agent_id filter for telemetry queries. */
async function resolveScopedAgents(ctx: any, agentId: string | undefined, perm: 'telemetry:read' | 'costs:read' = 'telemetry:read'): Promise<string[] | null> {
  if (agentId) {
    const a = await ctx.tx((db: any) => getAgent(db, agentId));
    assertBuAccess(ctx.p, perm, a.bu_id);
    return [a.agent_id];
  }
  return visibleAgents(ctx, perm);
}
const agentFilter = (ids: string[] | null) => (ids === null ? '' : ' AND has({agent_ids:Array(UUID)}, agent_id)');

export function telemetryRoutes(r: Router) {
  // Guardrails screen (S10): decision totals, blocked share, waiting holds and p99 decision time.
  r.route('GET', '/v1/guardrails/summary', 'telemetry:read', async (ctx) => {
    const q = ctx.query(windowSchema);
    const ids = await resolveScopedAgents(ctx, q.agent_id);
    const params = { tenant_id: ctx.tenantId, hours: q.hours, agent_ids: ids ?? [] };
    const [cur] = await telemetry().query<any>(`SELECT uniqExact(decision_id) AS decisions,
        uniqExactIf(decision_id, decision IN ('deny', 'throttle')) AS blocked, uniqExactIf(decision_id, decision = 'redact') AS redacted,
        uniqExactIf(decision_id, decision = 'require_approval') AS approvals, quantile(0.99)(latency_us) / 1000 AS p99_ms
      FROM guardrail_events WHERE tenant_id = {tenant_id:UUID} AND ts >= now() - toIntervalHour({hours:UInt32}) AND mode = 'enforce'${agentFilter(ids)}`, params);
    const rules = await telemetry().query<any>(`SELECT policy, rule_id, count() AS hits FROM guardrail_events
      WHERE tenant_id = {tenant_id:UUID} AND ts >= now() - toIntervalHour({hours:UInt32}) AND rule_decision NOT IN ('allow', '') AND policy != ''${agentFilter(ids)}
      GROUP BY policy, rule_id ORDER BY hits DESC LIMIT 10`, params);
    const waiting = await ctx.tx((db) => ids === null
      ? one(db, `SELECT count(*)::int AS n FROM approval_request WHERE subject_type = 'gateway_hold' AND status = 'pending'`)
      : one(db, `SELECT count(*)::int AS n FROM approval_request WHERE subject_type = 'gateway_hold' AND status = 'pending' AND agent_id = ANY($1::uuid[])`, [ids]));
    return {
      window_hours: q.hours, telemetry_available: telemetry().available(),
      decisions: n(cur?.decisions), blocked: n(cur?.blocked), redacted: n(cur?.redacted), approvals: n(cur?.approvals),
      blocked_share: n(cur?.decisions) ? n(cur.blocked) / n(cur.decisions) : null, p99_ms: cur?.p99_ms === undefined || cur?.p99_ms === null ? null : Math.round(n(cur.p99_ms) * 10) / 10,
      waiting_for_person: waiting?.n ?? 0, top_rules: rules.map((x) => ({ policy: x.policy, rule: x.rule_id, hits: n(x.hits) }))
    };
  });

  // Live decision feed. Rows with a policy are rule outcomes; the final decision is per decision_id.
  // The row filter runs in a subquery: the outer SELECT reuses column names as aliases (ts, agent_id,
  // decision), and ClickHouse resolves aliases in WHERE, so a filter at the same level would refer to
  // the aggregates and fail with ILLEGAL_AGGREGATION.
  r.route('GET', '/v1/guardrails/decisions', 'telemetry:read', async (ctx) => {
    const q = ctx.query(windowSchema.extend({
      blocked_only: z.enum(['true', 'false']).default('false'),
      decision: z.enum(['allow', 'deny', 'throttle', 'redact', 'require_approval', 'route', 'reroute']).optional(),
      phase: z.enum(['model_call', 'tool_call', 'output', 'delegate', 'request', 'response']).optional(),
      mode: z.enum(['enforce', 'monitor', 'shadow', 'all']).default('enforce'),
      policy: z.string().max(120).optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100)
    }));
    const ids = await resolveScopedAgents(ctx, q.agent_id);
    const innerWhere = [
      `tenant_id = {tenant_id:UUID}`,
      `ts >= now() - toIntervalHour({hours:UInt32})`
    ];
    if (q.mode !== 'all') innerWhere.push(`mode = {mode:String}`);
    if (q.blocked_only === 'true') innerWhere.push(`decision IN ('deny', 'throttle', 'redact', 'require_approval')`);
    if (q.decision) innerWhere.push(`decision = {decision:String}`);
    if (q.phase) innerWhere.push(`phase = {phase:String}`);
    if (q.policy) innerWhere.push(`policy = {policy:String}`);
    const rows = await telemetry().query<any>(`SELECT decision_id, max(e.ts) AS ts, any(e.agent_id) AS agent_id, any(e.agent_slug) AS agent_slug, any(e.phase) AS phase, any(e.decision) AS decision,
        argMax(e.policy, (e.rule_decision NOT IN ('allow', ''), e.ts)) AS policy, argMax(e.rule_id, (e.rule_decision NOT IN ('allow', ''), e.ts)) AS rule, argMax(e.reason, (e.rule_decision NOT IN ('allow', ''), e.ts)) AS reason,
        any(e.model) AS model, any(e.tool) AS tool, any(e.latency_us) AS latency_us, any(e.trace_id) AS trace_id
      FROM (SELECT * FROM guardrail_events WHERE ${innerWhere.join(' AND ')}${agentFilter(ids)}) AS e
      GROUP BY decision_id ORDER BY ts DESC LIMIT {lim:UInt32}`,
      { tenant_id: ctx.tenantId, hours: q.hours, agent_ids: ids ?? [], mode: q.mode, decision: q.decision ?? '', phase: q.phase ?? '', policy: q.policy ?? '', lim: q.limit });
    const names = await ctx.tx((db) => many(db, `SELECT agent_id, name FROM agent WHERE agent_id = ANY($1::uuid[])`, [[...new Set(rows.map((x) => x.agent_id))]]));
    const byId = new Map(names.map((x: any) => [x.agent_id, x.name]));
    return { telemetry_available: telemetry().available(), items: rows.map((x) => ({ ...x, agent_name: byId.get(x.agent_id) ?? x.agent_slug, latency_ms: n(x.latency_us) / 1000 })) };
  });

  // Observe summary (S11): runs, success rate, p95 latency, tokens, quality.
  r.route('GET', '/v1/telemetry/summary', 'telemetry:read', async (ctx) => {
    const q = ctx.query(windowSchema);
    const ids = await resolveScopedAgents(ctx, q.agent_id);
    const params = { tenant_id: ctx.tenantId, hours: q.hours, agent_ids: ids ?? [] };
    const [cur] = await telemetry().query<any>(`SELECT sum(runs) AS runs, sum(errors) AS errors, sum(tokens_in + tokens_out) AS tokens, sum(cost) AS cost,
        quantilesMerge(0.5, 0.95, 0.99)(duration_q) AS q, sum(quality_sum) / nullIf(sum(quality_n), 0) AS quality, sum(outcomes) AS outcomes
      FROM agent_hourly WHERE tenant_id = {tenant_id:UUID} AND hour >= now() - toIntervalHour({hours:UInt32})${agentFilter(ids)}`, params);
    const [prev] = await telemetry().query<any>(`SELECT sum(runs) AS runs, sum(errors) AS errors, sum(tokens_in + tokens_out) AS tokens, quantilesMerge(0.5, 0.95, 0.99)(duration_q) AS q
      FROM agent_hourly WHERE tenant_id = {tenant_id:UUID} AND hour >= now() - toIntervalHour({hours:UInt32} * 2) AND hour < now() - toIntervalHour({hours:UInt32})${agentFilter(ids)}`, params);
    const runs = n(cur?.runs);
    const pr = n(prev?.runs);
    return {
      window_hours: q.hours, telemetry_available: telemetry().available(),
      runs, runs_change: pr ? (runs - pr) / pr : null,
      success_rate: runs ? 1 - n(cur.errors) / runs : null, previous_success_rate: pr ? 1 - n(prev.errors) / pr : null,
      p50_ms: cur?.q?.[0] ?? null, p95_ms: cur?.q?.[1] ?? null, p99_ms: cur?.q?.[2] ?? null, previous_p95_ms: prev?.q?.[1] ?? null,
      tokens: n(cur?.tokens), tokens_change: n(prev?.tokens) ? (n(cur?.tokens) - n(prev.tokens)) / n(prev.tokens) : null,
      cost: Math.round(n(cur?.cost) * 100) / 100, quality: cur?.quality === null || cur?.quality === undefined ? null : Math.round(n(cur.quality) * 100) / 100, outcomes: n(cur?.outcomes)
    };
  });

  r.route('GET', '/v1/telemetry/timeseries', 'telemetry:read', async (ctx) => {
    const q = ctx.query(windowSchema.extend({ bucket: z.enum(['hour', 'day']).default('hour') }));
    const ids = await resolveScopedAgents(ctx, q.agent_id);
    const b = q.bucket === 'hour' ? 'hour' : 'toStartOfDay(hour)';
    const rows = await telemetry().query<any>(`SELECT ${b} AS t, sum(runs) AS runs, sum(errors) AS errors, sum(tokens_in + tokens_out) AS tokens, sum(cost) AS cost,
        quantilesMerge(0.5, 0.95, 0.99)(duration_q)[2] AS p95_ms
      FROM agent_hourly WHERE tenant_id = {tenant_id:UUID} AND hour >= now() - toIntervalHour({hours:UInt32})${agentFilter(ids)} GROUP BY t ORDER BY t`,
      { tenant_id: ctx.tenantId, hours: q.hours, agent_ids: ids ?? [] });
    return { items: rows.map((r) => ({ t: r.t, runs: n(r.runs), errors: n(r.errors), tokens: n(r.tokens), cost: n(r.cost), p95_ms: n(r.p95_ms) })) };
  });

  // Per-agent table for the Observe screen with signal coverage.
  r.route('GET', '/v1/telemetry/agents', 'telemetry:read', async (ctx) => {
    const q = ctx.query(windowSchema);
    const ids = await visibleAgents(ctx, 'telemetry:read');
    const rows = await telemetry().query<any>(`SELECT agent_id, sum(runs) AS runs, sum(errors) AS errors, sum(tokens_in + tokens_out) AS tokens, sum(cost) AS cost,
        quantilesMerge(0.5, 0.95, 0.99)(duration_q)[2] AS p95_ms, sum(outcomes) AS outcomes, sum(quality_sum) / nullIf(sum(quality_n), 0) AS quality
      FROM agent_hourly WHERE tenant_id = {tenant_id:UUID} AND hour >= now() - toIntervalHour({hours:UInt32})${agentFilter(ids)} GROUP BY agent_id ORDER BY runs DESC LIMIT 500`,
      { tenant_id: ctx.tenantId, hours: q.hours, agent_ids: ids ?? [] });
    const meta = await ctx.tx((db) => many(db, `SELECT agent_id, name, slug, platform, integration_depth FROM agent WHERE agent_id = ANY($1::uuid[])`, [rows.map((r) => r.agent_id)]));
    const by = new Map(meta.map((m) => [m.agent_id, m]));
    return { items: rows.map((r) => ({ ...by.get(r.agent_id), agent_id: r.agent_id, runs: n(r.runs), success_rate: n(r.runs) ? 1 - n(r.errors) / n(r.runs) : null, tokens: n(r.tokens), cost: n(r.cost), p95_ms: n(r.p95_ms), outcomes: n(r.outcomes), quality: r.quality === null ? null : n(r.quality) })) };
  });

  // Signal coverage across the estate (S11 "Signal coverage").
  r.route('GET', '/v1/telemetry/coverage', 'telemetry:read', async (ctx) => {
    const ids = await visibleAgents(ctx, 'telemetry:read');
    const rows = await telemetry().query<any>(`SELECT agent_id, sum(runs) > 0 AS traces, sum(tokens_in) > 0 AS tokens, sum(outcomes) > 0 AS outcomes, sum(quality_n) > 0 AS quality
      FROM agent_hourly WHERE tenant_id = {tenant_id:UUID} AND hour >= now() - INTERVAL 7 DAY${agentFilter(ids)} GROUP BY agent_id`, { tenant_id: ctx.tenantId, agent_ids: ids ?? [] });
    return ctx.tx(async (db) => {
      const params: unknown[] = [];
      const scope = ids === null ? 'true' : `agent_id = ANY($${params.push(ids)}::uuid[])`;
      const activeRows = await many(db, `SELECT agent_id FROM agent WHERE lifecycle_state IN ('Active','Restricted','Approved') AND ${scope}`, params);
      const activeSet = new Set(activeRows.map((x: any) => x.agent_id));
      const activeCount = activeSet.size;
      const costed = await one(db, `SELECT count(DISTINCT allocated_agent_id)::int AS n FROM cost_line WHERE charge_period_start > now() - interval '45 days' AND allocated_agent_id = ANY($1::uuid[])`, [[...activeSet]]);
      const hitl = await one(db, `SELECT count(DISTINCT agent_id)::int AS n FROM hitl_record WHERE occurred_at > now() - interval '30 days' AND agent_id = ANY($1::uuid[])`, [[...activeSet]]);
      const total = Math.max(activeCount, 1);
      const activeTel = rows.filter((r) => activeSet.has(r.agent_id));
      const count = (f: string) => activeTel.filter((r) => n(r[f]) > 0).length;
      const costAgents = Math.min(activeCount, Math.max(costed?.n ?? 0, count('tokens')));
      return { active_agents: activeCount, signals: [
        { signal: 'Traces', agents: count('traces'), share: count('traces') / total },
        { signal: 'Token usage', agents: count('tokens'), share: count('tokens') / total },
        { signal: 'Cost allocation', agents: costAgents, share: costAgents / total },
        { signal: 'Outcome references', agents: count('outcomes'), share: count('outcomes') / total },
        { signal: 'Quality scores', agents: count('quality'), share: count('quality') / total },
        { signal: 'People in the loop', agents: hitl?.n ?? 0, share: (hitl?.n ?? 0) / total }
      ] };
    });
  });

  // Runs list with filters (FR-TEL-06).
  r.route('GET', '/v1/telemetry/runs', 'telemetry:read', async (ctx) => {
    const q = ctx.query(windowSchema.extend({ status: z.enum(['ok', 'error']).optional(), model: z.string().optional(), outcome_ref: z.string().optional(), session_id: z.string().max(256).optional(), limit: z.coerce.number().int().min(1).max(500).default(50) }));
    const ids = await resolveScopedAgents(ctx, q.agent_id);
    const where = [`tenant_id = {tenant_id:UUID}`, `start_ts >= now() - toIntervalHour({hours:UInt32})`];
    if (q.status) where.push(`status = {status:String}`);
    if (q.model) where.push(`model = {model:String}`);
    if (q.outcome_ref) where.push(`outcome_ref = {outcome_ref:String}`);
    if (q.session_id) where.push(`session_id = {session_id:String}`);
    const rows = await telemetry().query<any>(`SELECT run_id, trace_id, agent_id, start_ts, duration_ms, status, error_type, model, total_tokens, cost, tool_calls, outcome_ref, quality_score, sampled, session_id
      FROM runs FINAL WHERE ${where.join(' AND ')}${agentFilter(ids)} ORDER BY start_ts DESC LIMIT {limit:UInt32}`,
      { tenant_id: ctx.tenantId, hours: q.hours, agent_ids: ids ?? [], status: q.status ?? '', model: q.model ?? '', outcome_ref: q.outcome_ref ?? '', session_id: q.session_id ?? '', limit: q.limit });
    return { items: rows };
  });

  // Trace waterfall with link-outs to the source platform (S11).
  r.route('GET', '/v1/telemetry/traces/:traceId', 'telemetry:read', async (ctx) => {
    if (!/^[0-9a-f]{32}$/i.test(ctx.params.traceId)) throw badRequest('trace id must be 32 hex characters');
    const spans = await telemetry().query<any>(`SELECT span_id, parent_span_id, agent_id, name, kind, operation, start_ts, duration_us, status, status_message, provider, model, tool_name,
        input_tokens, output_tokens, cost, attributes, if(content_expires > now(), content_in, '') AS content_in, if(content_expires > now(), content_out, '') AS content_out
      FROM spans WHERE tenant_id = {tenant_id:UUID} AND trace_id = {trace_id:String} ORDER BY start_ts LIMIT 5000`, { tenant_id: ctx.tenantId, trace_id: ctx.params.traceId.toLowerCase() });
    const agentIds = [...new Set(spans.map((s) => s.agent_id).filter((id: string) => id && id !== '00000000-0000-0000-0000-000000000000'))];
    const agents = agentIds.length ? await ctx.tx((db) => many(db, `SELECT a.agent_id, a.name, a.bu_id, a.platform, pl.platform_agent_id FROM agent a LEFT JOIN platform_link pl ON pl.agent_id = a.agent_id WHERE a.agent_id = ANY($1::uuid[])`, [agentIds])) : [];
    const scope = buScope(ctx.p, 'telemetry:read');
    if (scope !== null) {
      const foundIds = new Set(agents.map((a: any) => a.agent_id));
      if (spans.some((s) => !foundIds.has(s.agent_id))) throw forbidden('Trace includes spans outside your business unit scope');
    }
    for (const a of agents) assertBuAccess(ctx.p, 'telemetry:read', a.bu_id);
    const t0 = spans.length ? parseChTs(spans[0].start_ts) : 0;
    const traceParams = { tenant_id: ctx.tenantId, trace_id: ctx.params.traceId.toLowerCase() };
    // Runs of this trace (one per agent in a multi-agent trace) and the gateway decisions made in it.
    const runs = await telemetry().query<any>(`SELECT run_id, agent_id, session_id, status, error_type, quality_score, start_ts, duration_ms, total_tokens, cost
      FROM runs FINAL WHERE tenant_id = {tenant_id:UUID} AND trace_id = {trace_id:String} ORDER BY start_ts LIMIT 100`, traceParams);
    const decisions = await telemetry().query<any>(`SELECT decision_id, max(g.ts) AS decided_at, any(g.agent_id) AS agent_id, any(g.phase) AS phase, any(g.decision) AS decision,
        argMax(g.policy, (g.rule_decision NOT IN ('allow', ''), g.ts)) AS policy, argMax(g.rule_id, (g.rule_decision NOT IN ('allow', ''), g.ts)) AS rule,
        argMax(g.reason, (g.rule_decision NOT IN ('allow', ''), g.ts)) AS reason, any(g.mode) AS mode, any(g.model) AS model, any(g.tool) AS tool, any(g.latency_us) AS latency_us
      FROM (SELECT * FROM guardrail_events WHERE tenant_id = {tenant_id:UUID} AND trace_id = {trace_id:String}) AS g
      GROUP BY decision_id ORDER BY decided_at LIMIT 500`, traceParams);
    const settings = await ctx.tx((db) => one(db, `SELECT settings FROM tenant WHERE tenant_id = $1`, [ctx.tenantId]));
    const linkTemplates: Record<string, string> = settings?.settings?.trace_link_templates ?? {};
    return {
      trace_id: ctx.params.traceId, agents,
      session_id: runs.find((x) => x.session_id)?.session_id ?? null,
      runs: runs.map((x) => ({ ...x, duration_ms: n(x.duration_ms), total_tokens: n(x.total_tokens), cost: n(x.cost) })),
      decisions: decisions.map((x) => ({ ...x, latency_ms: n(x.latency_us) / 1000 })),
      links: agents.filter((a) => linkTemplates[a.platform]).map((a) => ({
        platform: a.platform,
        url: linkTemplates[a.platform]
          .replace('{trace_id}', encodeURIComponent(ctx.params.traceId))
          .replace('{platform_agent_id}', encodeURIComponent(a.platform_agent_id ?? ''))
      })),
      spans: spans.map((s) => ({ ...s, offset_ms: parseChTs(s.start_ts) - t0, duration_ms: n(s.duration_us) / 1000 }))
    };
  });

  // Sessions (multi-turn conversations). A session groups the runs (turns) that share a
  // session.id or gen_ai.conversation.id; the rollup table keeps per-session totals.
  r.route('GET', '/v1/telemetry/sessions', 'telemetry:read', async (ctx) => {
    const q = ctx.query(windowSchema.extend({ limit: z.coerce.number().int().min(1).max(500).default(50), status: z.enum(['ok', 'error']).optional(), user_id: z.string().max(256).optional() }));
    const ids = await resolveScopedAgents(ctx, q.agent_id);
    const having = [`ended_at >= now() - toIntervalHour({hours:UInt32})`];
    if (q.status === 'error') having.push('error_turns > 0');
    if (q.status === 'ok') having.push('error_turns = 0');
    if (q.user_id) having.push('end_user = {user_id:String}');
    const rows = await telemetry().query<any>(`SELECT agent_id, session_id, min(first_ts) AS started_at, max(last_ts) AS ended_at, sum(turns) AS turn_count, sum(errors) AS error_turns,
        sum(tokens) AS total_tokens, sum(cost) AS total_cost, sum(duration_sum) AS total_duration_ms, sum(quality_sum) / nullIf(sum(quality_n), 0) AS quality, max(user_id) AS end_user
      FROM sessions WHERE tenant_id = {tenant_id:UUID}${agentFilter(ids)}
      GROUP BY agent_id, session_id HAVING ${having.join(' AND ')} ORDER BY ended_at DESC LIMIT {limit:UInt32}`,
      { tenant_id: ctx.tenantId, hours: q.hours, agent_ids: ids ?? [], user_id: q.user_id ?? '', limit: q.limit });
    const names = rows.length ? await ctx.tx((db) => many(db, `SELECT agent_id, name FROM agent WHERE agent_id = ANY($1::uuid[])`, [[...new Set(rows.map((x) => x.agent_id))]])) : [];
    const byId = new Map(names.map((x: any) => [x.agent_id, x.name]));
    return {
      telemetry_available: telemetry().available(),
      items: rows.map((x) => ({
        agent_id: x.agent_id, agent_name: byId.get(x.agent_id) ?? null, session_id: x.session_id, user_id: x.end_user || null,
        started_at: x.started_at, ended_at: x.ended_at, turns: n(x.turn_count), errors: n(x.error_turns), tokens: n(x.total_tokens),
        cost: Math.round(n(x.total_cost) * 1e6) / 1e6, duration_ms: n(x.total_duration_ms), quality: x.quality === null || x.quality === undefined ? null : n(x.quality)
      }))
    };
  });

  // One session: its turns in order, with the first input and last output of each turn when
  // content capture is on for the agent (redacted, expiring).
  r.route('GET', '/v1/telemetry/sessions/:sessionId', 'telemetry:read', async (ctx) => {
    const sessionId = ctx.params.sessionId;
    if (!sessionId || sessionId.length > 256) throw badRequest('session id must be 1 to 256 characters');
    const q = ctx.query(z.object({ agent_id: z.string().uuid().optional() }));
    const ids = await resolveScopedAgents(ctx, q.agent_id);
    const params = { tenant_id: ctx.tenantId, session_id: sessionId, agent_ids: ids ?? [] };
    const turns = await telemetry().query<any>(`SELECT run_id, trace_id, agent_id, start_ts, duration_ms, status, error_type, model, total_tokens, cost, tool_calls, quality_score, sampled, user_id
      FROM runs FINAL WHERE tenant_id = {tenant_id:UUID} AND session_id = {session_id:String} AND parent_agent_id = ''${agentFilter(ids)} ORDER BY start_ts LIMIT 1000`, params);
    const content = await telemetry().query<any>(`SELECT run_id, argMinIf(content_in, start_ts, content_in != '') AS turn_input, argMaxIf(content_out, start_ts, content_out != '') AS turn_output
      FROM spans WHERE tenant_id = {tenant_id:UUID} AND session_id = {session_id:String} AND content_expires > now()${agentFilter(ids)} GROUP BY run_id LIMIT 1000`, params);
    const byRun = new Map(content.map((c) => [c.run_id, c]));
    const agentIds = [...new Set(turns.map((t) => t.agent_id))];
    const agents = agentIds.length ? await ctx.tx((db) => many(db, `SELECT agent_id, name, bu_id FROM agent WHERE agent_id = ANY($1::uuid[])`, [agentIds])) : [];
    for (const a of agents) assertBuAccess(ctx.p, 'telemetry:read', a.bu_id);
    const sum = (f: string) => turns.reduce((acc, t) => acc + n(t[f]), 0);
    return {
      session_id: sessionId, agents: agents.map((a: any) => ({ agent_id: a.agent_id, name: a.name })),
      user_id: turns.find((t) => t.user_id)?.user_id ?? null,
      started_at: turns[0]?.start_ts ?? null, ended_at: turns.at(-1)?.start_ts ?? null,
      totals: { turns: turns.length, errors: turns.filter((t) => t.status === 'error').length, tokens: sum('total_tokens'), cost: Math.round(sum('cost') * 1e6) / 1e6, duration_ms: sum('duration_ms') },
      turns: turns.map((t, i) => ({
        turn: i + 1, ...t, duration_ms: n(t.duration_ms), total_tokens: n(t.total_tokens), cost: n(t.cost), tool_calls: n(t.tool_calls),
        input: byRun.get(t.run_id)?.turn_input || null, output: byRun.get(t.run_id)?.turn_output || null
      }))
    };
  });

  // Agent health for the last 24h (S04 health card).
  r.route('GET', '/v1/agents/:id/health', 'telemetry:read', async (ctx) => {
    const a = await ctx.tx((db) => getAgent(db, ctx.params.id));
    assertBuAccess(ctx.p, 'telemetry:read', a.bu_id);
    const [h] = await telemetry().query<any>(`SELECT sum(runs) AS runs, sum(errors) AS errors, quantilesMerge(0.5, 0.95, 0.99)(duration_q)[2] AS p95_ms, sum(tokens_in + tokens_out) AS tokens,
        sum(cost) AS cost, sum(hitl_runs) AS hitl_runs, sum(quality_sum) / nullIf(sum(quality_n), 0) AS quality
      FROM agent_hourly WHERE tenant_id = {tenant_id:UUID} AND agent_id = {agent_id:UUID} AND hour >= now() - INTERVAL 24 HOUR`, { tenant_id: ctx.tenantId, agent_id: a.agent_id });
    const [g] = await telemetry().query<any>(`SELECT uniqExactIf(decision_id, decision = 'deny') AS blocked, uniqExactIf(decision_id, decision = 'redact') AS redacted, uniqExact(decision_id) AS decisions
      FROM guardrail_events WHERE tenant_id = {tenant_id:UUID} AND agent_id = {agent_id:UUID} AND ts >= now() - INTERVAL 24 HOUR`, { tenant_id: ctx.tenantId, agent_id: a.agent_id });
    const runs = n(h?.runs);
    return { agent_id: a.agent_id, runs, success_rate: runs ? 1 - n(h.errors) / runs : null, p95_ms: n(h?.p95_ms) || null, tokens: n(h?.tokens), cost: n(h?.cost),
      hitl_rate: runs ? n(h.hitl_runs) / runs : null, quality: h?.quality == null ? null : n(h.quality), guardrail_blocked: n(g?.blocked), guardrail_redacted: n(g?.redacted), guardrail_decisions: n(g?.decisions),
      telemetry_available: telemetry().available() };
  });
}
