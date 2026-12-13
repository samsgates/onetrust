import type { Db } from '../../db/pool.js';
import { one, many } from '../../db/pool.js';
import { conflict, notFound } from '../../lib/errors.js';
import { daysInMonth, eachDay, monthOf, isoDate, addDays, parseDate } from '../../lib/time.js';
import { telemetry } from '../../services/clickhouse.js';
import { emit } from '../../services/outbox.js';
import {
  benefitEntries, costEntries, monthlyBuildCost, prorateMonthly, reconcileEntries, snapshotOf, DEFAULT_CONFIDENCE,
  type ConfidenceTable, type CostComponent, type CostInput, type EntryDraft, type KpiInput, type SourceRef
} from './engine.js';

const MAX_REFS = 200;

/** Matching SQL for business events of an evidence source; filter supports equality and lists on fields. */
function evidenceWhere(src: any, params: unknown[]): string {
  const f = src.filter ?? {};
  const where = [`system = $${params.push(src.system)}`, `object = $${params.push(src.object)}`];
  if (f.event_type) where.push(`event_type = $${params.push(f.event_type)}`);
  for (const [k, v] of Object.entries(f.fields ?? {})) {
    if (Array.isArray(v)) where.push(`fields->>$${params.push(k)} = ANY($${params.push(v.map(String))}::text[])`);
    else where.push(`fields->>$${params.push(k)} = $${params.push(String(v))}`);
  }
  return where.join(' AND ');
}

async function outcomeRefs(tenantId: string, agentId: string, day: string): Promise<string[]> {
  const rows = await telemetry().query<{ ref: string }>(
    `SELECT DISTINCT outcome_ref AS ref FROM runs WHERE tenant_id = {tenant_id:UUID} AND agent_id = {agent_id:UUID}
     AND toDate(start_ts) BETWEEN toDate({day:String}) - 3 AND toDate({day:String}) AND outcome_ref != ''`,
    { tenant_id: tenantId, agent_id: agentId, day });
  return rows.map((r) => r.ref);
}

async function measure(db: Db, tenantId: string, agentId: string, src: any, day: string, method: string, extraWhere = ''): Promise<{ value: number; refs: SourceRef[] }> {
  const f = src.filter ?? {};
  const params: unknown[] = [];
  let where = `${evidenceWhere(src, params)} AND ts >= $${params.push(day)}::date AND ts < $${params.length}::date + 1 ${extraWhere}`;
  if (method === 'direct' || method === 'modelled') {
    // Direct and modelled linkage: record linked to the agent, or its id carried on a run as the outcome reference.
    const refs = src.join_key === 'linked_agent' ? [] : await outcomeRefs(tenantId, agentId, day);
    where += ` AND (linked_agent_id = $${params.push(agentId)} OR record_id = ANY($${params.push(refs)}::text[]) OR outcome_ref = ANY($${params.length}::text[]))`;
  }
  const agg = f.sum_field ? `coalesce(sum((fields->>'${String(f.sum_field).replace(/[^a-z0-9_]/gi, '')}')::numeric), 0)`
    : f.avg_field ? `coalesce(avg((fields->>'${String(f.avg_field).replace(/[^a-z0-9_]/gi, '')}')::numeric), 0)` : 'count(*)';
  const r = await one(db, `SELECT ${agg} AS v, count(*)::int AS n, (array_agg(event_id ORDER BY ts))[1:${MAX_REFS}] AS ids FROM business_event WHERE ${where}`, params);
  const ids: string[] = r?.ids ?? [];
  const refs: SourceRef[] = ids.map((id) => ({ type: 'business_event', id }));
  if (r?.n > MAX_REFS) refs.push({ type: 'business_event_query', id: `${src.evidence_source_id}:${day}`, count: r.n });
  return { value: Number(r?.v ?? 0), refs };
}

