import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { many, one } from '../../db/pool.js';
import { assertBuAccess, buScope } from '../../auth/rbac.js';
import { telemetry } from '../../services/clickhouse.js';
import { getAgent } from '../registry/service.js';
import { badRequest } from '../../lib/errors.js';

const windowSchema = z.object({ hours: z.coerce.number().int().min(1).max(24 * 90).default(24), agent_id: z.string().uuid().optional() });
const n = (v: unknown) => Number(v ?? 0);

/** Agent ids the caller may see, or null for all (BU scoping applied before telemetry queries). */
async function visibleAgents(ctx: any, perm: 'telemetry:read' | 'costs:read'): Promise<string[] | null> {
  const scope = buScope(ctx.p, perm);
  if (scope === null) return null;
  return ctx.tx(async (db: any) => (await many(db, `SELECT agent_id FROM agent WHERE bu_id = ANY($1::uuid[])`, [scope])).map((r: any) => r.agent_id));
}
const agentFilter = (ids: string[] | null) => (ids === null ? '' : ' AND has({agent_ids:Array(UUID)}, agent_id)');

export function telemetryRoutes(r: Router) {
  // Guardrails screen (S10): decision totals, blocked share, waiting holds and p99 decision time.
  r.route('GET', '/v1/guardrails/summary', 'telemetry:read', async (ctx) => {
    const q = ctx.query(windowSchema);
    const ids = await visibleAgents(ctx, 'telemetry:read');
    const params = { tenant_id: ctx.tenantId, hours: q.hours, agent_ids: ids ?? [] };
    const [cur] = await telemetry().query<any>(`SELECT uniqExact(decision_id) AS decisions,
        uniqExactIf(decision_id, decision IN ('deny', 'throttle')) AS blocked, uniqExactIf(decision_id, decision = 'redact') AS redacted,
        uniqExactIf(decision_id, decision = 'require_approval') AS approvals, quantile(0.99)(latency_us) / 1000 AS p99_ms
      FROM guardrail_events WHERE tenant_id = {tenant_id:UUID} AND ts >= now() - toIntervalHour({hours:UInt32}) AND mode = 'enforce'${agentFilter(ids)}`, params);
    const rules = await telemetry().query<any>(`SELECT policy, rule_id, count() AS hits FROM guardrail_events
      WHERE tenant_id = {tenant_id:UUID} AND ts >= now() - toIntervalHour({hours:UInt32}) AND rule_decision NOT IN ('allow', '') AND policy != ''${agentFilter(ids)}
      GROUP BY policy, rule_id ORDER BY hits DESC LIMIT 10`, params);
    const waiting = await ctx.tx((db) => one(db, `SELECT count(*)::int AS n FROM approval_request WHERE subject_type = 'gateway_hold' AND status = 'pending'`));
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
    const q = ctx.query(windowSchema.extend({ blocked_only: z.enum(['true', 'false']).default('false'), limit: z.coerce.number().int().min(1).max(500).default(100) }));
    const ids = q.agent_id ? [q.agent_id] : await visibleAgents(ctx, 'telemetry:read');
    const rows = await telemetry().query<any>(`SELECT decision_id, max(ts) AS ts, any(agent_id) AS agent_id, any(agent_slug) AS agent_slug, any(phase) AS phase, any(decision) AS decision,
        argMax(policy, rule_decision != 'allow') AS policy, argMax(rule_id, rule_decision != 'allow') AS rule, argMax(reason, rule_decision != 'allow') AS reason,
        any(model) AS model, any(tool) AS tool, any(latency_us) AS latency_us, any(trace_id) AS trace_id
      FROM (SELECT * FROM guardrail_events WHERE tenant_id = {tenant_id:UUID} AND ts >= now() - toIntervalHour({hours:UInt32}) AND mode = 'enforce'${agentFilter(ids)}
        ${q.blocked_only === 'true' ? "AND decision IN ('deny', 'throttle', 'redact', 'require_approval')" : ''})
      GROUP BY decision_id ORDER BY ts DESC LIMIT {lim:UInt32}`, { tenant_id: ctx.tenantId, hours: q.hours, agent_ids: ids ?? [], lim: q.limit });
    const names = await ctx.tx((db) => many(db, `SELECT agent_id, name FROM agent WHERE agent_id = ANY($1::uuid[])`, [[...new Set(rows.map((x) => x.agent_id))]]));
    const byId = new Map(names.map((x: any) => [x.agent_id, x.name]));
    return { telemetry_available: telemetry().available(), items: rows.map((x) => ({ ...x, agent_name: byId.get(x.agent_id) ?? x.agent_slug, latency_ms: n(x.latency_us) / 1000 })) };
  });

  // Observe summary (S11): runs, success rate, p95 latency, tokens, quality.
  r.route('GET', '/v1/telemetry/summary', 'telemetry:read', async (ctx) => {
    const q = ctx.query(windowSchema);
    const ids = q.agent_id ? [q.agent_id] : await visibleAgents(ctx, 'telemetry:read');
    if (q.agent_id) { const a = await ctx.tx((db) => getAgent(db, q.agent_id!)); assertBuAccess(ctx.p, 'telemetry:read', a.bu_id); }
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
    const ids = q.agent_id ? [q.agent_id] : await visibleAgents(ctx, 'telemetry:read');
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
      const active = await one(db, `SELECT count(*)::int AS n FROM agent WHERE lifecycle_state IN ('Active','Restricted','Approved') AND ${scope}`, params);
      const costed = await one(db, `SELECT count(DISTINCT allocated_agent_id)::int AS n FROM cost_line WHERE charge_period_start > now() - interval '45 days' AND allocated_agent_id IS NOT NULL AND ${scope.replace('agent_id', 'allocated_agent_id')}`, params);
      const hitl = await one(db, `SELECT count(DISTINCT agent_id)::int AS n FROM hitl_record WHERE occurred_at > now() - interval '30 days' AND ${scope}`, params);
      const total = Math.max(active?.n ?? 0, 1);
      const count = (f: string) => rows.filter((r) => n(r[f]) > 0).length;
      return { active_agents: active?.n ?? 0, signals: [
        { signal: 'Traces', agents: count('traces'), share: count('traces') / total },
        { signal: 'Token usage', agents: count('tokens'), share: count('tokens') / total },
        { signal: 'Cost allocation', agents: Math.max(costed?.n ?? 0, count('tokens')), share: Math.min(1, Math.max(costed?.n ?? 0, count('tokens')) / total) },
        { signal: 'Outcome references', agents: count('outcomes'), share: count('outcomes') / total },
        { signal: 'Quality scores', agents: count('quality'), share: count('quality') / total },
        { signal: 'People in the loop', agents: hitl?.n ?? 0, share: (hitl?.n ?? 0) / total }
      ] };
    });
  });

  // Runs list with filters (FR-TEL-06).
  r.route('GET', '/v1/telemetry/runs', 'telemetry:read', async (ctx) => {
    const q = ctx.query(windowSchema.extend({ status: z.enum(['ok', 'error']).optional(), model: z.string().optional(), outcome_ref: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(50) }));
    const ids = q.agent_id ? [q.agent_id] : await visibleAgents(ctx, 'telemetry:read');
    const where = [`tenant_id = {tenant_id:UUID}`, `start_ts >= now() - toIntervalHour({hours:UInt32})`];
    if (q.status) where.push(`status = {status:String}`);
    if (q.model) where.push(`model = {model:String}`);
    if (q.outcome_ref) where.push(`outcome_ref = {outcome_ref:String}`);
    const rows = await telemetry().query<any>(`SELECT run_id, trace_id, agent_id, start_ts, duration_ms, status, error_type, model, total_tokens, cost, tool_calls, outcome_ref, quality_score, sampled
      FROM runs FINAL WHERE ${where.join(' AND ')}${agentFilter(ids)} ORDER BY start_ts DESC LIMIT {limit:UInt32}`,
      { tenant_id: ctx.tenantId, hours: q.hours, agent_ids: ids ?? [], status: q.status ?? '', model: q.model ?? '', outcome_ref: q.outcome_ref ?? '', limit: q.limit });
    return { items: rows };
  });

  // Trace waterfall with link-outs to the source platform (S11).
  r.route('GET', '/v1/telemetry/traces/:traceId', 'telemetry:read', async (ctx) => {
    if (!/^[0-9a-f]{32}$/i.test(ctx.params.traceId)) throw badRequest('trace id must be 32 hex characters');
    const spans = await telemetry().query<any>(`SELECT span_id, parent_span_id, agent_id, name, kind, operation, start_ts, duration_us, status, status_message, provider, model, tool_name,
        input_tokens, output_tokens, cost, attributes, if(content_expires > now(), content_in, '') AS content_in, if(content_expires > now(), content_out, '') AS content_out
      FROM spans WHERE tenant_id = {tenant_id:UUID} AND trace_id = {trace_id:String} ORDER BY start_ts LIMIT 5000`, { tenant_id: ctx.tenantId, trace_id: ctx.params.traceId.toLowerCase() });
    const agentIds = [...new Set(spans.map((s) => s.agent_id))];
    const agents = await ctx.tx((db) => many(db, `SELECT a.agent_id, a.name, a.bu_id, a.platform, pl.platform_agent_id FROM agent a LEFT JOIN platform_link pl ON pl.agent_id = a.agent_id WHERE a.agent_id = ANY($1::uuid[])`, [agentIds]));
    for (const a of agents) assertBuAccess(ctx.p, 'telemetry:read', a.bu_id);
    const t0 = spans.length ? new Date(spans[0].start_ts + 'Z').getTime() : 0;
    const settings = await ctx.tx((db) => one(db, `SELECT settings FROM tenant WHERE tenant_id = $1`, [ctx.tenantId]));
    const linkTemplates: Record<string, string> = settings?.settings?.trace_link_templates ?? {};
    return {
      trace_id: ctx.params.traceId, agents,
      links: agents.filter((a) => linkTemplates[a.platform]).map((a) => ({ platform: a.platform, url: linkTemplates[a.platform].replace('{trace_id}', ctx.params.traceId).replace('{platform_agent_id}', a.platform_agent_id ?? '') })),
      spans: spans.map((s) => ({ ...s, offset_ms: (new Date(s.start_ts + 'Z').getTime() - t0), duration_ms: n(s.duration_us) / 1000 }))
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
