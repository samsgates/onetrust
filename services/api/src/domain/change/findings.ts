import type { Db } from '../../db/pool.js';
import { one, many } from '../../db/pool.js';
import { telemetry } from '../../services/clickhouse.js';
import { emit } from '../../services/outbox.js';
import { notify } from '../../services/notifications.js';
import { isoDate, addDays } from '../../lib/time.js';

export interface FindingInput {
  agent_id: string | null; type: string; severity: 'low' | 'medium' | 'high' | 'critical'; title: string; detail: string;
  metrics?: Record<string, unknown>; evidence_refs?: unknown[]; dedupe?: string;
}

/** Upsert an open finding; returns true when it is new. */
export async function raiseFinding(db: Db, tenantId: string, f: FindingInput): Promise<boolean> {
  const key = f.dedupe ?? `${f.type}:${f.agent_id ?? 'tenant'}`;
  const r = await db.query(`INSERT INTO finding (tenant_id, agent_id, type, severity, title, detail, metrics, evidence_refs, dedupe_key)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (tenant_id, dedupe_key) WHERE status IN ('open','acknowledged')
    DO UPDATE SET severity = EXCLUDED.severity, detail = EXCLUDED.detail, metrics = EXCLUDED.metrics, title = EXCLUDED.title
    RETURNING finding_id, (xmax = 0) AS inserted`, [tenantId, f.agent_id, f.type, f.severity, f.title, f.detail, f.metrics ?? {}, JSON.stringify(f.evidence_refs ?? []), key]);
  const row = r.rows[0];
  if (row?.inserted) {
    await emit(db, tenantId, 'finding.created', `findings/${row.finding_id}`, { finding_id: row.finding_id, agent_id: f.agent_id, type: f.type, severity: f.severity, title: f.title });
    if (f.severity === 'high' || f.severity === 'critical') {
      const owner = f.agent_id ? await one(db, `SELECT u.user_id FROM agent a JOIN app_user u ON u.person_id = a.owner_id WHERE a.agent_id = $1`, [f.agent_id]) : null;
      await notify(db, tenantId, { kind: 'finding', title: f.title, body: f.detail, severity: f.severity, userId: owner?.user_id ?? null, role: owner ? null : 'governance_lead',
        link: f.agent_id ? `/agents/${f.agent_id}?tab=changes` : '/changes', subjectType: 'finding', subjectId: row.finding_id });
    }
  }
  return !!row?.inserted;
}

/** Resolve open findings of the given types for agents where the condition no longer holds. */
async function autoResolve(db: Db, type: string, stillTrue: Set<string>) {
  const open = await many(db, `SELECT finding_id, agent_id FROM finding WHERE type = $1 AND status IN ('open','acknowledged')`, [type]);
  for (const f of open) if (f.agent_id && !stillTrue.has(f.agent_id)) await db.query(`UPDATE finding SET status = 'resolved', resolved_at = now() WHERE finding_id = $1`, [f.finding_id]);
}

const money = (n: number, cur = 'USD') => `${cur} ${Math.round(n).toLocaleString('en-US')}`;

/**
 * Rule-based detectors (FR-CHG-01, appendix 16.5 triggers). Runs daily per tenant and after
 * ledger updates. Anomalies and duplicates come from the intelligence service.
 */