export async function loadKpis(db: Db, tenantId: string, contract: any, day: string): Promise<KpiInput[]> {
  const kpis = await many(db, `SELECT k.*, e.system, e.object, e.filter, e.join_key, e.evidence_source_id AS es_id FROM kpi_definition k
    LEFT JOIN evidence_source e ON e.evidence_source_id = k.evidence_source_id WHERE k.contract_id = $1`, [contract.contract_id]);
  const out: KpiInput[] = [];
  for (const k of kpis) {
    if (!k.es_id) continue;
    const src = { system: k.system, object: k.object, filter: k.filter, join_key: k.join_key, evidence_source_id: k.es_id };
    const method = contract.attribution_method;
    let measured = 0, controlScaled: number | null = null, baseline: number | null = k.baseline_quantity;
    let refs: SourceRef[] = [];
    if (method === 'holdout') {
      const gf = String(k.filter?.group_field ?? 'group').replace(/[^a-z0-9_]/gi, '');
      const t = await measure(db, tenantId, contract.agent_id, src, day, 'holdout', `AND fields->>'${gf}' = '${String(k.filter?.treatment ?? 'treatment').replace(/'/g, '')}'`);
      const c = await measure(db, tenantId, contract.agent_id, src, day, 'holdout', `AND fields->>'${gf}' = '${String(k.filter?.control ?? 'control').replace(/'/g, '')}'`);
      measured = t.value; controlScaled = c.value * Number(k.filter?.control_scale ?? 1); refs = [...t.refs, ...c.refs];
    } else {
      const m = await measure(db, tenantId, contract.agent_id, src, day, method);
      measured = m.value; refs = m.refs;
      if (method === 'baseline' && k.filter?.avg_field) {
        // Per-item improvement times volume (volume normalisation).
        const vol = await measure(db, tenantId, contract.agent_id, { ...src, filter: { ...src.filter, avg_field: undefined } }, day, 'baseline');
        measured = measured * vol.value; baseline = (baseline ?? 0) * vol.value;
      }
    }
    out.push({
      kpi_id: k.kpi_id, role: k.role, name: k.name, unit: k.unit, direction: k.direction, unit_value: k.unit_value, currency: k.unit_value_currency ?? contract.currency,
      method, coefficient: k.attribution_coefficient, measured, baseline, control_scaled: controlScaled, modelled_factor: k.modelled_factor, source_refs: refs
    });
  }
  return out;
}

