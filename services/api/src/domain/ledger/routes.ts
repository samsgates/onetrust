import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { one, many, type Db } from '../../db/pool.js';
import { badRequest, conflict, forbidden, guardFailed, notFound } from '../../lib/errors.js';
import { assertBuAccess, buScope, requirePerm } from '../../auth/rbac.js';
import { enqueue } from '../../services/jobs.js';
import { emit } from '../../services/outbox.js';
import { requestApproval, onApprovalDecided } from '../../services/approvals.js';
import { audit } from '../../services/audit.js';
import { getAgent } from '../registry/service.js';
import { scopeClause } from '../registry/routes.js';
import { closePeriod, computeContractRange, refreshSnapshot } from './service.js';
import { csvCell } from '../../lib/csv.js';
import { monthRange, isoDate, daysInMonth } from '../../lib/time.js';
import { telemetry } from '../../services/clickhouse.js';

const money = z.object({ amount: z.number().min(0), currency: z.string().length(3) });
const kpiSchema = z.object({
  template: z.string().optional(), name: z.string().optional(), unit: z.string().optional(), direction: z.enum(['increase', 'decrease']).optional(),
  evidence_source: z.string().optional(), evidence_source_id: z.string().uuid().optional(), join_key: z.string().optional(),
  unit_value: money.optional(), attribution_coefficient: z.number().min(0).max(1).optional(), baseline_quantity: z.number().optional(),
  modelled_factor: z.number().min(0).optional(), min: z.number().optional(), max: z.number().optional()
});
export const contractSchema = z.object({
  outcome_statement: z.string().min(10).max(2000),
  primary_kpi: kpiSchema,
  secondary_kpis: z.array(kpiSchema).max(5).default([]),
  guard_kpis: z.array(kpiSchema).max(10).default([]),
  baseline: z.object({ value: z.number(), period: z.string().regex(/^\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2}$/) }),
  target: z.object({ net_value_monthly: z.number(), value: z.number().optional(), date: z.string().date() }),
  cost_cap_monthly: z.number().min(0).nullable().optional(),
  currency: z.string().length(3).optional(),
  cost_components: z.array(z.enum(['model', 'cloud', 'licence', 'hitl', 'platform', 'build'])).min(1).default(['model', 'cloud', 'licence', 'hitl', 'platform', 'build']),
  hitl: z.object({ source: z.string(), declared_fte: z.number().min(0).optional(), monthly_cost_per_fte: z.number().min(0).optional(), loaded_rate_ref: z.string().optional(), rate_key: z.string().optional() }).default({ source: 'time_records' }),
  build_cost: z.number().min(0).default(0),
  build_life_months: z.number().int().min(1).max(120).default(24),
  attribution_method: z.enum(['direct', 'baseline', 'holdout', 'modelled']),
  review_cadence: z.string().regex(/^P\d+D$/).default('P30D'),
  owner_id: z.string().uuid().optional(),
  finance_approver_id: z.string().uuid().optional()
});

async function resolveEvidenceSource(db: Db, tenantId: string, k: z.infer<typeof kpiSchema>, template: any): Promise<string | null> {
  if (k.evidence_source_id) return k.evidence_source_id;
  if (!k.evidence_source && !template) return null;
  // "conn.servicenow.prod:incident" or "servicenow:incident"
  const [conn, object] = (k.evidence_source ?? `${template.evidence_system}:${template.evidence_object}`).split(':');
  const system = template?.evidence_system ?? conn.replace(/^conn\./, '').split('.')[0];
  const name = `${k.evidence_source ?? `${template.evidence_system}:${template.evidence_object}`}${template ? `#${template.template_id}` : ''}`;
  const connector = await one(db, `SELECT connector_id FROM connector WHERE name = $1 OR kind = $2 ORDER BY name = $1 DESC LIMIT 1`, [conn, system]);
  const src = await one(db, `INSERT INTO evidence_source (tenant_id, name, connector_id, system, object, filter, join_key) VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (tenant_id, name) DO UPDATE SET connector_id = coalesce(EXCLUDED.connector_id, evidence_source.connector_id) RETURNING evidence_source_id`,
    [tenantId, name, connector?.connector_id ?? null, system, object ?? template?.evidence_object, template?.default_filter ?? {}, k.join_key === 'linked_agent' ? 'linked_agent' : 'outcome_ref']);
  return src.evidence_source_id;
}

async function insertKpi(db: Db, tenantId: string, contractId: string, role: 'primary' | 'secondary' | 'guard', k: z.infer<typeof kpiSchema>, currency: string) {
  const tpl = k.template ? await one(db, `SELECT * FROM kpi_template WHERE template_id = $1`, [k.template]) : null;
  if (k.template && !tpl && role !== 'guard') throw badRequest(`Unknown KPI template ${k.template}`);
  const name = k.name ?? tpl?.name ?? k.template ?? 'KPI';
  if (role !== 'guard' && !k.unit_value) throw badRequest(`${name}: unit_value is required for primary and secondary KPIs`);
  const esId = role === 'guard' && !k.evidence_source && !k.evidence_source_id ? null : await resolveEvidenceSource(db, tenantId, k, tpl);
  return one(db, `INSERT INTO kpi_definition (tenant_id, contract_id, template_id, role, name, unit, direction, formula, evidence_source_id, unit_value, unit_value_currency,
      attribution_coefficient, baseline_quantity, guard_min, guard_max, modelled_factor)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`, [tenantId, contractId, tpl?.template_id ?? null, role, name, k.unit ?? tpl?.unit ?? 'count',
    k.direction ?? tpl?.direction ?? 'increase', tpl?.formula_sql ?? null, esId, k.unit_value?.amount ?? null, (k.unit_value?.currency ?? currency).toUpperCase(),
    k.attribution_coefficient ?? null, k.baseline_quantity ?? null, k.min ?? null, k.max ?? null, k.modelled_factor ?? null]);
}