export async function detectFindings(db: Db, tenantId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const bump = (t: string, isNew: boolean) => { if (isNew) counts[t] = (counts[t] ?? 0) + 1; };
  const today = isoDate(new Date());
  const monthStart = `${today.slice(0, 7)}-01`;

  // Cost caps at 80 % and 100 % of the monthly cap.
  const caps = await many(db, `SELECT c.agent_id, a.name, c.cost_cap_monthly, c.currency, coalesce(sum(s.cost_total), 0) AS mtd
    FROM intent_contract c JOIN agent a ON a.agent_id = c.agent_id LEFT JOIN value_snapshot s ON s.agent_id = c.agent_id AND s.period_date >= $1
    WHERE c.status = 'approved' AND c.cost_cap_monthly IS NOT NULL GROUP BY c.agent_id, a.name, c.cost_cap_monthly, c.currency`, [monthStart]);
  const over80 = new Set<string>(), over100 = new Set<string>();
  for (const c of caps) {
    const pct = Number(c.mtd) / Number(c.cost_cap_monthly);
    if (pct >= 1) { over100.add(c.agent_id); bump('over_cap_100', await raiseFinding(db, tenantId, { agent_id: c.agent_id, type: 'over_cap_100', severity: 'high', title: `${c.name} is over its cost cap`, detail: `Month-to-date cost ${money(Number(c.mtd), c.currency)} against a cap of ${money(Number(c.cost_cap_monthly), c.currency)}. The gateway throttles calls at 100 %.`, metrics: { pct, mtd: Number(c.mtd), cap: Number(c.cost_cap_monthly) }, dedupe: `over_cap_100:${c.agent_id}:${today.slice(0, 7)}` })); }
    else if (pct >= 0.8) { over80.add(c.agent_id); bump('over_cap_80', await raiseFinding(db, tenantId, { agent_id: c.agent_id, type: 'over_cap_80', severity: 'medium', title: `${c.name} has used ${Math.round(pct * 100)} % of its cost cap`, detail: `Month-to-date cost ${money(Number(c.mtd), c.currency)}; at 90 % calls route to the fallback model.`, metrics: { pct }, dedupe: `over_cap_80:${c.agent_id}:${today.slice(0, 7)}` })); }
  }

  // Below target: net value under 50 % of target for 2 closed periods (16.5), or month-to-date pace under 50 %.
  const below = await many(db, `WITH m AS (
      SELECT s.agent_id, date_trunc('month', s.period_date) AS m, sum(s.net_value) AS nv, sum(s.target_daily) AS target
      FROM value_snapshot s WHERE s.period_date >= date_trunc('month', now()) - interval '2 months' AND s.period_date < date_trunc('month', now()) GROUP BY 1, 2)
    SELECT m.agent_id, a.name, count(*) AS periods, sum(m.nv) AS nv, sum(m.target) AS target FROM m JOIN agent a ON a.agent_id = m.agent_id
    WHERE m.target > 0 AND m.nv < 0.5 * m.target GROUP BY m.agent_id, a.name HAVING count(*) >= 2`);
  const belowSet = new Set<string>();
  for (const b of below) { belowSet.add(b.agent_id); bump('below_target', await raiseFinding(db, tenantId, { agent_id: b.agent_id, type: 'below_target', severity: 'high', title: `${b.name} is below target`, detail: `Net value was under half of target for the last two months (${money(Number(b.nv))} against ${money(Number(b.target))}).`, metrics: { net_value: Number(b.nv), target: Number(b.target) } })); }
  await autoResolve(db, 'below_target', belowSet);

  // Low value confidence.
  const lowConf = await many(db, `SELECT s.agent_id, a.name, avg(s.confidence) AS conf FROM value_snapshot s JOIN agent a ON a.agent_id = s.agent_id
    WHERE s.period_date >= now() - interval '14 days' GROUP BY s.agent_id, a.name HAVING avg(s.confidence) < 0.6`);
  const lowSet = new Set<string>(lowConf.map((l) => l.agent_id));
  for (const l of lowConf) bump('low_value_confidence', await raiseFinding(db, tenantId, { agent_id: l.agent_id, type: 'low_value_confidence', severity: 'low', title: `Value for ${l.name} has low confidence`, detail: `Average confidence ${Number(l.conf).toFixed(2)}. Link outcomes through the outcome reference attribute or a holdout group.` }));
  await autoResolve(db, 'low_value_confidence', lowSet);

  // HITL heavy: HITL minutes per run above contract assumption by 50 %.
  const hitl = await many(db, `SELECT c.agent_id, a.name, (c.hitl->>'minutes_per_run')::numeric AS assumed, sum(h.minutes) AS minutes, count(DISTINCT h.run_id) AS runs
    FROM intent_contract c JOIN agent a ON a.agent_id = c.agent_id JOIN hitl_record h ON h.agent_id = c.agent_id AND h.occurred_at > now() - interval '30 days'
    WHERE c.status = 'approved' AND c.hitl ? 'minutes_per_run' GROUP BY c.agent_id, a.name, c.hitl`);
  const hitlSet = new Set<string>();
  for (const h of hitl) {
    const per = Number(h.runs) ? Number(h.minutes) / Number(h.runs) : 0;
    if (per > 1.5 * Number(h.assumed)) { hitlSet.add(h.agent_id); bump('hitl_heavy', await raiseFinding(db, tenantId, { agent_id: h.agent_id, type: 'hitl_heavy', severity: 'medium', title: `${h.name} needs more human time than planned`, detail: `${per.toFixed(1)} minutes per run against ${Number(h.assumed).toFixed(1)} assumed in the contract.`, metrics: { minutes_per_run: per, assumed: Number(h.assumed) } })); }
  }
  await autoResolve(db, 'hitl_heavy', hitlSet);

  // Orphaned: owner inactive in the HR feed, or platform no longer reports the agent.
  const orphans = await many(db, `SELECT a.agent_id, a.name, p.display_name, p.status AS owner_status, a.orphaned_at FROM agent a LEFT JOIN person p ON p.person_id = a.owner_id
    WHERE a.lifecycle_state NOT IN ('Retired') AND (a.owner_id IS NULL AND a.lifecycle_state NOT IN ('Discovered','Intake') OR p.status IN ('inactive','left') OR a.orphaned_at IS NOT NULL)`);
  const orphanSet = new Set<string>(orphans.map((o) => o.agent_id));
  for (const o of orphans) bump('orphaned', await raiseFinding(db, tenantId, { agent_id: o.agent_id, type: 'orphaned', severity: 'high', title: `${o.name} has no active owner`, detail: o.orphaned_at ? 'The source platform no longer reports this agent.' : o.display_name ? `${o.display_name} is ${o.owner_status} in the directory.` : 'No owner is assigned.' }));
  await autoResolve(db, 'orphaned', orphanSet);

  // Recertification due within 14 days.
  const recert = await many(db, `SELECT agent_id, name, recertify_due FROM agent WHERE lifecycle_state IN ('Approved','Active','Restricted','Paused') AND recertify_due <= $1`, [isoDate(addDays(new Date(), 14))]);
  for (const a of recert) bump('recertification_due', await raiseFinding(db, tenantId, { agent_id: a.agent_id, type: 'recertification_due', severity: a.recertify_due < today ? 'high' : 'low', title: `${a.name} is due for recertification`, detail: `Due ${a.recertify_due}.`, dedupe: `recert:${a.agent_id}:${a.recertify_due}` }));

  // Integration depth gap: tier 1 or 2 agents without traces.
  const depth = await many(db, `SELECT agent_id, name, integration_depth, risk_tier FROM agent WHERE risk_tier <= 2 AND integration_depth IN ('D0','D1') AND lifecycle_state IN ('Approved','Active','Restricted')`);
  for (const a of depth) bump('depth_gap', await raiseFinding(db, tenantId, { agent_id: a.agent_id, type: 'depth_gap', severity: 'medium', title: `${a.name} is tier ${a.risk_tier} but only at ${a.integration_depth}`, detail: 'Tier 1 and 2 agents should send traces (D2) or route through the gateway (D3).' }));
  await autoResolve(db, 'depth_gap', new Set(depth.map((d) => d.agent_id)));

  if (telemetry().available()) await telemetryFindings(db, tenantId, bump);
  return counts;
}

