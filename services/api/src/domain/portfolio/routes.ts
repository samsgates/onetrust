import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { many, one } from '../../db/pool.js';
import { notFound } from '../../lib/errors.js';
import { assertBuAccess, buScope } from '../../auth/rbac.js';
import { csvCell } from '../../lib/csv.js';
import { scopeClause } from '../registry/routes.js';
import { intelligence } from '../../services/intelligence.js';
import { isoDate, monthRange } from '../../lib/time.js';
import { raiseFinding } from '../change/findings.js';

const waveSchema = z.object({
  name: z.string().min(2).max(200), description: z.string().max(2000).default(''), grouping: z.record(z.string(), z.unknown()).default({}),
  planned_start: z.string().date().nullable().optional(), intake_due: z.string().date().nullable().optional(), monitor_start: z.string().date().nullable().optional(), review_date: z.string().date().nullable().optional(),
  status: z.enum(['planned', 'intake', 'live', 'done', 'cancelled']).optional()
});

/** Quadrant labels (S14): value vs risk. */
export function quadrant(netValueMonthly: number, riskScore: number, riskThreshold = 50): 'Scale' | 'Govern closely' | 'Fix or retire' | 'Retire candidates' {
  if (netValueMonthly > 0) return riskScore < riskThreshold ? 'Scale' : 'Govern closely';
  return riskScore < riskThreshold ? 'Fix or retire' : 'Retire candidates';
}