export async function loadCosts(db: Db, tenantId: string, contract: any, day: string, settings: any): Promise<CostInput[]> {
  const period = monthOf(day);
  const dim = daysInMonth(period);
  const dom = Number(day.slice(8, 10));
  const cur = contract.currency;
  const costs: CostInput[] = [];
  // Billed lines allocated to the agent, prorated by overlap with the day.
  const lines = await many(db, `SELECT cost_line_id, component, effective_cost, currency, quantity, charge_period_start, charge_period_end, allocation_method, source,
      greatest(0, extract(epoch FROM (least(charge_period_end, $3::date + 1) - greatest(charge_period_start, $3::date)))) /
      nullif(extract(epoch FROM (charge_period_end - charge_period_start)), 0) AS share
    FROM cost_line WHERE allocated_agent_id = $1 AND is_invoice = false AND charge_period_start < $3::date + 1 AND charge_period_end > $3::date
      AND ($2::text[] IS NULL OR component = ANY($2))`, [contract.agent_id, null, day]);
  const billedModel = lines.some((l) => l.component === 'model');
  for (const l of lines) {
    const amount = Number(l.effective_cost) * Number(l.share ?? 0);
    if (!amount) continue;
    costs.push({ component: l.component, amount: Math.round(amount * 10000) / 10000, currency: l.currency, method: l.allocation_method === 'tag' ? 'billing_tag' : 'billing_rule',
      confidence: l.allocation_method === 'tag' ? 0.95 : 0.85, source_refs: [{ type: 'cost_line', id: l.cost_line_id }] });
  }
  // Metered model cost from spans when no billed model lines exist for the day. Work this agent
  // did as a sub-agent of another orchestrator is charged to that orchestrator, not here.
  if (!billedModel) {
    const tp = { tenant_id: tenantId, agent_id: contract.agent_id, agent: contract.agent_id, day };
    const m = await telemetry().query<{ cost: number; tokens: number }>(
      `SELECT sum(cost) AS cost, sum(tokens_in + tokens_out) AS tokens FROM agent_hourly WHERE tenant_id = {tenant_id:UUID} AND agent_id = {agent_id:UUID} AND toDate(hour) = toDate({day:String})`, tp);
    const out = await telemetry().query<{ cost: number; tokens: number }>(
      `SELECT sum(cost) AS cost, sum(tokens) AS tokens FROM agent_edges_hourly WHERE tenant_id = {tenant_id:UUID} AND agent_id = {agent_id:UUID}
       AND root_agent_id != {agent:String} AND toDate(hour) = toDate({day:String})`, tp);
    const cost = Math.max(0, Number(m[0]?.cost ?? 0) - Number(out[0]?.cost ?? 0));
    const tokens = Math.max(0, Number(m[0]?.tokens ?? 0) - Number(out[0]?.tokens ?? 0));
    if (cost > 0) costs.push({ component: 'model', amount: Math.round(cost * 10000) / 10000, currency: 'USD', quantity: tokens, unit: 'tokens', method: 'metered', confidence: 0.9,
      source_refs: [{ type: 'agent_hourly', id: `${contract.agent_id}:${day}` }] });
  }
  // Multi-agent systems: model cost of sub-agents working for this orchestrator, one line per sub-agent.
  const subs = await telemetry().query<{ agent_id: string; cost: number; tokens: number; runs: number }>(
    `SELECT agent_id, sum(cost) AS cost, sum(tokens) AS tokens, sum(runs) AS runs FROM agent_edges_hourly
     WHERE tenant_id = {tenant_id:UUID} AND root_agent_id = {agent:String} AND agent_id != {agent_id:UUID} AND toDate(hour) = toDate({day:String})
     GROUP BY agent_id ORDER BY agent_id`, { tenant_id: tenantId, agent_id: contract.agent_id, agent: contract.agent_id, day });
  for (const s of subs) {
    const cost = Number(s.cost ?? 0);
    if (cost <= 0) continue;
    costs.push({ component: 'model', sub_agent_id: s.agent_id, amount: Math.round(cost * 10000) / 10000, currency: 'USD', quantity: Number(s.tokens ?? 0), unit: 'tokens',
      method: 'metered_delegated', confidence: 0.9, source_refs: [{ type: 'agent_edges_hourly', id: `${contract.agent_id}>${s.agent_id}:${day}`, count: Number(s.runs ?? 0) }] });
  }
  // People in the loop.
  const hitl = contract.hitl ?? {};
  if (hitl.source === 'declared' && hitl.declared_fte && hitl.monthly_cost_per_fte) {
    costs.push({ component: 'hitl', amount: prorateMonthly(Number(hitl.declared_fte) * Number(hitl.monthly_cost_per_fte), dim, dom), currency: cur, quantity: Number(hitl.declared_fte), unit: 'FTE',
      method: 'declared', confidence: (settings.confidence ?? DEFAULT_CONFIDENCE).declared, source_refs: [{ type: 'contract_declaration', id: contract.contract_id }] });
  } else {
    const rows = await many(db, `SELECT h.rate_key, sum(h.minutes) AS minutes, array_agg(h.record_id) AS ids, bool_and(h.source = 'declared') AS declared
      FROM hitl_record h WHERE h.agent_id = $1 AND h.occurred_at >= $2::date AND h.occurred_at < $2::date + 1 GROUP BY h.rate_key`, [contract.agent_id, day]);
    for (const r of rows) {
      const rate = await one(db, `SELECT hourly_rate, currency FROM labour_rate WHERE key = $1`, [r.rate_key ?? hitl.rate_key ?? 'default']);
      if (!rate) continue;
      costs.push({ component: 'hitl', amount: Math.round((Number(r.minutes) / 60) * Number(rate.hourly_rate) * 10000) / 10000, currency: rate.currency, quantity: Number(r.minutes), unit: 'minutes',
        method: r.declared ? 'declared' : 'time_records', confidence: r.declared ? 0.5 : 0.9, source_refs: (r.ids as string[]).slice(0, MAX_REFS).map((id) => ({ type: 'hitl_record', id })) });
    }
  }
  // Platform share (this platform and shared tooling), split across contracted agents.
  const platformMonthly = Number(settings.platform_cost_monthly ?? 0);
  if (platformMonthly > 0) {
    const n = Number((await one(db, `SELECT count(*)::int AS n FROM intent_contract WHERE status = 'approved'`)).n) || 1;
    costs.push({ component: 'platform', amount: prorateMonthly(platformMonthly / n, dim, dom), currency: settings.platform_cost_currency ?? cur, method: 'allocated_share', confidence: 0.9,
      source_refs: [{ type: 'tenant_setting', id: 'platform_cost_monthly' }] });
  }
  if (Number(contract.build_cost) > 0) {
    costs.push({ component: 'build', amount: prorateMonthly(monthlyBuildCost(Number(contract.build_cost), contract.build_life_months), dim, dom), currency: cur, method: 'amortised',
      confidence: 0.95, source_refs: [{ type: 'contract_build_cost', id: contract.contract_id }] });
  }
  return costs;
}