async function telemetryFindings(db: Db, tenantId: string, bump: (t: string, n: boolean) => void) {
  const agents = await many(db, `SELECT agent_id, name, lifecycle_state, tools, models, created_at FROM agent WHERE lifecycle_state IN ('Active','Restricted','Approved')`);
  const by = new Map(agents.map((a) => [a.agent_id, a]));
  const t = { tenant_id: tenantId };
  const stats = await telemetry().query<any>(`SELECT agent_id,
      sumIf(runs, hour >= now() - INTERVAL 30 DAY) AS runs30, sumIf(runs, hour >= now() - INTERVAL 7 DAY) AS runs7,
      sumIf(tokens_in, hour >= now() - INTERVAL 7 DAY) / nullIf(sumIf(runs, hour >= now() - INTERVAL 7 DAY), 0) AS in_per_run7,
      sumIf(tokens_in, hour < now() - INTERVAL 7 DAY) / nullIf(sumIf(runs, hour < now() - INTERVAL 7 DAY), 0) AS in_per_run_base,
      sumIf(quality_sum, hour >= now() - INTERVAL 7 DAY) / nullIf(sumIf(quality_n, hour >= now() - INTERVAL 7 DAY), 0) AS q7,
      sumIf(quality_sum, hour < now() - INTERVAL 7 DAY) / nullIf(sumIf(quality_n, hour < now() - INTERVAL 7 DAY), 0) AS qbase,
      sumIf(cost, hour >= now() - INTERVAL 30 DAY) / nullIf(sumIf(outcomes, hour >= now() - INTERVAL 30 DAY), 0) AS cost_per_outcome
    FROM agent_hourly WHERE tenant_id = {tenant_id:UUID} AND hour >= now() - INTERVAL 37 DAY GROUP BY agent_id`, t);
  const seen = new Set(stats.map((s) => s.agent_id));
  const idle = new Set<string>(), bloat = new Set<string>(), drift = new Set<string>();
  // Idle: no runs in 30 days for agents older than 30 days.
  for (const a of agents) {
    const s = stats.find((x) => x.agent_id === a.agent_id);
    if (a.lifecycle_state === 'Active' && Date.now() - new Date(a.created_at).getTime() > 30 * 86400_000 && (!s || Number(s.runs30) === 0)) {
      idle.add(a.agent_id);
      bump('idle', await raiseFinding(db, tenantId, { agent_id: a.agent_id, type: 'idle', severity: 'medium', title: `${a.name} has not run in 30 days`, detail: 'Retire or pause it and release licences and capacity.' }));
    }
  }
  for (const s of stats) {
    const a = by.get(s.agent_id); if (!a) continue;
    if (s.in_per_run_base && s.in_per_run7 && Number(s.in_per_run7) > 1.3 * Number(s.in_per_run_base)) {
      bloat.add(a.agent_id);
      bump('prompt_bloat', await raiseFinding(db, tenantId, { agent_id: a.agent_id, type: 'prompt_bloat', severity: 'low', title: `Input tokens per run for ${a.name} are up ${Math.round((Number(s.in_per_run7) / Number(s.in_per_run_base) - 1) * 100)} %`, detail: 'Compared with the 30-day baseline. Review retrieval top-k and prompt length; enable caching.', metrics: { recent: Number(s.in_per_run7), baseline: Number(s.in_per_run_base) } }));
    }
    if (s.qbase && s.q7 && Number(s.q7) < 0.9 * Number(s.qbase)) {
      drift.add(a.agent_id);
      bump('quality_drift', await raiseFinding(db, tenantId, { agent_id: a.agent_id, type: 'quality_drift', severity: 'high', title: `Quality for ${a.name} dropped ${Math.round((1 - Number(s.q7) / Number(s.qbase)) * 100)} %`, detail: `Seven-day quality ${Number(s.q7).toFixed(2)} against a baseline of ${Number(s.qbase).toFixed(2)}.` }));
    }
  }
  await autoResolve(db, 'idle', idle); await autoResolve(db, 'prompt_bloat', bloat); await autoResolve(db, 'quality_drift', drift);

  // Runaway loop: tool calls per run above mean + 3 standard deviations (last 24h vs 30 days).
  const loops = await telemetry().query<any>(`SELECT agent_id, maxIf(tool_calls, start_ts >= now() - INTERVAL 1 DAY) AS max_recent, avg(tool_calls) AS mean, stddevPop(tool_calls) AS sd, countIf(start_ts >= now() - INTERVAL 1 DAY) AS recent
    FROM runs WHERE tenant_id = {tenant_id:UUID} AND start_ts >= now() - INTERVAL 30 DAY GROUP BY agent_id HAVING recent > 0 AND sd > 0 AND max_recent > mean + 3 * sd AND max_recent >= 10`, t);
  for (const l of loops) { const a = by.get(l.agent_id); if (a) bump('runaway_loop', await raiseFinding(db, tenantId, { agent_id: a.agent_id, type: 'runaway_loop', severity: 'high', title: `${a.name} had a run with ${l.max_recent} tool calls`, detail: `The 30-day mean is ${Number(l.mean).toFixed(1)} (sd ${Number(l.sd).toFixed(1)}). Add a step budget and inspect traces.`, dedupe: `runaway_loop:${a.agent_id}:${isoDate(new Date())}` })); }

  // Guardrail friction: share of denied or redacted decisions above 5 % (a proxy for false blocks until feedback is labelled).
  const friction = await telemetry().query<any>(`SELECT agent_id, uniqExactIf(decision_id, decision IN ('deny','redact')) / uniqExact(decision_id) AS rate, uniqExact(decision_id) AS n
    FROM guardrail_events WHERE tenant_id = {tenant_id:UUID} AND ts >= now() - INTERVAL 7 DAY GROUP BY agent_id HAVING n >= 100 AND rate > 0.05`, t);
  const fr = new Set<string>();
  for (const f of friction) { const a = by.get(f.agent_id); if (a) { fr.add(a.agent_id); bump('guardrail_friction', await raiseFinding(db, tenantId, { agent_id: a.agent_id, type: 'guardrail_friction', severity: 'medium', title: `${Math.round(Number(f.rate) * 100)} % of ${a.name}'s calls are blocked or redacted`, detail: 'Tune detector thresholds in monitor mode and review recent blocks.' })); } }
  await autoResolve(db, 'guardrail_friction', fr);

  // Excess permissions: granted tools unused for 30 days.
  const used = await telemetry().query<any>(`SELECT agent_id, groupUniqArray(tool_name) AS tools FROM spans WHERE tenant_id = {tenant_id:UUID} AND tool_name != '' AND start_ts >= now() - INTERVAL 30 DAY GROUP BY agent_id`, t);
  const usedBy = new Map(used.map((u) => [u.agent_id, new Set<string>(u.tools)]));
  const excess = new Set<string>();
  for (const a of agents) {
    if (!seen.has(a.agent_id) || !(a.tools ?? []).length) continue;
    const u = usedBy.get(a.agent_id) ?? new Set<string>();
    const unused = (a.tools as string[]).filter((x) => !u.has(x));
    if (unused.length) { excess.add(a.agent_id); bump('excess_permissions', await raiseFinding(db, tenantId, { agent_id: a.agent_id, type: 'excess_permissions', severity: unused.length > 3 ? 'medium' : 'low', title: `${a.name} has ${unused.length} unused tool permission${unused.length > 1 ? 's' : ''}`, detail: `Unused for 30 days: ${unused.slice(0, 10).join(', ')}.`, metrics: { unused } })); }
  }
  await autoResolve(db, 'excess_permissions', excess);

  // Model right-sizing input: cost per outcome above peer median by 50 % (used by the playbook).
  const cpo = stats.filter((s) => s.cost_per_outcome).map((s) => Number(s.cost_per_outcome)).sort((a, b) => a - b);
  const median = cpo.length ? cpo[Math.floor(cpo.length / 2)] : 0;
  await db.query(`UPDATE tenant SET settings = jsonb_set(settings, '{peer_cost_per_outcome_median}', to_jsonb($2::numeric)) WHERE tenant_id = $1`, [tenantId, median]);
}
