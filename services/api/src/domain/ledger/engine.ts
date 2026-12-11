/**
 * Value engine (FR-LED-03, section 8.3). Pure functions, no I/O.
 *
 *   NV(a,t) = Σ_k Q(k,t) · U(k) · c(k,t) − (C_model + C_cloud + C_licence + C_hitl + C_platform + C_build / L)
 *
 * Amounts are computed in integer units of 1/10000 so daily figures add up exactly.
 */
import { toUnits, fromUnits } from '../../lib/money.js';

export type Method = 'direct' | 'baseline' | 'holdout' | 'modelled';
export type CostComponent = 'model' | 'cloud' | 'licence' | 'hitl' | 'platform' | 'build';
export const COST_COMPONENTS: CostComponent[] = ['model', 'cloud', 'licence', 'hitl', 'platform', 'build'];

/** Default confidence per attribution method (section 8.4), adjustable per tenant. */
export const DEFAULT_CONFIDENCE = { direct: 0.95, holdout: 0.85, baseline: 0.7, declared: 0.5, modelled: 0.4 };
export type ConfidenceTable = typeof DEFAULT_CONFIDENCE;

export interface SourceRef { type: string; id: string; count?: number }

export interface KpiInput {
  kpi_id: string;
  role: 'primary' | 'secondary' | 'guard';
  name: string;
  unit: string;
  direction: 'increase' | 'decrease';
  unit_value: number | null;
  currency: string;
  method: Method;
  coefficient?: number | null;
  /** Measured quantity for the day (count, or sum of a field). */
  measured: number;
  /** Baseline per day (baseline method), already volume-normalised by the loader when needed. */
  baseline?: number | null;
  /** Holdout: control quantity scaled to the treatment population. */
  control_scaled?: number | null;
  modelled_factor?: number | null;
  source_refs: SourceRef[];
}

export interface CostInput {
  component: CostComponent;
  amount: number;
  currency: string;
  quantity?: number | null;
  unit?: string | null;
  method: string;
  confidence: number;
  source_refs: SourceRef[];
  /** Multi-agent systems: cost of work a sub-agent did for this (orchestrator) agent. */
  sub_agent_id?: string | null;
}

export interface EntryDraft {
  entry_type: 'benefit' | 'cost';
  component: string;           // kpi name for benefits, cost component otherwise
  kpi_id: string | null;
  amount: number;              // in contract currency; costs are positive amounts
  currency: string;
  quantity: number | null;
  unit: string | null;
  method: string;
  confidence: number;
  source_refs: SourceRef[];
  sub_agent_id?: string | null;
}

/** Attributable quantity Q for one KPI and its coefficient c. */
export function attributableQuantity(k: KpiInput): { q: number; c: number; confidence: (t: ConfidenceTable) => number } {
  const coeff = k.coefficient ?? 1;
  switch (k.method) {
    case 'direct':
      return { q: Math.max(0, k.measured), c: coeff, confidence: (t) => t.direct };
    case 'baseline': {
      const base = k.baseline ?? 0;
      const delta = k.direction === 'increase' ? k.measured - base : base - k.measured;
      return { q: delta, c: coeff, confidence: (t) => t.baseline };
    }
    case 'holdout': {
      const delta = k.measured - (k.control_scaled ?? 0);
      return { q: k.direction === 'increase' ? delta : -delta, c: coeff, confidence: (t) => t.holdout };
    }
    case 'modelled':
      return { q: Math.max(0, k.measured) * (k.modelled_factor ?? 1), c: coeff, confidence: (t) => t.modelled };
  }
}

export function benefitEntries(kpis: KpiInput[], conf: ConfidenceTable = DEFAULT_CONFIDENCE): EntryDraft[] {
  const out: EntryDraft[] = [];
  for (const k of kpis) {
    if (k.role === 'guard' || k.unit_value === null || k.unit_value === undefined) continue;
    const { q, c, confidence } = attributableQuantity(k);
    if (q === 0 || k.source_refs.length === 0) continue;
    const amount = fromUnits(Math.round(q * c * toUnits(k.unit_value)));
    out.push({
      entry_type: 'benefit', component: k.name, kpi_id: k.kpi_id, amount, currency: k.currency, quantity: q, unit: k.unit,
      method: k.method, confidence: confidence(conf), source_refs: k.source_refs
    });
  }
  return out;
}

