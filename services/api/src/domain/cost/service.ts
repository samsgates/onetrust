import { parse as parseCsv } from 'csv-parse/sync';
import type { Db } from '../../db/pool.js';
import { one, many } from '../../db/pool.js';
import { sha256 } from '../../lib/crypto.js';
import { canonicalJson } from '../../lib/canonical.js';
import { badRequest } from '../../lib/errors.js';
import { brand } from '../../brand.js';

/** Normalised cost row (FOCUS 1.x column names, section 8.1 / FR-TEL-04). */
export interface CostRow {
  source: string; account?: string; resource_id?: string; service?: string; usage_type?: string; model?: string;
  quantity?: number; billed_cost: number; effective_cost: number; currency: string;
  charge_period_start: string; charge_period_end: string; tags: Record<string, string>; component: 'model' | 'cloud' | 'licence'; is_invoice?: boolean;
}

const MODEL_SERVICES = /openai|anthropic|bedrock|vertex ai|gemini|cognitive services|azure ai|mistral|cohere/i;

function parseTags(v: unknown): Record<string, string> {
  if (!v) return {};
  if (typeof v === 'object') return v as Record<string, string>;
  const s = String(v).trim();
  if (!s) return {};
  try { const o = JSON.parse(s); if (o && typeof o === 'object') return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, String(x)])); } catch { /* not JSON */ }
  // "key1=value1;key2=value2" or "key1:value1,key2:value2"
  return Object.fromEntries(s.split(/[;,]/).map((kv) => kv.split(/[=:]/)).filter((p) => p.length >= 2).map(([k, ...v]) => [k.trim(), v.join(':').trim()]));
}

/** Parse a FOCUS CSV export (AWS CUR 2.0 FOCUS, Azure Cost Management FOCUS, GCP FOCUS BigQuery export). */
export function parseFocusCsv(csv: string, source: string): CostRow[] {
  let records: Record<string, string>[];
  try {
    records = parseCsv(csv, { columns: true, skip_empty_lines: true, bom: true, relax_column_count: true, trim: true });
  } catch (e: any) {
    throw badRequest(`Invalid FOCUS CSV: ${e?.message ?? 'parse error'}`);
  }
  if (!records.length) return [];
  const cols = Object.keys(records[0]);
  const need = ['BilledCost', 'ChargePeriodStart', 'ChargePeriodEnd'];
  const missing = need.filter((c) => !cols.includes(c));
  if (missing.length) throw badRequest(`Not a FOCUS file: missing ${missing.join(', ')}`);
  return records.map((r, i) => {
    const rowNo = i + 2;
    const billed = Number(r.BilledCost);
    if (!Number.isFinite(billed)) throw badRequest(`Row ${rowNo}: BilledCost is not a number`);
    const effective = r.EffectiveCost !== undefined && r.EffectiveCost !== '' ? Number(r.EffectiveCost) : billed;
    if (!Number.isFinite(effective)) throw badRequest(`Row ${rowNo}: EffectiveCost is not a number`);
    const qty = r.ConsumedQuantity !== undefined && r.ConsumedQuantity !== '' ? Number(r.ConsumedQuantity) : undefined;
    if (qty !== undefined && !Number.isFinite(qty)) throw badRequest(`Row ${rowNo}: ConsumedQuantity is not a number`);
    const start = new Date(r.ChargePeriodStart);
    const end = new Date(r.ChargePeriodEnd);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw badRequest(`Row ${rowNo}: invalid ChargePeriodStart or ChargePeriodEnd`);
    if (start.getTime() > end.getTime()) throw badRequest(`Row ${rowNo}: ChargePeriodStart must be on or before ChargePeriodEnd`);
    const service = r.ServiceName || r.ServiceCategory || '';
    const sku = r.SkuDescription || r.ChargeDescription || '';
    const component: CostRow['component'] = r.ChargeCategory === 'Purchase' && /licen[cs]e|subscription|seat/i.test(sku) ? 'licence'
      : MODEL_SERVICES.test(`${service} ${sku}`) || r.ServiceCategory === 'AI and Machine Learning' ? 'model' : 'cloud';
    return {
      source, account: r.SubAccountId || r.BillingAccountId, resource_id: r.ResourceId || undefined, service, usage_type: r.ChargeDescription || r.SkuId,
      model: r['x_Model'] || r['x_ModelName'] || undefined, quantity: qty,
      billed_cost: billed, effective_cost: effective, currency: (r.BillingCurrency || 'USD').toUpperCase(),
      charge_period_start: start.toISOString(), charge_period_end: end.toISOString(),
      tags: parseTags(r.Tags), component, is_invoice: r['x_IsInvoice'] === 'true'
    };
  });
}

export interface Allocation { agent_id: string | null; bu_id: string | null; method: string; rule_id: string | null; component?: CostRow['component'] | null }

