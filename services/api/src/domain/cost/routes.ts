import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { many, one } from '../../db/pool.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { buScope, assertBuAccess } from '../../auth/rbac.js';
import { scopeClause } from '../registry/routes.js';
import { getAgent } from '../registry/service.js';
import { enqueue } from '../../services/jobs.js';
import { telemetry } from '../../services/clickhouse.js';
import { importCostRows, parseFocusCsv, reallocate, type CostRow } from './service.js';
import { daysInMonth, isoDate, monthRange } from '../../lib/time.js';
import { sha256 } from '../../lib/crypto.js';

const businessEvent = z.object({
  system: z.string().min(1).max(100), object: z.string().min(1).max(100), record_id: z.string().min(1).max(200), event_type: z.string().min(1).max(100),
  ts: z.string().datetime({ offset: true }), fields: z.record(z.string(), z.unknown()).default({}), outcome_ref: z.string().max(200).optional(), agent_id: z.string().uuid().optional()
});
const hitlRecord = z.object({
  person_id: z.string().min(1), agent_id: z.string().uuid(), run_id: z.string().optional(), kind: z.enum(['approval', 'correction', 'takeover', 'review']),
  minutes: z.number().min(0).max(24 * 60), rate_key: z.string().optional(), source: z.enum(['timesheet', 'approval_task', 'itsm_worknotes', 'declared', 'api']).default('api'),
  occurred_at: z.string().datetime({ offset: true }), external_id: z.string().optional()
});