export function costEntries(costs: CostInput[], included: CostComponent[]): EntryDraft[] {
  // One entry per component, and per sub-agent for work delegated by a multi-agent orchestrator.
  const totals = new Map<string, { component: CostComponent; sub: string | null; units: number; qty: number | null; refs: SourceRef[]; conf: number; method: string; unit: string | null; currency: string; weight: number }>();
  for (const c of costs) {
    if (!included.includes(c.component) || c.amount === 0) continue;
    const sub = c.sub_agent_id ?? null;
    const k = `${c.component}|${sub ?? ''}`;
    const t = totals.get(k) ?? { component: c.component, sub, units: 0, qty: null, refs: [], conf: 0, method: c.method, unit: c.unit ?? null, currency: c.currency, weight: 0 };
    const u = toUnits(c.amount);
    t.units += u;
    t.qty = c.quantity === null || c.quantity === undefined ? t.qty : (t.qty ?? 0) + c.quantity;
    t.refs.push(...c.source_refs);
    t.conf += c.confidence * Math.abs(u);
    t.weight += Math.abs(u);
    if (t.method !== c.method) t.method = 'mixed';
    totals.set(k, t);
  }
  return [...totals.values()].filter((t) => t.units !== 0 && t.refs.length).map((t) => ({
    entry_type: 'cost', component: t.component, kpi_id: null, amount: fromUnits(t.units), currency: t.currency, quantity: t.qty, unit: t.unit,
    method: t.method, confidence: round2(t.weight ? t.conf / t.weight : 0), source_refs: t.refs, ...(t.sub ? { sub_agent_id: t.sub } : {})
  }));
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface Snapshot {
  benefit: number;
  benefit_by_kpi: Record<string, number>;
  cost_by_component: Record<string, number>;
  cost_total: number;
  net_value: number;
  pct_target: number | null;
  confidence: number;
}

/** Net value, percentage of target and amount-weighted confidence from entries. */
export function snapshotOf(entries: Pick<EntryDraft, 'entry_type' | 'component' | 'amount' | 'confidence'>[], targetNetValue: number): Snapshot {
  let benefitU = 0, costU = 0, confNum = 0, confDen = 0;
  const byKpi: Record<string, number> = {};
  const byComp: Record<string, number> = {};
  for (const e of entries) {
    const u = toUnits(e.amount);
    if (e.entry_type === 'benefit') { benefitU += u; byKpi[e.component] = fromUnits(toUnits(byKpi[e.component] ?? 0) + u); }
    else { costU += u; byComp[e.component] = fromUnits(toUnits(byComp[e.component] ?? 0) + u); }
    confNum += e.confidence * Math.abs(u);
    confDen += Math.abs(u);
  }
  const net = fromUnits(benefitU - costU);
  return {
    benefit: fromUnits(benefitU), benefit_by_kpi: byKpi, cost_by_component: byComp, cost_total: fromUnits(costU), net_value: net,
    pct_target: targetNetValue ? Math.round((net / targetNetValue) * 10000) / 10000 : null,
    confidence: confDen ? round2(confNum / confDen) : 0
  };
}

/**
 * Spread a monthly amount over the days of the month so that the days sum exactly to the
 * amount (remainder on the last day).
 */
export function prorateMonthly(amount: number, daysInMonth: number, dayOfMonth: number): number {
  const total = toUnits(amount);
  const per = Math.trunc(total / daysInMonth);
  return fromUnits(dayOfMonth === daysInMonth ? total - per * (daysInMonth - 1) : per);
}

/** Amortised build cost for one month (C_build / L). */
export const monthlyBuildCost = (buildCost: number, lifeMonths: number) => fromUnits(Math.round(toUnits(buildCost) / lifeMonths));

export interface Reconcile { reverse: string[]; post: EntryDraft[] }

/**
 * Append-only recompute (FR-LED-04): compare desired entries with the active entries for the
 * same (type, component, kpi, sub-agent) and emit reversals plus new entries only where figures changed.
 */
export function reconcileEntries(active: { entry_id: string; entry_type: string; component: string; kpi_id: string | null; amount: number; sub_agent_id?: string | null }[], desired: EntryDraft[]): Reconcile {
  const key = (e: { entry_type: string; component: string; kpi_id: string | null; sub_agent_id?: string | null }) => `${e.entry_type}|${e.component}|${e.kpi_id ?? ''}|${e.sub_agent_id ?? ''}`;
  const activeBy = new Map<string, { ids: string[]; units: number }>();
  for (const a of active) {
    const k = key(a);
    const v = activeBy.get(k) ?? { ids: [], units: 0 };
    v.ids.push(a.entry_id); v.units += toUnits(a.amount);
    activeBy.set(k, v);
  }
  const out: Reconcile = { reverse: [], post: [] };
  const seen = new Set<string>();
  for (const d of desired) {
    const k = key(d);
    seen.add(k);
    const cur = activeBy.get(k);
    if (cur && cur.units === toUnits(d.amount)) continue;
    if (cur) out.reverse.push(...cur.ids);
    out.post.push(d);
  }
  for (const [k, v] of activeBy) if (!seen.has(k) && v.units !== 0) out.reverse.push(...v.ids);
  return out;
}