/** Allocation order: agent tag, explicit rule (by priority), unallocated (FR-TEL-04). */
export async function allocate(_db: Db, row: CostRow, rules: any[], agentsBySlugOrId: Map<string, { agent_id: string; bu_id: string | null }>): Promise<Allocation> {
  const tagKey = brand.agentTagKey;
  const tagVal = row.tags[tagKey] ?? row.tags[`user:${tagKey}`] ?? row.tags[`tag:${tagKey}`];
  if (tagVal) {
    const a = agentsBySlugOrId.get(tagVal);
    if (a) return { agent_id: a.agent_id, bu_id: a.bu_id, method: 'tag', rule_id: null };
  }
  for (const rule of rules) {
    const m = rule.match ?? {};
    let ok = true;
    let dynamicAgent: { agent_id: string; bu_id: string | null } | undefined;
    if (m.tag_key) {
      const v = row.tags[m.tag_key];
      if (!v) ok = false;
      else if (m.tag_value && m.tag_value !== v) ok = false;
      else if (!rule.agent_id && !rule.bu_id) {
        dynamicAgent = agentsBySlugOrId.get(v);
        if (!dynamicAgent) ok = false;
      }
    }
    if (ok && m.resource_prefix && !(row.resource_id ?? '').toLowerCase().startsWith(String(m.resource_prefix).toLowerCase())) ok = false;
    if (ok && m.service && (row.service ?? '').toLowerCase() !== String(m.service).toLowerCase()) ok = false;
    if (ok && m.account && row.account !== m.account) ok = false;
    if (ok && m.model && row.model !== m.model) ok = false;
    if (!ok) continue;
    if (dynamicAgent) {
      return { agent_id: dynamicAgent.agent_id, bu_id: dynamicAgent.bu_id, method: 'rule', rule_id: rule.rule_id, component: rule.component ?? null };
    }
    if (rule.agent_id || rule.bu_id) {
      return { agent_id: rule.agent_id ?? null, bu_id: rule.bu_id ?? agentsBySlugOrId.get(rule.agent_id)?.bu_id ?? null, method: 'rule', rule_id: rule.rule_id, component: rule.component ?? null };
    }
  }
  return { agent_id: null, bu_id: null, method: 'unallocated', rule_id: null };
}

export async function loadAllocationContext(db: Db) {
  const rules = await many(db, `SELECT * FROM cost_allocation_rule WHERE active ORDER BY priority, created_at`);
  const agents = await many(db, `SELECT agent_id, slug, bu_id FROM agent WHERE lifecycle_state <> 'Retired' OR retired_at > now() - interval '90 days'`);
  const map = new Map<string, { agent_id: string; bu_id: string | null }>();
  for (const a of agents) { map.set(a.agent_id, a); map.set(a.slug, a); }
  return { rules, map };
}

/** Idempotent load: the same line (by content hash) is never stored twice. */
export async function importCostRows(db: Db, tenantId: string, rows: CostRow[], meta: { source: string; format: string; fileName?: string; createdBy: string }) {
  const imp = await one(db, `INSERT INTO cost_import (tenant_id, source, format, file_name, rows_read, created_by, status) VALUES ($1,$2,$3,$4,$5,$6,'running') RETURNING import_id`,
    [tenantId, meta.source, meta.format, meta.fileName ?? null, rows.length, meta.createdBy]);
  const ctx = await loadAllocationContext(db);
  let loaded = 0, unallocated = 0;
  for (const row of rows) {
    const hash = sha256(canonicalJson([row.source, row.account ?? null, row.resource_id ?? null, row.service ?? null, row.usage_type ?? null, row.charge_period_start, row.charge_period_end, row.billed_cost, row.effective_cost, row.quantity ?? null, row.tags]));
    const al = await allocate(db, row, ctx.rules, ctx.map);
    const component = al.component ?? row.component;
    const r = await db.query(`INSERT INTO cost_line (tenant_id, import_id, source, account, resource_id, service, usage_type, model, quantity, billed_cost, effective_cost, currency,
        charge_period_start, charge_period_end, tags, component, allocated_agent_id, allocated_bu_id, allocation_method, allocation_rule_id, is_invoice, line_hash)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) ON CONFLICT (tenant_id, line_hash) DO NOTHING`, [
      tenantId, imp.import_id, row.source, row.account ?? null, row.resource_id ?? null, row.service ?? null, row.usage_type ?? null, row.model ?? null, row.quantity ?? null,
      row.billed_cost, row.effective_cost, row.currency.toUpperCase(), row.charge_period_start, row.charge_period_end, row.tags, component, al.agent_id, al.bu_id, al.method, al.rule_id, row.is_invoice ?? false, hash]);
    if (r.rowCount) { loaded++; if (!al.agent_id) unallocated++; }
  }
  await db.query(`UPDATE cost_import SET rows_loaded = $2, rows_unallocated = $3, status = 'completed' WHERE import_id = $1`, [imp.import_id, loaded, unallocated]);
  return { import_id: imp.import_id, rows_read: rows.length, rows_loaded: loaded, rows_unallocated: unallocated, duplicates: rows.length - loaded };
}

/** Re-run allocation for unallocated lines after rules change. */
export async function reallocate(db: Db, sinceDays = 90) {
  const ctx = await loadAllocationContext(db);
  const lines = await many(db, `SELECT * FROM cost_line WHERE allocation_method IN ('unallocated','rule','tag') AND charge_period_start > now() - make_interval(days => $1)`, [sinceDays]);
  let changed = 0;
  for (const l of lines) {
    const al = await allocate(db, { ...l, tags: l.tags ?? {} }, ctx.rules, ctx.map);
    const nextComp = al.component ?? l.component;
    if (al.agent_id !== l.allocated_agent_id || al.bu_id !== l.allocated_bu_id || al.rule_id !== l.allocation_rule_id || al.method !== l.allocation_method || nextComp !== l.component) {
      await db.query(`UPDATE cost_line SET allocated_agent_id = $2, allocated_bu_id = $3, allocation_method = $4, allocation_rule_id = $5, component = $6 WHERE cost_line_id = $1`, [l.cost_line_id, al.agent_id, al.bu_id, al.method, al.rule_id, nextComp]);
      changed++;
    }
  }
  return { checked: lines.length, changed };
}