export function costRoutes(r: Router) {
  // Business events (outcome evidence) pushed by systems of record or connectors.
  r.route('POST', '/v1/events', 'events:ingest', async (ctx) => {
    const b = ctx.body(z.object({ events: z.array(businessEvent).min(1).max(10_000) }));
    return ctx.tx(async (db) => {
      let accepted = 0;
      for (const e of b.events) {
        const r = await db.query(`INSERT INTO business_event (tenant_id, system, object, record_id, event_type, ts, fields, outcome_ref, linked_agent_id, link_method)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`, [ctx.tenantId, e.system, e.object, e.record_id, e.event_type, e.ts, e.fields, e.outcome_ref ?? e.record_id,
          e.agent_id ?? null, e.agent_id ? 'explicit' : null]);
        accepted += r.rowCount ?? 0;
      }
      return { received: b.events.length, accepted, duplicates: b.events.length - accepted };
    });
  }, { status: 202, bodyLimit: 20 * 1024 * 1024 });

  r.route('POST', '/v1/hitl-records', 'events:ingest', async (ctx) => {
    const b = ctx.body(z.object({ records: z.array(hitlRecord).min(1).max(10_000) }));
    return ctx.tx(async (db) => {
      let accepted = 0;
      for (const h of b.records) {
        // Person ids are pseudonymised before storage (section 12 privacy).
        const r = await db.query(`INSERT INTO hitl_record (tenant_id, person_id_hash, agent_id, run_id, kind, minutes, rate_key, source, occurred_at, external_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`, [ctx.tenantId, sha256(`${ctx.tenantId}:${h.person_id}`), h.agent_id, h.run_id ?? null, h.kind, h.minutes,
          h.rate_key ?? null, h.source, h.occurred_at, h.external_id ?? null]);
        accepted += r.rowCount ?? 0;
      }
      return { received: b.records.length, accepted };
    });
  }, { status: 202, bodyLimit: 20 * 1024 * 1024 });

  // FOCUS CSV upload (text/csv body) or JSON rows.
  r.route('POST', '/v1/costs/imports', 'costs:write', async (ctx) => {
    const ct = String(ctx.req.headers['content-type'] ?? '');
    const q = ctx.query(z.object({ source: z.string().default('focus'), file_name: z.string().optional() }));
    let rows: CostRow[];
    let importSource = q.source;
    if (ct.startsWith('text/csv')) rows = parseFocusCsv(String(ctx.req.body ?? ''), q.source);
    else {
      const b = ctx.body(z.object({ source: z.string(), rows: z.array(z.object({
        account: z.string().optional(), resource_id: z.string().optional(), service: z.string().optional(), usage_type: z.string().optional(), model: z.string().optional(),
        quantity: z.number().finite().optional(), billed_cost: z.number().finite(), effective_cost: z.number().finite().optional(), currency: z.string().length(3),
        charge_period_start: z.string().datetime({ offset: true }), charge_period_end: z.string().datetime({ offset: true }),
        tags: z.record(z.string(), z.string()).default({}), component: z.enum(['model', 'cloud', 'licence']), is_invoice: z.boolean().optional()
      })).min(1).max(50_000) }));
      importSource = b.source;
      rows = b.rows.map((x) => ({ ...x, source: b.source, currency: x.currency.toUpperCase(), effective_cost: x.effective_cost ?? x.billed_cost }));
    }
    if (!rows.length) throw badRequest('No cost rows');
    return ctx.tx((db) => importCostRows(db, ctx.tenantId, rows, { source: importSource, format: ct.startsWith('text/csv') ? 'focus_csv' : 'json', fileName: q.file_name, createdBy: ctx.p.id }));
  }, { status: 201, bodyLimit: 200 * 1024 * 1024 });

  r.route('GET', '/v1/costs/imports', 'costs:read', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT * FROM cost_import ORDER BY created_at DESC LIMIT 100`) })));

  // Licences: per-seat or flat monthly amounts allocated to agents (FR-TEL-04).
  r.route('POST', '/v1/costs/licences', 'costs:write', async (ctx) => {
    const b = ctx.body(z.object({ agent_id: z.string().uuid(), vendor: z.string(), period: z.string().regex(/^\d{4}-\d{2}$/), seats: z.number().min(0).default(1), price_per_seat: z.number().min(0), currency: z.string().length(3) }));
    const m = monthRange(b.period);
    return ctx.tx(async (db) => {
      const a = await getAgent(db, b.agent_id);
      assertBuAccess(ctx.p, 'costs:write', a.bu_id);
      return importCostRows(db, ctx.tenantId, [{ source: 'licence', service: b.vendor, usage_type: 'licence', quantity: b.seats, billed_cost: b.seats * b.price_per_seat, effective_cost: b.seats * b.price_per_seat,
        currency: b.currency.toUpperCase(), charge_period_start: `${m.from}T00:00:00.000Z`, charge_period_end: `${m.to}T23:59:59.999Z`, tags: { [(await import('../../brand.js')).brand.agentTagKey]: a.agent_id }, component: 'licence' }],
        { source: 'licence', format: 'manual', createdBy: ctx.p.id });
    });
  }, { status: 201 });

  r.route('GET', '/v1/costs/allocation-rules', 'costs:read', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT * FROM cost_allocation_rule ORDER BY priority, created_at`) })));
  r.route('POST', '/v1/costs/allocation-rules', 'costs:write', async (ctx) => {
    const b = ctx.body(z.object({ priority: z.number().int().default(100), match: z.object({ tag_key: z.string().optional(), tag_value: z.string().optional(), resource_prefix: z.string().optional(), service: z.string().optional(), account: z.string().optional(), model: z.string().optional() })
      .refine((m) => Object.values(m).some(Boolean), 'match needs at least one condition'), agent_id: z.string().uuid().optional(), bu_id: z.string().uuid().optional(), component: z.enum(['model', 'cloud', 'licence']).optional() }));
    if (b.bu_id) assertBuAccess(ctx.p, 'costs:write', b.bu_id);
    return ctx.tx(async (db) => {
      if (b.agent_id) {
        const a = await getAgent(db, b.agent_id);
        assertBuAccess(ctx.p, 'costs:write', a.bu_id);
      }
      const rule = await one(db, `INSERT INTO cost_allocation_rule (tenant_id, priority, match, agent_id, bu_id, component) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [ctx.tenantId, b.priority, b.match, b.agent_id ?? null, b.bu_id ?? null, b.component ?? null]);
      await enqueue(db, ctx.tenantId, 'costs.reallocate', {}, { dedupeKey: `realloc:${ctx.tenantId}` });
      return rule;
    });
  }, { status: 201 });
  r.route('DELETE', '/v1/costs/allocation-rules/:id', 'costs:write', async (ctx) => ctx.tx(async (db) => {
    const r = await db.query(`UPDATE cost_allocation_rule SET active = false WHERE rule_id = $1 AND active = true`, [ctx.params.id]);
    if (!r.rowCount) throw notFound('Allocation rule');
    await enqueue(db, ctx.tenantId, 'costs.reallocate', {}, { dedupeKey: `realloc:${ctx.tenantId}` });
  }));
  r.route('POST', '/v1/costs/reallocate', 'costs:write', async (ctx) => ctx.tx((db) => reallocate(db)));

  // Cost explorer (S12).
  r.route('GET', '/v1/costs/summary', 'costs:read', async (ctx) => {
    const q = ctx.query(z.object({ period: z.string().regex(/^\d{4}-\d{2}$/).default(isoDate(new Date()).slice(0, 7)) }));
    const m = monthRange(q.period);
    const buList = buScope(ctx.p, 'costs:read');
    const params: unknown[] = [m.from, m.to];
    const scope = scopeClause(buList, params);
    const lineParams: unknown[] = [m.from, m.to];
    const lineScope = buList === null ? 'TRUE' : `(allocated_bu_id = ANY($${lineParams.push(buList)}::uuid[]) OR allocated_agent_id IS NULL)`;
    const buParams: unknown[] = [];
    const buWhere = scopeClause(buList, buParams, 'bu_id');
    return ctx.tx(async (db) => {
      const tot = await one(db, `SELECT round(sum(s.cost_total), 2) AS spend, round(sum(s.benefit), 2) AS benefit, sum(s.volume) AS volume, max(s.period_date) AS through
        FROM value_snapshot s JOIN agent a ON a.agent_id = s.agent_id WHERE s.period_date BETWEEN $1 AND $2 AND ${scope}`, params);
      const byComp = await many(db, `SELECT key AS component, round(sum(value::numeric), 2) AS amount FROM value_snapshot s JOIN agent a ON a.agent_id = s.agent_id, jsonb_each_text(s.cost_by_component)
        WHERE s.period_date BETWEEN $1 AND $2 AND ${scope} GROUP BY key ORDER BY amount DESC`, params);
      const lines = await one(db, `SELECT round(sum(effective_cost), 2) AS total, round(sum(effective_cost) FILTER (WHERE allocated_agent_id IS NOT NULL), 2) AS allocated
        FROM cost_line WHERE charge_period_start >= $1::date AND charge_period_start < ($2::date + 1) AND ${lineScope}`, lineParams);
      const caps = await one(db, `SELECT count(*) FILTER (WHERE cost_cap_monthly IS NOT NULL)::int AS with_cap,
          count(*) FILTER (WHERE cost_cap_monthly IS NOT NULL AND mtd >= cost_cap_monthly * 0.8)::int AS near_cap,
          count(*) FILTER (WHERE cost_cap_monthly IS NOT NULL AND mtd >= cost_cap_monthly)::int AS over_cap
        FROM (SELECT c.cost_cap_monthly, coalesce((SELECT sum(cost_total) FROM value_snapshot s WHERE s.agent_id = c.agent_id AND s.period_date BETWEEN $1 AND $2), 0) AS mtd
              FROM intent_contract c JOIN agent a ON a.agent_id = c.agent_id WHERE c.status = 'approved' AND ${scope}) x`, params);
      const dim = daysInMonth(q.period);
      const elapsed = tot?.through ? Number(String(tot.through).slice(8, 10)) : 0;
      const spend = Number(tot?.spend ?? 0);
      const budget = await one(db, `SELECT sum(budget_monthly) AS b FROM business_unit WHERE ${buWhere}`, buParams);
      return {
        period: q.period, spend_mtd: spend, forecast_month: elapsed ? Math.round((spend / elapsed) * dim * 100) / 100 : 0, budget_monthly: budget?.b === null ? null : Number(budget?.b),
        allocated_share: Number(lines?.total ?? 0) ? Number(lines.allocated ?? 0) / Number(lines.total) : null, unallocated_amount: Math.round((Number(lines?.total ?? 0) - Number(lines?.allocated ?? 0)) * 100) / 100,
        cost_per_outcome: Number(tot?.volume ?? 0) ? Math.round((spend / Number(tot.volume)) * 100) / 100 : null, outcomes: Number(tot?.volume ?? 0),
        by_component: byComp.map((c) => ({ component: c.component, amount: Number(c.amount) })), caps
      };
    });
  });

  r.route('GET', '/v1/costs/by-platform', 'costs:read', async (ctx) => {
    const q = ctx.query(z.object({ period: z.string().regex(/^\d{4}-\d{2}$/).default(isoDate(new Date()).slice(0, 7)) }));
    const m = monthRange(q.period);
    const buList = buScope(ctx.p, 'costs:read');
    const params: unknown[] = [m.from, m.to];
    const scope = scopeClause(buList, params);
    const scopedAgentIds = buList === null ? null : await ctx.tx((db) => many(db, `SELECT agent_id FROM agent WHERE bu_id = ANY($1::uuid[])`, [buList]).then((rs) => rs.map((x: any) => x.agent_id as string)));
    // Reconciliation (FR-TEL-04): metered model cost vs invoice lines, flag > 3 % difference.
    const metered = await telemetry().query<{ provider: string; cost: number }>(
      `SELECT provider, sum(cost) AS cost FROM runs FINAL WHERE tenant_id = {tenant_id:UUID}
       AND toDate(start_ts) BETWEEN toDate({from:String}) AND toDate({to:String})${scopedAgentIds === null ? '' : ' AND has({agent_ids:Array(UUID)}, agent_id)'} GROUP BY provider`,
      { tenant_id: ctx.tenantId, from: m.from, to: m.to, agent_ids: scopedAgentIds ?? [] }).catch(() => []);
    return ctx.tx(async (db) => {
      const rows = await many(db, `SELECT a.platform, round(sum(s.cost_total), 2) AS cost, round(sum(s.net_value), 2) AS net_value, count(DISTINCT a.agent_id)::int AS agents
        FROM value_snapshot s JOIN agent a ON a.agent_id = s.agent_id WHERE s.period_date BETWEEN $1 AND $2 AND ${scope} GROUP BY a.platform ORDER BY cost DESC`, params);
      const invParams: unknown[] = [m.from, m.to];
      const invScope = buList === null ? 'TRUE' : `allocated_bu_id = ANY($${invParams.push(buList)}::uuid[])`;
      const invoices = await many(db, `SELECT coalesce(service, source) AS provider, round(sum(effective_cost), 2) AS invoiced FROM cost_line WHERE component = 'model'
        AND charge_period_start >= $1::date AND charge_period_start < ($2::date + 1) AND ${invScope} GROUP BY 1`, invParams);
      const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const reconciliation = invoices.map((i) => {
        const invTokens = norm(String(i.provider)).split(' ').filter(Boolean);
        const met = metered.filter((x) => {
          const p = norm(String(x.provider ?? ''));
          if (!p) return false;
          return norm(String(i.provider)) === p || invTokens.includes(p);
        }).reduce((s, x) => s + Number(x.cost), 0);
        const diff = Number(i.invoiced) ? (met - Number(i.invoiced)) / Number(i.invoiced) : 0;
        return { provider: i.provider, invoiced: Number(i.invoiced), metered: Math.round(met * 100) / 100, difference: Math.round(diff * 10000) / 10000, flagged: Math.abs(diff) > 0.03 };
      });
      return { period: q.period, items: rows, reconciliation };
    });
  });

  r.route('GET', '/v1/costs/agents', 'costs:read', async (ctx) => {
    const q = ctx.query(z.object({ period: z.string().regex(/^\d{4}-\d{2}$/).default(isoDate(new Date()).slice(0, 7)), limit: z.coerce.number().int().min(1).max(500).default(50) }));
    const m = monthRange(q.period);
    const params: unknown[] = [m.from, m.to];
    const scope = scopeClause(buScope(ctx.p, 'costs:read'), params);
    return ctx.tx(async (db) => ({ items: await many(db, `SELECT a.agent_id, a.name, a.platform, round(sum(s.cost_total), 2) AS cost, s2.cost_by_component, c.cost_cap_monthly,
        CASE WHEN sum(s.volume) > 0 THEN round(sum(s.cost_total) / sum(s.volume), 4) END AS cost_per_outcome
      FROM value_snapshot s JOIN agent a ON a.agent_id = s.agent_id LEFT JOIN intent_contract c ON c.agent_id = a.agent_id AND c.status = 'approved'
      LEFT JOIN LATERAL (SELECT jsonb_object_agg(key, total) AS cost_by_component FROM (SELECT key, round(sum(value::numeric), 2) AS total FROM value_snapshot v, jsonb_each_text(v.cost_by_component)
        WHERE v.agent_id = a.agent_id AND v.period_date BETWEEN $1 AND $2 GROUP BY key) t) s2 ON true
      WHERE s.period_date BETWEEN $1 AND $2 AND ${scope} GROUP BY a.agent_id, a.name, a.platform, s2.cost_by_component, c.cost_cap_monthly ORDER BY cost DESC LIMIT ${q.limit}`, params) }));
  });

  r.route('GET', '/v1/costs/budgets', 'costs:read', async (ctx) => {
    const period = isoDate(new Date()).slice(0, 7);
    const m = monthRange(period);
    const params: unknown[] = [m.from, m.to];
    const scope = scopeClause(buScope(ctx.p, 'costs:read'), params, 'bu.bu_id');
    return ctx.tx(async (db) => ({ period, items: await many(db, `SELECT bu.bu_id, bu.name, bu.budget_monthly, round(coalesce(sum(s.cost_total), 0), 2) AS spend_mtd
      FROM business_unit bu LEFT JOIN agent a ON a.bu_id = bu.bu_id LEFT JOIN value_snapshot s ON s.agent_id = a.agent_id AND s.period_date BETWEEN $1 AND $2
      WHERE ${scope}
      GROUP BY bu.bu_id ORDER BY bu.name`, params) }));
  });
  r.route('PUT', '/v1/costs/budgets/:buId', 'costs:write', async (ctx) => {
    const b = ctx.body(z.object({ budget_monthly: z.number().min(0) }));
    assertBuAccess(ctx.p, 'costs:write', ctx.params.buId);
    return ctx.tx(async (db) => {
      const bu = await one(db, `UPDATE business_unit SET budget_monthly = $2 WHERE bu_id = $1 RETURNING *`, [ctx.params.buId, b.budget_monthly]);
      if (!bu) throw notFound('Business unit');
      return bu;
    });
  });

  r.route('GET', '/v1/costs/lines', 'costs:read', async (ctx) => {
    const q = ctx.query(z.object({ unallocated: z.enum(['true', 'false', '1', '0']).optional(), agent_id: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }));
    const buList = buScope(ctx.p, 'costs:read');
    return ctx.tx(async (db) => {
      if (q.agent_id) {
        const a = await getAgent(db, q.agent_id);
        assertBuAccess(ctx.p, 'costs:read', a.bu_id);
      }
      const params: unknown[] = [];
      const where: string[] = [];
      if (buList !== null) where.push(`(allocated_bu_id = ANY($${params.push(buList)}::uuid[]) OR allocated_agent_id IS NULL)`);
      else where.push('true');
      if (q.unallocated === 'true' || q.unallocated === '1') where.push('allocated_agent_id IS NULL');
      else if (q.unallocated === 'false' || q.unallocated === '0') where.push('allocated_agent_id IS NOT NULL');
      if (q.agent_id) where.push(`allocated_agent_id = $${params.push(q.agent_id)}`);
      return { items: await many(db, `SELECT * FROM cost_line WHERE ${where.join(' AND ')} ORDER BY charge_period_start DESC LIMIT ${q.limit}`, params) };
    });
  });
}