export function portfolioRoutes(r: Router) {
  // Waves and onboarding cohorts (FR-PRT-01, FR-INTK-09).
  r.route('GET', '/v1/waves', 'portfolio:read', async (ctx) => ctx.tx(async (db) => {
    const params: unknown[] = [];
    const scope = scopeClause(buScope(ctx.p, 'portfolio:read'), params);
    return {
      items: await many(db, `SELECT w.*, count(a.agent_id)::int AS members,
          count(*) FILTER (WHERE a.lifecycle_state IN ('Approved','Active','Restricted'))::int AS live,
          count(*) FILTER (WHERE a.lifecycle_state IN ('Registered'))::int AS registered,
          count(*) FILTER (WHERE a.lifecycle_state IN ('Discovered','Intake'))::int AS in_intake,
          count(*) FILTER (WHERE c.contract_id IS NOT NULL)::int AS with_contract
        FROM wave w LEFT JOIN wave_member m ON m.wave_id = w.wave_id LEFT JOIN agent a ON a.agent_id = m.agent_id AND ${scope}
        LEFT JOIN intent_contract c ON c.agent_id = a.agent_id AND c.status = 'approved'
        GROUP BY w.wave_id ORDER BY w.planned_start NULLS LAST, w.created_at`, params)
    };
  }));
  r.route('POST', '/v1/waves', 'portfolio:write', async (ctx) => {
    const b = ctx.body(waveSchema);
    return ctx.tx((db) => one(db, `INSERT INTO wave (tenant_id, name, description, grouping, planned_start, intake_due, monitor_start, review_date, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,coalesce($9,'planned')) RETURNING *`,
      [ctx.tenantId, b.name, b.description, b.grouping, b.planned_start ?? null, b.intake_due ?? null, b.monitor_start ?? null, b.review_date ?? null, b.status ?? null]));
  }, { status: 201 });
  r.route('GET', '/v1/waves/:id', 'portfolio:read', async (ctx) => ctx.tx(async (db) => {
    const w = await one(db, `SELECT * FROM wave WHERE wave_id = $1`, [ctx.params.id]);
    if (!w) throw notFound('Wave');
    const m = monthRange(isoDate(new Date()).slice(0, 7));
    const params: unknown[] = [w.wave_id, m.from, m.to];
    const scope = scopeClause(buScope(ctx.p, 'portfolio:read'), params);
    w.members = await many(db, `SELECT a.agent_id, a.name, a.platform, a.lifecycle_state, a.integration_depth, a.risk_tier, (c.contract_id IS NOT NULL) AS has_contract,
        coalesce((SELECT sum(net_value) FROM value_snapshot s WHERE s.agent_id = a.agent_id AND s.period_date BETWEEN $2 AND $3), 0) AS net_value_mtd
      FROM wave_member wm JOIN agent a ON a.agent_id = wm.agent_id LEFT JOIN intent_contract c ON c.agent_id = a.agent_id AND c.status = 'approved' WHERE wm.wave_id = $1 AND ${scope} ORDER BY a.name`, params);
    const iParams: unknown[] = [w.wave_id];
    const iScope = scopeClause(buScope(ctx.p, 'portfolio:read'), iParams, 'i.bu_id');
    w.intake = await many(db, `SELECT i.stage, count(*)::int AS n FROM intake_item i WHERE i.cohort_id = $1 AND (${iScope} OR i.bu_id IS NULL) GROUP BY i.stage`, iParams);
    return w;
  }));
  r.route('PATCH', '/v1/waves/:id', 'portfolio:write', async (ctx) => {
    const b = ctx.body(waveSchema.partial());
    return ctx.tx(async (db) => {
      const w = await one(db, `UPDATE wave SET name = coalesce($2, name), description = coalesce($3, description), grouping = coalesce($4, grouping), planned_start = coalesce($5, planned_start),
        intake_due = coalesce($6, intake_due), monitor_start = coalesce($7, monitor_start), review_date = coalesce($8, review_date), status = coalesce($9, status) WHERE wave_id = $1 RETURNING *`,
        [ctx.params.id, b.name ?? null, b.description ?? null, b.grouping ?? null, b.planned_start ?? null, b.intake_due ?? null, b.monitor_start ?? null, b.review_date ?? null, b.status ?? null]);
      if (!w) throw notFound('Wave');
      return w;
    });
  });
  r.route('PUT', '/v1/waves/:id/members', 'portfolio:write', async (ctx) => {
    const b = ctx.body(z.object({ add: z.array(z.string().uuid()).max(5000).default([]), remove: z.array(z.string().uuid()).max(5000).default([]) }));
    return ctx.tx(async (db) => {
      const w = await one(db, `SELECT wave_id FROM wave WHERE wave_id = $1`, [ctx.params.id]);
      if (!w) throw notFound('Wave');
      const allIds = [...new Set([...b.add, ...b.remove])];
      if (allIds.length) {
        const agents = await many(db, `SELECT agent_id, bu_id FROM agent WHERE agent_id = ANY($1::uuid[])`, [allIds]);
        for (const a of agents) assertBuAccess(ctx.p, 'portfolio:write', a.bu_id);
      }
      for (const id of b.add) await db.query(`INSERT INTO wave_member (wave_id, agent_id, tenant_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [ctx.params.id, id, ctx.tenantId]);
      if (b.remove.length) await db.query(`DELETE FROM wave_member WHERE wave_id = $1 AND agent_id = ANY($2::uuid[])`, [ctx.params.id, b.remove]);
      return one(db, `SELECT count(*)::int AS members FROM wave_member WHERE wave_id = $1`, [ctx.params.id]);
    });
  });

  // Value vs risk matrix (FR-PRT-02).
  r.route('GET', '/v1/portfolio/matrix', 'portfolio:read', async (ctx) => {
    const q = ctx.query(z.object({ platform: z.string().optional(), bu_id: z.string().uuid().optional(), tier: z.coerce.number().int().min(1).max(4).optional(), risk_threshold: z.coerce.number().default(50) }));
    const params: unknown[] = [];
    const where = [`a.lifecycle_state NOT IN ('Retired','Discovered')`, scopeClause(buScope(ctx.p, 'portfolio:read'), params)];
    if (q.platform) where.push(`a.platform = $${params.push(q.platform)}`);
    if (q.bu_id) where.push(`a.bu_id = $${params.push(q.bu_id)}`);
    if (q.tier) where.push(`a.risk_tier = $${params.push(q.tier)}`);
    return ctx.tx(async (db) => {
      const rows = await many(db, `SELECT a.agent_id, a.name, a.platform, a.risk_tier, a.risk_score, a.lifecycle_state, bu.name AS business_unit,
          coalesce((SELECT sum(net_value) FROM value_snapshot s WHERE s.agent_id = a.agent_id AND s.period_date > now() - interval '30 days'), 0) AS net_value_monthly,
          coalesce((SELECT sum(cost_total) FROM value_snapshot s WHERE s.agent_id = a.agent_id AND s.period_date > now() - interval '30 days'), 0) AS cost_monthly,
          EXISTS (SELECT 1 FROM intent_contract c WHERE c.agent_id = a.agent_id AND c.status = 'approved') AS has_contract
        FROM agent a LEFT JOIN business_unit bu ON bu.bu_id = a.bu_id WHERE ${where.join(' AND ')}`, params);
      const items = rows.map((r) => ({ ...r, net_value_monthly: Number(r.net_value_monthly), cost_monthly: Number(r.cost_monthly), risk_score: Number(r.risk_score), quadrant: quadrant(Number(r.net_value_monthly), Number(r.risk_score), q.risk_threshold) }));
      const quadrants = ['Scale', 'Govern closely', 'Fix or retire', 'Retire candidates'].map((name) => ({ name, agents: items.filter((i) => i.quadrant === name).length, net_value: Math.round(items.filter((i) => i.quadrant === name).reduce((s, i) => s + i.net_value_monthly, 0)) }));
      return { items, quadrants, risk_threshold: q.risk_threshold };
    });
  });

  // Monthly chargeback by business unit (FR-PRT-05).
  r.route('GET', '/v1/portfolio/chargeback', 'portfolio:read', async (ctx) => {
    const q = ctx.query(z.object({ period: z.string().regex(/^\d{4}-\d{2}$/).default(isoDate(new Date()).slice(0, 7)), format: z.enum(['json', 'csv']).default('json') }));
    const m = monthRange(q.period);
    const params: unknown[] = [m.from, m.to];
    const scope = scopeClause(buScope(ctx.p, 'portfolio:read'), params);
    const rows = await ctx.tx((db) => many(db, `SELECT coalesce(bu.name, 'Unassigned') AS business_unit, coalesce(bu.cost_centre, '') AS cost_centre, count(DISTINCT a.agent_id)::int AS agents,
        round(coalesce(sum(s.cost_total), 0), 2) AS cost, round(coalesce(sum(s.benefit), 0), 2) AS benefit, round(coalesce(sum(s.net_value), 0), 2) AS net_value,
        round(coalesce(sum(coalesce((s.cost_by_component->>'model')::numeric, 0)), 0), 2) AS model, round(coalesce(sum(coalesce((s.cost_by_component->>'cloud')::numeric, 0)), 0), 2) AS cloud,
        round(coalesce(sum(coalesce((s.cost_by_component->>'licence')::numeric, 0)), 0), 2) AS licence, round(coalesce(sum(coalesce((s.cost_by_component->>'hitl')::numeric, 0)), 0), 2) AS hitl,
        round(coalesce(sum(coalesce((s.cost_by_component->>'platform')::numeric, 0)), 0), 2) AS platform, round(coalesce(sum(coalesce((s.cost_by_component->>'build')::numeric, 0)), 0), 2) AS build
      FROM value_snapshot s JOIN agent a ON a.agent_id = s.agent_id LEFT JOIN business_unit bu ON bu.bu_id = a.bu_id
      WHERE s.period_date BETWEEN $1 AND $2 AND ${scope} GROUP BY 1, 2 ORDER BY cost DESC NULLS LAST`, params));
    if (q.format === 'json') return { period: q.period, items: rows };
    const cols = ['business_unit', 'cost_centre', 'agents', 'cost', 'model', 'cloud', 'licence', 'hitl', 'platform', 'build', 'benefit', 'net_value'];
    ctx.reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="chargeback-${q.period}.csv"`);
    return [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell((r as any)[c])).join(','))].join('\n');
  });

  // Duplicate clusters (FR-PRT-03), computed by the intelligence service; raises duplicate findings.
  r.route('POST', '/v1/portfolio/duplicates', 'portfolio:write', async (ctx) => {
    const b = ctx.body(z.object({ threshold: z.number().min(0.5).max(1).default(0.9) }));
    const params: unknown[] = [];
    const scope = scopeClause(buScope(ctx.p, 'portfolio:write'), params);
    const agents = await ctx.tx((db) => many(db, `SELECT a.agent_id AS id, a.name, a.purpose, a.description, a.tools FROM agent a WHERE a.lifecycle_state NOT IN ('Retired') AND ${scope}`, params));
    const out = await intelligence().duplicates(agents, b.threshold);
    return ctx.tx(async (db) => {
      for (const c of out.clusters) {
        await raiseFinding(db, ctx.tenantId, { agent_id: c.agent_ids[0], type: 'duplicate', severity: 'medium', title: `${c.agent_ids.length} agents look like duplicates`,
          detail: `Similarity ${c.similarity.toFixed(2)} across purpose and tools. Consolidate onto the best performer.`, metrics: { cluster: c.agent_ids, similarity: c.similarity }, dedupe: `duplicate:${[...c.agent_ids].sort().join(',')}` });
      }
      const names = new Map(agents.map((a) => [a.id, a.name]));
      return { clusters: out.clusters.map((c) => ({ ...c, agents: c.agent_ids.map((id) => ({ agent_id: id, name: names.get(id) })) })) };
    });
  });
  r.route('GET', '/v1/portfolio/duplicates', 'portfolio:read', async (ctx) => ctx.tx(async (db) => {
    const params: unknown[] = [];
    const scope = scopeClause(buScope(ctx.p, 'portfolio:read'), params);
    return {
      items: await many(db, `SELECT f.finding_id, f.metrics, f.detected_at, f.status,
          (SELECT jsonb_agg(jsonb_build_object('agent_id', a.agent_id, 'name', a.name, 'platform', a.platform)) FROM agent a WHERE a.agent_id::text IN (SELECT jsonb_array_elements_text(f.metrics->'cluster')) AND ${scope}) AS agents
        FROM finding f LEFT JOIN agent a ON a.agent_id = f.agent_id
        WHERE f.type = 'duplicate' AND f.status IN ('open','acknowledged') AND (f.agent_id IS NULL OR ${scope}) ORDER BY f.detected_at DESC`, params)
    };
  }));

  // Three-month forecast of cost and value with prediction intervals (FR-PRT-04).
  r.route('GET', '/v1/portfolio/forecast', 'portfolio:read', async (ctx) => {
    const params: unknown[] = [];
    const scope = scopeClause(buScope(ctx.p, 'portfolio:read'), params);
    const hist = await ctx.tx((db) => many(db, `SELECT to_char(date_trunc('month', s.period_date), 'YYYY-MM') AS period, round(sum(s.cost_total), 2) AS cost, round(sum(s.net_value), 2) AS net_value, round(sum(s.benefit), 2) AS benefit
      FROM value_snapshot s JOIN agent a ON a.agent_id = s.agent_id WHERE s.period_date >= date_trunc('month', now() AT TIME ZONE 'UTC') - interval '18 months' AND s.period_date < date_trunc('month', now() AT TIME ZONE 'UTC') AND ${scope} GROUP BY 1 ORDER BY 1`, params));
    if (hist.length < 3) return { history: hist, cost: [], net_value: [], note: 'At least three closed months are needed for a forecast' };
    const [cost, nv] = await Promise.all([
      intelligence().forecast(hist.map((h) => ({ period: h.period, value: Number(h.cost) })), 3),
      intelligence().forecast(hist.map((h) => ({ period: h.period, value: Number(h.net_value) })), 3)
    ]);
    return { history: hist, cost: cost.points, net_value: nv.points, method: cost.method };
  });
}