async function fxRateToReporting(db: Db, period: string, currency: string, reportingCurrency: string): Promise<number> {
  const from = currency.toUpperCase();
  const to = reportingCurrency.toUpperCase();
  if (from === to) return 1;
  const r = await one(db, `SELECT rate_to_reporting FROM fx_rate WHERE period <= $1 AND upper(currency) = $2 ORDER BY period DESC LIMIT 1`, [period, from]);
  if (!r) throw conflict(`No approved FX rate for ${from} in ${period}`);
  return Number(r.rate_to_reporting);
}

async function convertCurrency(db: Db, period: string, amount: number, from: string, to: string, reportingCurrency: string): Promise<number> {
  if (from.toUpperCase() === to.toUpperCase()) return amount;
  const fromRate = await fxRateToReporting(db, period, from, reportingCurrency);
  const toRate = await fxRateToReporting(db, period, to, reportingCurrency);
  return Math.round((amount * fromRate / toRate) * 10000) / 10000;
}

export interface DayResult { day: string; posted: number; reversed: number; net_value: number; skipped?: string }

/** Compute and post ledger entries for one contract and day; idempotent. */
export async function computeContractDay(db: Db, tenantId: string, contract: any, day: string): Promise<DayResult> {
  const period = monthOf(day);
  const closed = await one(db, `SELECT 1 FROM ledger_period WHERE period = $1 AND status = 'closed'`, [period]);
  if (closed) return { day, posted: 0, reversed: 0, net_value: 0, skipped: 'period closed' };
  const tenant = await one(db, `SELECT reporting_currency, settings FROM tenant WHERE tenant_id = $1`, [tenantId]);
  const settings = tenant.settings ?? {};
  const conf: ConfidenceTable = { ...DEFAULT_CONFIDENCE, ...(settings.confidence ?? {}) };
  const kpis = await loadKpis(db, tenantId, contract, day);
  // Convert KPI unit values to the contract currency so benefits and costs share one currency.
  for (const k of kpis) {
    if (k.unit_value !== null && k.unit_value !== undefined && k.currency.toUpperCase() !== contract.currency.toUpperCase()) {
      k.unit_value = await convertCurrency(db, period, Number(k.unit_value), k.currency, contract.currency, tenant.reporting_currency);
      k.currency = contract.currency;
    }
  }
  const costs = await loadCosts(db, tenantId, { ...contract, cost_components: contract.cost_components }, day, settings);
  // Convert cost inputs to the contract currency.
  for (const c of costs) {
    if (c.currency.toUpperCase() !== contract.currency.toUpperCase()) {
      c.amount = await convertCurrency(db, period, c.amount, c.currency, contract.currency, tenant.reporting_currency);
      c.currency = contract.currency;
    }
  }
  const desired: EntryDraft[] = [...benefitEntries(kpis, conf), ...costEntries(costs, contract.cost_components as CostComponent[])];
  const version = await one(db, `SELECT agent_version_id FROM agent_version WHERE agent_id = $1 AND valid_from < $2::date + 1 ORDER BY valid_from DESC LIMIT 1`, [contract.agent_id, day]);
  const active = await many(db, `SELECT e.entry_id, e.entry_type, e.component, e.kpi_id, e.amount, e.sub_agent_id FROM ledger_entry e
    WHERE e.contract_id = $1 AND e.period_date = $2 AND e.reverses_entry_id IS NULL AND e.is_correction = false
      AND NOT EXISTS (SELECT 1 FROM ledger_entry r WHERE r.reverses_entry_id = e.entry_id AND r.period_date = e.period_date)`, [contract.contract_id, day]);
  const plan = reconcileEntries(active, desired);
  const rate = await fxRateToReporting(db, period, contract.currency, tenant.reporting_currency);
  for (const id of plan.reverse) {
    await db.query(`INSERT INTO ledger_entry (tenant_id, contract_id, agent_id, agent_version_id, kpi_id, period_date, entry_type, component, amount, currency, amount_reporting,
        quantity, unit, method, confidence, sub_agent_id, source_refs, reverses_entry_id, reason, created_by)
      SELECT tenant_id, contract_id, agent_id, agent_version_id, kpi_id, period_date, entry_type, component, -amount, currency, -amount_reporting, quantity, unit, method, confidence, sub_agent_id,
        jsonb_build_array(jsonb_build_object('type','ledger_entry','id',entry_id)) || source_refs, entry_id, 'recomputed from updated evidence', 'value-engine'
      FROM ledger_entry WHERE entry_id = $1 AND period_date = $2`, [id, day]);
  }
  for (const e of plan.post) {
    await db.query(`INSERT INTO ledger_entry (tenant_id, contract_id, agent_id, agent_version_id, kpi_id, period_date, entry_type, component, amount, currency, amount_reporting,
        quantity, unit, method, confidence, source_refs, sub_agent_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [tenantId, contract.contract_id, contract.agent_id, version?.agent_version_id ?? null, e.kpi_id, day, e.entry_type, e.component, e.amount, e.currency,
        Math.round(e.amount * rate * 10000) / 10000, e.quantity, e.unit, e.method, e.confidence, JSON.stringify(e.source_refs), e.sub_agent_id ?? null]);
  }
  const snap = await refreshSnapshot(db, tenantId, contract, day, kpis);
  return { day, posted: plan.post.length, reversed: plan.reverse.length, net_value: snap.net_value };
}

/** value_snapshot is derived and rebuildable from the ledger. */
export async function refreshSnapshot(db: Db, tenantId: string, contract: any, day: string, kpis?: KpiInput[]) {
  // Use only active (unreversed) entries so cancelled reversal pairs do not distort amount-weighted confidence.
  const entries = await many(db, `SELECT e.entry_type, e.component, e.amount, e.confidence, e.method
    FROM ledger_entry e
    WHERE e.contract_id = $1 AND e.period_date = $2 AND e.reverses_entry_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM ledger_entry r WHERE r.reverses_entry_id = e.entry_id AND r.period_date = e.period_date)`,
    [contract.contract_id, day]);
  const targetDaily = Number(contract.target_net_value_monthly) / daysInMonth(monthOf(day));
  const s = snapshotOf(entries.map((e) => ({ ...e, amount: Number(e.amount), confidence: Number(e.confidence) })), targetDaily);
  let volume = kpis ? (kpis.find((k) => k.role === 'primary')?.measured ?? 0) : null;
  if (volume === null) {
    const existing = await one(db, `SELECT volume FROM value_snapshot WHERE agent_id = $1 AND period_date = $2`, [contract.agent_id, day]);
    volume = Number(existing?.volume ?? 0);
  }
  const estimated = contract.attribution_method === 'modelled' || entries.some((e) => e.method === 'declared' && e.entry_type === 'benefit');
  await db.query(`INSERT INTO value_snapshot (tenant_id, agent_id, contract_id, period_date, benefit, benefit_by_kpi, cost_by_component, cost_total, net_value, target_daily, pct_target, confidence, volume, estimated, computed_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, now())
    ON CONFLICT (tenant_id, agent_id, period_date) DO UPDATE SET contract_id = EXCLUDED.contract_id, benefit = EXCLUDED.benefit, benefit_by_kpi = EXCLUDED.benefit_by_kpi,
      cost_by_component = EXCLUDED.cost_by_component, cost_total = EXCLUDED.cost_total, net_value = EXCLUDED.net_value, target_daily = EXCLUDED.target_daily,
      pct_target = EXCLUDED.pct_target, confidence = EXCLUDED.confidence, volume = EXCLUDED.volume, estimated = EXCLUDED.estimated, computed_at = now()`,
    [tenantId, contract.agent_id, contract.contract_id, day, s.benefit, s.benefit_by_kpi, s.cost_by_component, s.cost_total, s.net_value, targetDaily, s.pct_target, s.confidence, volume, estimated]);
  return s;
}

export async function computeContractRange(db: Db, tenantId: string, contractId: string, from: string, to: string): Promise<DayResult[]> {
  const c = await one(db, `SELECT * FROM intent_contract WHERE contract_id = $1`, [contractId]);
  if (!c) throw notFound('Contract');
  const start = c.approved_at && isoDate(new Date(c.approved_at)) > from ? isoDate(new Date(c.approved_at)) : from;
  const out: DayResult[] = [];
  for (const d of eachDay(start, to)) out.push(await computeContractDay(db, tenantId, c, d));
  const total = out.reduce((a, r) => a + r.net_value, 0);
  if (out.some((r) => r.posted || r.reversed)) await emit(db, tenantId, 'ledger.updated', `contracts/${contractId}`, { contract_id: contractId, agent_id: c.agent_id, from: start, to, net_value: Math.round(total * 100) / 100 });
  return out;
}

/** Period close (section 8.4): totals frozen; afterwards only approved corrections. */
export async function closePeriod(db: Db, tenantId: string, period: string, actorId: string) {
  const existing = await one(db, `SELECT status FROM ledger_period WHERE period = $1`, [period]);
  if (existing?.status === 'closed') throw conflict(`${period} is already closed`);
  const totals = await one(db, `SELECT coalesce(sum(amount_reporting) FILTER (WHERE entry_type = 'benefit'), 0) AS benefit,
      coalesce(sum(amount_reporting) FILTER (WHERE entry_type = 'cost'), 0) AS cost, count(*)::int AS entries
    FROM ledger_entry WHERE period_date >= ($1 || '-01')::date AND period_date < ($1 || '-01')::date + interval '1 month'`, [period]);
  const t = { benefit: Number(totals.benefit), cost: Number(totals.cost), net_value: Number(totals.benefit) - Number(totals.cost), entries: totals.entries };
  await db.query(`INSERT INTO ledger_period (tenant_id, period, status, closed_at, closed_by, totals) VALUES ($1,$2,'closed',now(),$3,$4)
    ON CONFLICT (tenant_id, period) DO UPDATE SET status = 'closed', closed_at = now(), closed_by = $3, totals = $4`, [tenantId, period, actorId, t]);
  await emit(db, tenantId, 'ledger.period_closed', `ledger/${period}`, { period, ...t });
  return { period, status: 'closed', totals: t };
}

export const yesterday = () => isoDate(addDays(new Date(), -1));
export const firstOfMonth = (d: string) => `${d.slice(0, 7)}-01`;
export { parseDate };