async function getContract(db: Db, id: string) {
  const c = await one(db, `SELECT c.*, a.name AS agent_name, a.bu_id, a.risk_tier FROM intent_contract c JOIN agent a ON a.agent_id = c.agent_id WHERE c.contract_id = $1`, [id]);
  if (!c) throw notFound('Contract');
  c.kpis = await many(db, `SELECT k.*, e.name AS evidence_source_name, e.system, e.object FROM kpi_definition k LEFT JOIN evidence_source e ON e.evidence_source_id = k.evidence_source_id WHERE k.contract_id = $1 ORDER BY k.role, k.name`, [id]);
  return c;
}

/** Live preview of the value formula with last month's volume (S06). */
async function preview(db: Db, c: any) {
  const last = await one(db, `SELECT sum(volume) AS volume, sum(cost_total) AS cost FROM value_snapshot WHERE agent_id = $1 AND period_date >= date_trunc('month', (now() AT TIME ZONE 'UTC') - interval '1 month')::date AND period_date < date_trunc('month', now() AT TIME ZONE 'UTC')::date`, [c.agent_id]);
  const primary = c.kpis.find((k: any) => k.role === 'primary');
  const coeff = primary?.attribution_coefficient ?? (c.attribution_method === 'direct' ? 1 : 1);
  const benefit = Number(last?.volume ?? 0) * Number(primary?.unit_value ?? 0) * coeff;
  const amort = Number(c.build_cost) / c.build_life_months;
  return {
    formula: `net value = ${primary?.unit ?? 'units'} × ${c.currency} ${Number(primary?.unit_value ?? 0).toFixed(2)} × ${coeff} − ${c.cost_components.join(' − ')}${Number(c.build_cost) ? ` (build ÷ ${c.build_life_months})` : ''}`,
    last_month_volume: Number(last?.volume ?? 0), estimated_benefit: Math.round(benefit * 100) / 100,
    last_month_cost: Number(last?.cost ?? 0), build_amortisation_monthly: Math.round(amort * 100) / 100,
    estimated_net_value: Math.round((benefit - Number(last?.cost ?? 0)) * 100) / 100, target_net_value_monthly: Number(c.target_net_value_monthly)
  };
}

onApprovalDecided('contract', async (db, tenantId, req, actor) => {
  const c = await one(db, `SELECT * FROM intent_contract WHERE contract_id = $1`, [req.subject_id]);
  if (!c || c.status !== 'in_review') return;
  if (req.status !== 'approved') {
    await db.query(`UPDATE intent_contract SET status = 'rejected', rejection_reason = $2 WHERE contract_id = $1`, [c.contract_id, `Approval ${req.status}`]);
    return;
  }
  await db.query(`UPDATE intent_contract SET status = 'superseded' WHERE agent_id = $1 AND status = 'approved'`, [c.agent_id]);
  await db.query(`UPDATE intent_contract SET status = 'approved', approved_at = now() WHERE contract_id = $1`, [c.contract_id]);
  const financeStep = await one(db, `SELECT decided_by FROM approval_step WHERE request_id = $1 AND approver_role = 'finops_analyst' AND decision = 'approved'`, [req.request_id]);
  await db.query(`UPDATE kpi_definition SET unit_value_approver_id = $2 WHERE contract_id = $1 AND unit_value IS NOT NULL`, [c.contract_id, financeStep?.decided_by ?? null]);
  await audit(db, tenantId, actor, { action: 'contract.approved', subjectType: 'contract', subjectId: c.contract_id, payload: { agent_id: c.agent_id, version: c.version } });
  await emit(db, tenantId, 'contract.approved', `contracts/${c.contract_id}`, { contract_id: c.contract_id, agent_id: c.agent_id, version: c.version });
  await enqueue(db, tenantId, 'ledger.compute', { contract_id: c.contract_id, days: 35 });
  await enqueue(db, tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${tenantId}` });
});

onApprovalDecided('ledger_correction', async (db, tenantId, req, actor) => {
  if (req.status !== 'approved') return;
  const ctx = req.context as any;
  const items: any[] = Array.isArray(ctx.entries) ? ctx.entries : [ctx];
  for (const k of items) {
    await db.query(`INSERT INTO ledger_entry (tenant_id, contract_id, agent_id, period_date, entry_type, component, amount, currency, amount_reporting, method, confidence, source_refs, reverses_entry_id, reason, is_correction, approved_by, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'correction',$10,$11,$12,$13,true,$14,$15)`, [tenantId, k.contract_id, k.agent_id, k.period_date, k.entry_type, k.component, k.amount, k.currency, k.amount_reporting,
      k.confidence ?? 0.9, JSON.stringify(k.source_refs), k.reverses_entry_id ?? null, k.reason, actor.id, req.requested_by]);
  }
  const first = items[0];
  if (first) {
    const c = await one(db, `SELECT * FROM intent_contract WHERE contract_id = $1`, [first.contract_id]);
    if (c) await refreshSnapshot(db, tenantId, c, first.period_date);
  }
});

export function ledgerRoutes(r: Router) {
  r.route('GET', '/v1/kpi-templates', 'contracts:read', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT * FROM kpi_template ORDER BY use_case`) })));
  r.route('GET', '/v1/kpi-templates/suggest', 'contracts:read', async (ctx) => {
    const q = ctx.query(z.object({ agent_id: z.string().uuid().optional(), category: z.string().optional(), platform: z.string().optional() }));
    return ctx.tx(async (db) => {
      const templates = await many(db, `SELECT * FROM kpi_template ORDER BY use_case`);
      let platform = q.platform?.toLowerCase() ?? '';
      let category = q.category?.toUpperCase() ?? '';
      let text = '';
      if (q.agent_id) {
        const a = await getAgent(db, q.agent_id);
        assertBuAccess(ctx.p, 'contracts:read', a.bu_id);
        platform = String(a.platform ?? '').toLowerCase();
        category = String(a.category ?? '').toUpperCase();
        text = `${a.name} ${a.purpose ?? ''} ${a.description ?? ''} ${(a.tools ?? []).join(' ')}`.toLowerCase();
      }
      const scored = templates.map((t: any) => {
        let score = 0;
        const sys = String(t.evidence_system ?? '').toLowerCase();
        const uc = String(t.use_case ?? '').toLowerCase();
        const nm = String(t.name ?? '').toLowerCase();
        if (platform && (sys.includes(platform) || platform.includes(sys))) score += 3;
        if (text && (text.includes(sys) || uc.split(/\W+/).some((w) => w.length > 3 && text.includes(w)))) score += 2;
        if (category === 'CONV' && /support|ticket|case|chat|service/i.test(`${uc} ${nm}`)) score += 2;
        if (category === 'CODE' && /code|pr|pull|dev|deploy|bug/i.test(`${uc} ${nm}`)) score += 2;
        if (category === 'DATA' && /data|report|query|pipeline/i.test(`${uc} ${nm}`)) score += 2;
        if (category === 'RPA' && /invoice|order|claim|process|finance/i.test(`${uc} ${nm}`)) score += 2;
        return { ...t, match_score: score };
      }).sort((a, b) => b.match_score - a.match_score || String(a.use_case).localeCompare(String(b.use_case)));
      return { items: scored };
    });
  });

  // All contracts (latest version per agent) for the Contracts screen.
  r.route('GET', '/v1/contracts', 'contracts:read', async (ctx) => {
    const q = ctx.query(z.object({ status: z.string().optional() }));
    const scope = buScope(ctx.p, 'contracts:read');
    return ctx.tx(async (db) => ({
      items: await many(db, `SELECT DISTINCT ON (c.agent_id) c.contract_id, c.agent_id, a.name AS agent_name, a.platform, c.version, c.status, c.outcome_statement,
          c.target_net_value_monthly, c.cost_cap_monthly, c.currency, c.attribution_method, c.approved_at, c.created_at, bu.name AS business_unit
        FROM intent_contract c JOIN agent a ON a.agent_id = c.agent_id LEFT JOIN business_unit bu ON bu.bu_id = a.bu_id
        WHERE ($1::uuid[] IS NULL OR a.bu_id = ANY($1::uuid[])) AND ($2::text IS NULL OR c.status = $2)
        ORDER BY c.agent_id, c.version DESC`, [scope, q.status ?? null])
    }));
  });

  r.route('GET', '/v1/agents/:id/contracts', 'contracts:read', async (ctx) => ctx.tx(async (db) => {
    const a = await getAgent(db, ctx.params.id);
    assertBuAccess(ctx.p, 'contracts:read', a.bu_id);
    const ids = await many(db, `SELECT contract_id FROM intent_contract WHERE agent_id = $1 ORDER BY version DESC`, [a.agent_id]);
    const items = [];
    for (const i of ids) items.push(await getContract(db, i.contract_id));
    return { items };
  }));

  // Create a contract (section 9.4 example).
  r.route('POST', '/v1/agents/:id/contracts', 'contracts:write', async (ctx) => {
    const b = ctx.body(contractSchema);
    const [bf, bt] = b.baseline.period.split('/');
    if (bf > bt) throw badRequest('baseline.period start date must be on or before end date');
    return ctx.tx(async (db) => {
      const a = await getAgent(db, ctx.params.id);
      assertBuAccess(ctx.p, 'contracts:write', a.bu_id);
      const owner = b.owner_id ?? a.owner_id;
      if (!owner) throw badRequest('The agent has no owner; set owner_id');
      const tenant = await one(db, `SELECT reporting_currency FROM tenant WHERE tenant_id = $1`, [ctx.tenantId]);
      const currency = (b.currency ?? b.primary_kpi.unit_value?.currency ?? tenant.reporting_currency).toUpperCase();
      await db.query(`SELECT pg_advisory_xact_lock(727205, hashtext($1))`, [a.agent_id]);
      const v = await one(db, `SELECT coalesce(max(version), 0) + 1 AS v FROM intent_contract WHERE agent_id = $1`, [a.agent_id]);
      const hitl = { ...b.hitl, rate_key: b.hitl.rate_key ?? b.hitl.loaded_rate_ref?.replace(/^rates\./, '') };
      const c = await one(db, `INSERT INTO intent_contract (tenant_id, agent_id, version, outcome_statement, baseline_value, baseline_period, target_value, target_net_value_monthly, target_date,
          cost_cap_monthly, currency, cost_components, attribution_method, hitl, build_cost, build_life_months, review_cadence, owner_id, finance_approver_id, created_by)
        VALUES ($1,$2,$3,$4,$5,daterange($6::date,$7::date,'[]'),$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,make_interval(days => $18),$19,$20,$21) RETURNING *`, [
        ctx.tenantId, a.agent_id, v.v, b.outcome_statement, b.baseline.value, bf, bt, b.target.value ?? b.target.net_value_monthly, b.target.net_value_monthly, b.target.date,
        b.cost_cap_monthly ?? null, currency, b.cost_components, b.attribution_method, hitl, b.build_cost, b.build_life_months, Number(b.review_cadence.slice(1, -1)),
        owner, b.finance_approver_id ?? null, ctx.p.kind === 'user' ? ctx.p.id : null]);
      const primary = await insertKpi(db, ctx.tenantId, c.contract_id, 'primary', b.primary_kpi, currency);
      for (const k of b.secondary_kpis) await insertKpi(db, ctx.tenantId, c.contract_id, 'secondary', k, currency);
      for (const k of b.guard_kpis) await insertKpi(db, ctx.tenantId, c.contract_id, 'guard', k, currency);
      await db.query(`UPDATE intent_contract SET primary_kpi_id = $2 WHERE contract_id = $1`, [c.contract_id, primary.kpi_id]);
      await ctx.audit(db, { action: 'contract.created', subjectType: 'contract', subjectId: c.contract_id, payload: { agent_id: a.agent_id, version: v.v } });
      const full = await getContract(db, c.contract_id);
      return { ...full, preview: await preview(db, full) };
    });
  }, { status: 201 });

  r.route('GET', '/v1/contracts/:id', 'contracts:read', async (ctx) => ctx.tx(async (db) => {
    const c = await getContract(db, ctx.params.id);
    assertBuAccess(ctx.p, 'contracts:read', c.bu_id);
    return { ...c, preview: await preview(db, c) };
  }));

  r.route('POST', '/v1/contracts/:id/submit', 'contracts:write', async (ctx) => ctx.tx(async (db) => {
    const c = await getContract(db, ctx.params.id);
    assertBuAccess(ctx.p, 'contracts:write', c.bu_id);
    if (c.status !== 'draft' && c.status !== 'rejected') throw conflict(`Contract is ${c.status}`);
    const primary = c.kpis.find((k: any) => k.role === 'primary');
    const missing = [!primary?.evidence_source_id && 'evidence source for the primary KPI', !primary?.unit_value && 'unit value'].filter(Boolean) as string[];
    if (missing.length) throw guardFailed('Contract is not ready for approval', missing);
    const users = async (personId: string | null) => personId ? (await one(db, `SELECT user_id FROM app_user WHERE person_id = $1 AND status = 'active'`, [personId]))?.user_id : undefined;
    const ownerUser = await users(c.owner_id);
    const financeUser = await users(c.finance_approver_id);
    const req = await requestApproval(db, ctx.tenantId, {
      subjectType: 'contract', subjectId: c.contract_id, agentId: c.agent_id, title: `Intent contract v${c.version} for ${c.agent_name}`, mode: 'parallel',
      steps: [{ userId: ownerUser, role: 'business_owner' }, { userId: financeUser, role: 'finops_analyst' }],
      requestedBy: ctx.p.id, context: { summary: `${c.outcome_statement}. Unit value ${primary.unit_value} ${c.currency}.` }
    });
    await db.query(`UPDATE intent_contract SET status = 'in_review', submitted_at = now() WHERE contract_id = $1`, [c.contract_id]);
    return { ...(await getContract(db, c.contract_id)), approval_request_id: req.request_id };
  }));

  r.route('POST', '/v1/contracts/:id/approve', 'approvals:decide', async (ctx) => {
    const b = ctx.body(z.object({ comment: z.string().optional() }));
    return ctx.tx(async (db) => {
      const c = await getContract(db, ctx.params.id);
      assertBuAccess(ctx.p, 'approvals:decide', c.bu_id);
      const req = await one(db, `SELECT request_id FROM approval_request WHERE subject_type = 'contract' AND subject_id = $1 AND status = 'pending'`, [c.contract_id]);
      if (!req) throw conflict('Contract has no pending approval');
      const { decide } = await import('../../services/approvals.js');
      await decide(db, ctx.tenantId, req.request_id, ctx.p, 'approved', b.comment);
      return getContract(db, c.contract_id);
    });
  });
  r.route('POST', '/v1/contracts/:id/reject', 'approvals:decide', async (ctx) => {
    const b = ctx.body(z.object({ comment: z.string().min(3) }));
    return ctx.tx(async (db) => {
      const c = await getContract(db, ctx.params.id);
      assertBuAccess(ctx.p, 'approvals:decide', c.bu_id);
      const req = await one(db, `SELECT request_id FROM approval_request WHERE subject_type = 'contract' AND subject_id = $1 AND status = 'pending'`, [c.contract_id]);
      if (!req) throw conflict('Contract has no pending approval');
      const { decide } = await import('../../services/approvals.js');
      await decide(db, ctx.tenantId, req.request_id, ctx.p, 'rejected', b.comment);
      return getContract(db, c.contract_id);
    });
  });

  // Close a contract (e.g. during agent retirement so the ledgerClosed lifecycle guard can pass).
  r.route('POST', '/v1/contracts/:id/close', 'contracts:write', async (ctx) => {
    const b = ctx.body(z.object({ reason: z.string().min(3).max(2000).default('Closed') }));
    return ctx.tx(async (db) => {
      const c = await getContract(db, ctx.params.id);
      assertBuAccess(ctx.p, 'contracts:write', c.bu_id);
      if (!['approved', 'in_review', 'draft'].includes(c.status)) throw conflict(`Contract is already ${c.status}`);
      await db.query(`UPDATE intent_contract SET status = 'closed' WHERE contract_id = $1`, [c.contract_id]);
      if (c.status === 'in_review') {
        await db.query(`UPDATE approval_request SET status = 'cancelled', decided_at = now() WHERE subject_type = 'contract' AND subject_id = $1 AND status = 'pending'`, [c.contract_id]);
      }
      await ctx.audit(db, { action: 'contract.closed', subjectType: 'contract', subjectId: c.contract_id, payload: { agent_id: c.agent_id, previous_status: c.status, reason: b.reason } });
      await enqueue(db, ctx.tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${ctx.tenantId}` });
      return getContract(db, c.contract_id);
    });
  });

  r.route('GET', '/v1/evidence-sources', 'contracts:read', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT * FROM evidence_source ORDER BY name`) })));
  r.route('PUT', '/v1/labour-rates/:key', 'ledger:write', async (ctx) => {
    const b = ctx.body(z.object({ hourly_rate: z.number().min(0), currency: z.string().length(3), description: z.string().optional() }));
    return ctx.tx((db) => one(db, `INSERT INTO labour_rate (tenant_id, key, hourly_rate, currency, description, approved_by) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (tenant_id, key) DO UPDATE SET hourly_rate = EXCLUDED.hourly_rate, currency = EXCLUDED.currency, description = EXCLUDED.description, approved_by = EXCLUDED.approved_by, updated_at = now() RETURNING *`,
      [ctx.tenantId, ctx.params.key, b.hourly_rate, b.currency.toUpperCase(), b.description ?? null, ctx.p.personId ?? null]));
  });
  r.route('GET', '/v1/labour-rates', 'ledger:read', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT * FROM labour_rate ORDER BY key`) })));
  r.route('PUT', '/v1/fx-rates/:period/:currency', 'ledger:write', async (ctx) => {
    const b = ctx.body(z.object({ rate_to_reporting: z.number().positive() }));
    return ctx.tx((db) => one(db, `INSERT INTO fx_rate (tenant_id, period, currency, rate_to_reporting, approved_by) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (tenant_id, period, currency) DO UPDATE SET rate_to_reporting = EXCLUDED.rate_to_reporting, approved_by = EXCLUDED.approved_by RETURNING *`,
      [ctx.tenantId, ctx.params.period, ctx.params.currency.toUpperCase(), b.rate_to_reporting, ctx.p.personId ?? null]));
  });

  // Ledger entries with source references (FR-LED-04).
  r.route('GET', '/v1/ledger/entries', 'ledger:read', async (ctx) => {
    const q = ctx.query(z.object({ agent_id: z.string().uuid().optional(), contract_id: z.string().uuid().optional(), period: z.string().regex(/^\d{4}-\d{2}$/).optional(),
      entry_type: z.enum(['benefit', 'cost']).optional(), sub_agent_id: z.string().uuid().optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100), offset: z.coerce.number().int().min(0).default(0) }));
    const params: unknown[] = [];
    const where = [scopeClause(buScope(ctx.p, 'ledger:read'), params)];
    if (q.agent_id) where.push(`e.agent_id = $${params.push(q.agent_id)}`);
    if (q.sub_agent_id) where.push(`e.sub_agent_id = $${params.push(q.sub_agent_id)}`);
    if (q.contract_id) where.push(`e.contract_id = $${params.push(q.contract_id)}`);
    if (q.period) { const m = monthRange(q.period); where.push(`e.period_date BETWEEN $${params.push(m.from)} AND $${params.push(m.to)}`); }
    if (q.entry_type) where.push(`e.entry_type = $${params.push(q.entry_type)}`);
    return ctx.tx(async (db) => ({
      items: await many(db, `SELECT e.*, s.name AS sub_agent_name FROM ledger_entry e JOIN agent a ON a.agent_id = e.agent_id LEFT JOIN agent s ON s.agent_id = e.sub_agent_id WHERE ${where.join(' AND ')}
        ORDER BY e.period_date DESC, e.created_at DESC LIMIT ${q.limit} OFFSET ${q.offset}`, params)
    }));
  });

  // Value snapshot for an agent and period, with daily series and KPI trends (S04, S05).
  r.route('GET', '/v1/agents/:id/value', 'ledger:read', async (ctx) => {
    const q = ctx.query(z.object({ period: z.string().regex(/^\d{4}-\d{2}$/).default(isoDate(new Date()).slice(0, 7)) }));
    return ctx.tx(async (db) => {
      const a = await getAgent(db, ctx.params.id);
      assertBuAccess(ctx.p, 'ledger:read', a.bu_id);
      const m = monthRange(q.period);
      const daily = await many(db, `SELECT * FROM value_snapshot WHERE agent_id = $1 AND period_date BETWEEN $2 AND $3 ORDER BY period_date`, [a.agent_id, m.from, m.to]);
      const contract = await one(db, `SELECT * FROM intent_contract WHERE agent_id = $1 AND status IN ('approved','closed') ORDER BY (status = 'approved') DESC, version DESC LIMIT 1`, [a.agent_id]);
      const sumBy = (rows: any[], f: string) => rows.reduce((acc, r) => { for (const [k, v] of Object.entries(r[f] ?? {})) acc[k] = Math.round(((acc[k] ?? 0) + Number(v)) * 10000) / 10000; return acc; }, {} as Record<string, number>);
      const benefit = daily.reduce((s, d) => s + Number(d.benefit), 0);
      const cost = daily.reduce((s, d) => s + Number(d.cost_total), 0);
      const net = Math.round((benefit - cost) * 100) / 100;
      const weight = daily.reduce((s, d) => s + Math.abs(Number(d.net_value)), 0);
      const confidence = weight ? daily.reduce((s, d) => s + Number(d.confidence) * Math.abs(Number(d.net_value)), 0) / weight : daily.length ? daily.reduce((s, d) => s + Number(d.confidence), 0) / daily.length : null;
      const target = contract ? Number(contract.target_net_value_monthly) : null;
      const elapsed = daily.length;
      const guard = contract ? await many(db, `SELECT name, guard_min, guard_max, unit FROM kpi_definition WHERE contract_id = $1 AND role = 'guard'`, [contract.contract_id]) : [];
      const period = await one(db, `SELECT status, closed_at FROM ledger_period WHERE period = $1`, [q.period]);
      const prev = await one(db, `SELECT sum(net_value) AS nv FROM value_snapshot WHERE agent_id = $1 AND period_date >= ($2::date - interval '1 month') AND period_date < $2::date`, [a.agent_id, m.from]);
      // Multi-agent systems: cost of each sub-agent's work charged to this orchestrator.
      const subAgents = await many(db, `SELECT e.sub_agent_id AS agent_id, s.name, s.slug, round(sum(e.amount), 2)::float8 AS cost, round(sum(e.quantity), 0)::float8 AS tokens
        FROM ledger_entry e LEFT JOIN agent s ON s.agent_id = e.sub_agent_id
        WHERE e.agent_id = $1 AND e.entry_type = 'cost' AND e.sub_agent_id IS NOT NULL AND e.period_date BETWEEN $2 AND $3
        GROUP BY e.sub_agent_id, s.name, s.slug HAVING sum(e.amount) <> 0 ORDER BY 4 DESC`, [a.agent_id, m.from, m.to]);
      return {
        agent_id: a.agent_id, period: q.period, period_status: period?.status ?? 'open', contract_id: contract?.contract_id ?? null, currency: contract?.currency ?? 'USD',
        benefit: Math.round(benefit * 100) / 100, cost: Math.round(cost * 100) / 100, net_value: net,
        target_net_value_monthly: target, pct_target_month: target ? net / target : null,
        pct_target_to_date: target && elapsed ? net / (target * elapsed / daysInMonth(q.period)) : null,
        previous_month_net_value: prev?.nv === null ? null : Number(prev?.nv),
        confidence: confidence === null ? null : Math.round(confidence * 100) / 100,
        benefit_by_kpi: sumBy(daily, 'benefit_by_kpi'), cost_by_component: sumBy(daily, 'cost_by_component'), cost_by_sub_agent: subAgents,
        volume: daily.reduce((s, d) => s + Number(d.volume), 0), estimated: daily.some((d) => d.estimated), guard_kpis: guard,
        daily: daily.map((d) => ({ date: d.period_date, benefit: Number(d.benefit), cost: Number(d.cost_total), net_value: Number(d.net_value), volume: Number(d.volume), confidence: Number(d.confidence) }))
      };
    });
  });

  // Monthly trend for the executive overview and agent pages.
  r.route('GET', '/v1/value/trend', 'ledger:read', async (ctx) => {
    const q = ctx.query(z.object({ months: z.coerce.number().int().min(1).max(36).default(12), agent_id: z.string().uuid().optional(), bu_id: z.string().uuid().optional(), platform: z.string().optional() }));
    const params: unknown[] = [];
    const where = [scopeClause(buScope(ctx.p, 'ledger:read'), params)];
    if (q.agent_id) where.push(`s.agent_id = $${params.push(q.agent_id)}`);
    if (q.bu_id) where.push(`a.bu_id = $${params.push(q.bu_id)}`);
    if (q.platform) where.push(`a.platform = $${params.push(q.platform)}`);
    params.push(q.months);
    return ctx.tx(async (db) => ({
      items: await many(db, `SELECT to_char(date_trunc('month', s.period_date), 'YYYY-MM') AS period, round(sum(s.benefit), 2) AS benefit, round(sum(s.cost_total), 2) AS cost,
          round(sum(s.net_value), 2) AS net_value, round(sum(s.target_daily), 2) AS target
        FROM value_snapshot s JOIN agent a ON a.agent_id = s.agent_id
        WHERE ${where.join(' AND ')} AND s.period_date >= date_trunc('month', now() AT TIME ZONE 'UTC') - make_interval(months => $${params.length} - 1)
        GROUP BY 1 ORDER BY 1`, params)
    }));
  });

  // Portfolio roll-ups (FR-LED-09).
  r.route('GET', '/v1/value/rollups', 'ledger:read', async (ctx) => {
    const q = ctx.query(z.object({ group_by: z.string().default('bu'), period: z.string().regex(/^\d{4}-\d{2}$/).default(isoDate(new Date()).slice(0, 7)) }));
    const dims: Record<string, string> = { bu: 'coalesce(bu.name, \'Unassigned\')', platform: 'a.platform', cost_centre: 'coalesce(a.cost_centre, bu.cost_centre, \'Unassigned\')', category: 'a.category', agent: 'a.name', tier: 'a.risk_tier::text' };
    const groups = q.group_by.split(',').map((g) => g.trim());
    for (const g of groups) if (!dims[g]) throw badRequest(`group_by must be among ${Object.keys(dims).join(', ')}`);
    const m = monthRange(q.period);
    const params: unknown[] = [m.from, m.to];
    const scope = scopeClause(buScope(ctx.p, 'ledger:read'), params);
    return ctx.tx(async (db) => ({
      period: q.period, group_by: groups,
      items: await many(db, `SELECT ${groups.map((g) => `${dims[g]} AS ${g}`).join(', ')}, round(sum(s.benefit), 2) AS benefit, round(sum(s.cost_total), 2) AS cost,
          round(sum(s.net_value), 2) AS net_value, round(sum(s.target_daily), 2) AS target, count(DISTINCT s.agent_id)::int AS agents
        FROM value_snapshot s JOIN agent a ON a.agent_id = s.agent_id LEFT JOIN business_unit bu ON bu.bu_id = a.bu_id
        WHERE s.period_date BETWEEN $1 AND $2 AND ${scope} GROUP BY ${groups.map((_, i) => i + 1).join(', ')} ORDER BY net_value DESC`, params)
    }));
  });

  // Finance export (FR-LED-09): reconciled totals by cost centre, BU, platform and period.
  r.route('GET', '/v1/ledger/export', 'ledger:export', async (ctx) => {
    const q = ctx.query(z.object({ period: z.string().regex(/^\d{4}-\d{2}$/), format: z.enum(['csv', 'json']).default('csv') }));
    const m = monthRange(q.period);
    const params: unknown[] = [m.from, m.to, q.period];
    const scope = scopeClause(buScope(ctx.p, 'ledger:export'), params);
    const rows = await ctx.tx((db) => many(db, `SELECT $3::text AS period, coalesce(a.cost_centre, bu.cost_centre, 'UNASSIGNED') AS cost_centre, coalesce(bu.name, 'Unassigned') AS business_unit, a.platform,
        e.entry_type, e.component, round(sum(e.amount_reporting), 2) AS amount_reporting, t.reporting_currency AS currency, count(*)::int AS entries
      FROM ledger_entry e JOIN agent a ON a.agent_id = e.agent_id LEFT JOIN business_unit bu ON bu.bu_id = a.bu_id JOIN tenant t ON t.tenant_id = e.tenant_id
      WHERE e.period_date BETWEEN $1 AND $2 AND ${scope} GROUP BY 1,2,3,4,5,6,8 ORDER BY 2,3,4,5,6`, params));
    if (q.format === 'json') return { items: rows };
    const cols = ['period', 'cost_centre', 'business_unit', 'platform', 'entry_type', 'component', 'amount_reporting', 'currency', 'entries'];
    ctx.reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="ledger-${q.period}.csv"`);
    return [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell((r as any)[c])).join(','))].join('\n');
  });

  r.route('GET', '/v1/ledger/periods', 'ledger:read', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT * FROM ledger_period ORDER BY period DESC`) })));
  r.route('POST', '/v1/ledger/periods/:period/close', 'ledger:close', async (ctx) => {
    if (!/^\d{4}-\d{2}$/.test(ctx.params.period)) throw badRequest('period must be YYYY-MM');
    if (ctx.params.period >= isoDate(new Date()).slice(0, 7)) throw conflict('Only past months can be closed');
    return ctx.tx(async (db) => {
      const r = await closePeriod(db, ctx.tenantId, ctx.params.period, ctx.p.id);
      await ctx.audit(db, { action: 'ledger.period_closed', subjectType: 'ledger_period', subjectId: ctx.params.period, payload: r.totals });
      return r;
    });
  });

  // Correction in a closed period: atomic reversing entry + replacement entry under a single approval (section 8.4).
  r.route('POST', '/v1/ledger/corrections', 'ledger:write', async (ctx) => {
    const b = ctx.body(z.object({ reverses_entry_id: z.string().uuid(), period_date: z.string().date(), new_amount: z.number().finite(), reason: z.string().min(5), source_refs: z.array(z.object({ type: z.string(), id: z.string() })).min(1) }));
    return ctx.tx(async (db) => {
      const e = await one(db, `SELECT e.*, a.bu_id FROM ledger_entry e JOIN agent a ON a.agent_id = e.agent_id WHERE e.entry_id = $1 AND e.period_date = $2`, [b.reverses_entry_id, b.period_date]);
      if (!e) throw notFound('Ledger entry');
      assertBuAccess(ctx.p, 'ledger:write', e.bu_id);
      const rate = Number(e.amount) ? Number(e.amount_reporting) / Number(e.amount) : 1;
      const base = { contract_id: e.contract_id, agent_id: e.agent_id, period_date: b.period_date, entry_type: e.entry_type, component: e.component, currency: e.currency, reason: b.reason, confidence: e.confidence };
      const entries = [
        { ...base, amount: -Number(e.amount), amount_reporting: -Number(e.amount_reporting), reverses_entry_id: e.entry_id, source_refs: [{ type: 'ledger_entry', id: e.entry_id }, ...b.source_refs] },
        { ...base, amount: b.new_amount, amount_reporting: Math.round(b.new_amount * rate * 10000) / 10000, source_refs: b.source_refs }
      ];
      const req = await requestApproval(db, ctx.tenantId, {
        subjectType: 'ledger_correction', subjectId: e.entry_id, agentId: e.agent_id, title: `Ledger correction ${e.component} on ${b.period_date}`,
        steps: [{ role: 'finops_analyst' }], requestedBy: ctx.p.id, context: { entries, summary: `${b.reason} (${e.amount} -> ${b.new_amount} ${e.currency})` }
      });
      return { status: 'pending_approval', approval_request_id: req.request_id, approval_request_ids: [req.request_id] };
    });
  }, { status: 202 });

  r.route('POST', '/v1/ledger/recompute', 'ledger:write', async (ctx) => {
    const b = ctx.body(z.object({ contract_id: z.string().uuid().optional(), from: z.string().date(), to: z.string().date() }));
    if (b.from > b.to) throw badRequest('from must be on or before to');
    if (b.to > isoDate(new Date())) throw badRequest('to cannot be in the future');
    const spanDays = Math.round((Date.parse(`${b.to}T00:00:00Z`) - Date.parse(`${b.from}T00:00:00Z`)) / 86400_000) + 1;
    return ctx.tx(async (db) => {
      if (b.contract_id) {
        const c = await getContract(db, b.contract_id);
        assertBuAccess(ctx.p, 'ledger:write', c.bu_id);
        if (spanDays <= 35) return { results: await computeContractRange(db, ctx.tenantId, b.contract_id, b.from, b.to) };
        const id = await enqueue(db, ctx.tenantId, 'ledger.compute', { contract_id: b.contract_id, from: b.from, to: b.to });
        ctx.reply.code(202);
        return { job_id: id };
      }
      const id = await enqueue(db, ctx.tenantId, 'ledger.compute_all', { from: b.from, to: b.to });
      ctx.reply.code(202);
      return { job_id: id };
    });
  });

  // Lineage (section 8.6): figure -> ledger entries -> source rows -> connector runs.
  r.route('GET', '/v1/lineage/:ref', 'ledger:read', async (ctx) => {
    const [kind, agentId, period] = ctx.params.ref.split(':');
    if (kind !== 'value' || !agentId || !/^\d{4}-\d{2}(-\d{2})?$/.test(period ?? '')) throw badRequest('figure_ref must be value:<agent_id>:<YYYY-MM or YYYY-MM-DD>');
    return ctx.tx(async (db) => {
      const a = await getAgent(db, agentId);
      assertBuAccess(ctx.p, 'ledger:read', a.bu_id);
      const range = period.length === 7 ? monthRange(period) : { from: period, to: period };
      const entries = await many(db, `SELECT entry_id, period_date, entry_type, component, amount, currency, method, confidence, source_refs, reverses_entry_id FROM ledger_entry
        WHERE agent_id = $1 AND period_date BETWEEN $2 AND $3 ORDER BY period_date, entry_type, component LIMIT 2000`, [a.agent_id, range.from, range.to]);
      const refs = entries.flatMap((e) => e.source_refs as any[]);
      const ids = (t: string) => refs.filter((r) => r.type === t).map((r) => r.id).slice(0, 500);
      const events = await many(db, `SELECT be.event_id, be.system, be.object, be.record_id, be.event_type, be.ts, be.link_method, cr.run_id AS connector_run_id, cr.started_at AS connector_run_at, c.name AS connector
        FROM business_event be LEFT JOIN connector_run cr ON cr.run_id = be.connector_run_id LEFT JOIN connector c ON c.connector_id = cr.connector_id WHERE be.event_id = ANY($1::uuid[])`, [ids('business_event')]);
      const costLines = await many(db, `SELECT cl.cost_line_id, cl.source, cl.resource_id, cl.service, cl.effective_cost, cl.currency, cl.charge_period_start, cl.allocation_method, ci.file_name, ci.created_at AS imported_at
        FROM cost_line cl LEFT JOIN cost_import ci ON ci.import_id = cl.import_id WHERE cl.cost_line_id = ANY($1::uuid[])`, [ids('cost_line')]);
      const hitl = await many(db, `SELECT record_id, kind, minutes, source, occurred_at FROM hitl_record WHERE record_id = ANY($1::uuid[])`, [ids('hitl_record')]);
      const net = entries.reduce((s, e) => s + (e.entry_type === 'benefit' ? 1 : -1) * Number(e.amount), 0);
      return { figure: { agent_id: a.agent_id, period, net_value: Math.round(net * 100) / 100 }, entries, sources: { business_events: events, cost_lines: costLines, hitl_records: hitl, other: refs.filter((r) => !['business_event', 'cost_line', 'hitl_record', 'ledger_entry'].includes(r.type)) } };
    });
  });

  // Data quality for value confidence (UC-O04, acceptance test "Data quality").
  r.route('GET', '/v1/agents/:id/data-quality', 'telemetry:read', async (ctx) => {
    const a = await ctx.tx((db) => getAgent(db, ctx.params.id));
    assertBuAccess(ctx.p, 'telemetry:read', a.bu_id);
    const ch = await telemetry().query<{ runs: number; tokens: number; outcomes: number }>(
      `SELECT count() AS runs, sum(total_tokens) AS tokens, countIf(outcome_ref != '') AS outcomes FROM runs FINAL WHERE tenant_id = {tenant_id:UUID} AND agent_id = {agent_id:UUID} AND start_ts >= now() - INTERVAL 30 DAY`,
      { tenant_id: ctx.tenantId, agent_id: a.agent_id });
    return ctx.tx(async (db) => {
      const cost = await one(db, `SELECT count(*)::int AS n FROM cost_line WHERE allocated_agent_id = $1 AND charge_period_start > now() - interval '45 days'`, [a.agent_id]);
      const hitl = await one(db, `SELECT count(*)::int AS n FROM hitl_record WHERE agent_id = $1 AND occurred_at > now() - interval '30 days'`, [a.agent_id]);
      const linked = await one(db, `SELECT count(*)::int AS n FROM business_event WHERE linked_agent_id = $1 AND ts > now() - interval '30 days'`, [a.agent_id]);
      const contract = await one(db, `SELECT hitl FROM intent_contract WHERE agent_id = $1 AND status = 'approved'`, [a.agent_id]);
      const runs = Number(ch[0]?.runs ?? 0);
      const signals = [
        { signal: 'traces', present: runs > 0, fix: 'Send OpenTelemetry spans (D2) or enable the platform connector (D1)' },
        { signal: 'tokens', present: Number(ch[0]?.tokens ?? 0) > 0, fix: 'Emit gen_ai.usage.* attributes or route through the gateway' },
        { signal: 'cost', present: cost.n > 0 || Number(ch[0]?.tokens ?? 0) > 0, fix: `Tag cloud resources with the agent id or add an allocation rule` },
        { signal: 'outcomes', present: Number(ch[0]?.outcomes ?? 0) > 0 || linked.n > 0, fix: 'Attach the business record id to the root span as the outcome reference attribute' },
        { signal: 'hitl', present: hitl.n > 0 || contract?.hitl?.source === 'declared', fix: 'Connect time records or approvals, or declare FTE in the contract' }
      ];
      const coverage = signals.filter((s) => s.present).length / signals.length;
      return { agent_id: a.agent_id, coverage, value_confidence: !signals[3].present ? 'low' : coverage >= 0.8 ? 'high' : 'medium', signals, telemetry_available: telemetry().available() };
    });
  });
}

export { requirePerm, forbidden };
