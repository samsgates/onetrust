import type { Db } from '../../db/pool.js';
import { one, many } from '../../db/pool.js';
import { emit } from '../../services/outbox.js';
import { telemetry } from '../../services/clickhouse.js';

/**
 * Recommendation playbooks (appendix 16.5). Effect estimates are the documented starting
 * heuristics; the midpoint is used for ranking. Rank = expected monthly value change x confidence / effort.
 */
export interface Playbook {
  key: string; title: string; findingTypes: string[]; action_type: string; effort: 'low' | 'medium' | 'high'; confidence: number;
  effect: string;
  estimate(ctx: { monthlyCost: Record<string, number>; netValue: number; target: number; agent: any; finding: any }): number;
  proposed(agent: any, finding: any): Record<string, unknown>;
}

const EFFORT_WEIGHT = { low: 1, medium: 1.5, high: 2.5 };

export const PLAYBOOKS: Playbook[] = [
  { key: 'model_right_sizing', title: 'Try a smaller model on 10 % of traffic', findingTypes: ['over_cap_80', 'over_cap_100', 'model_cost_high'], action_type: 'experiment', effort: 'low', confidence: 0.7,
    effect: 'Model cost minus 40 to 70 %, quality guard must hold', estimate: ({ monthlyCost }) => (monthlyCost.model ?? 0) * 0.55,
    proposed: (a) => ({ variants: [{ key: 'control', weight: 0.9 }, { key: 'candidate', model: a.fallback_model ?? 'smaller-model', weight: 0.1 }], guard: { min_quality_ratio: 0.97, max_error_rate: 0.05 } }) },
  { key: 'prompt_bloat', title: 'Trim prompt and retrieval context; enable caching', findingTypes: ['prompt_bloat'], action_type: 'itsm_ticket', effort: 'medium', confidence: 0.6,
    effect: 'Token cost minus 15 to 40 %', estimate: ({ monthlyCost }) => (monthlyCost.model ?? 0) * 0.275, proposed: () => ({ ticket_type: 'change_request' }) },
  { key: 'runaway_loop', title: 'Add a step budget and inspect traces', findingTypes: ['runaway_loop'], action_type: 'policy_change', effort: 'low', confidence: 0.8,
    effect: 'Cost spike contained', estimate: ({ monthlyCost }) => (monthlyCost.model ?? 0) * 0.1, proposed: () => ({ policy_template: 'step_budget', max_tool_calls: 25 }) },
  { key: 'idle_agent', title: 'Retire or pause and release the licence', findingTypes: ['idle'], action_type: 'retire', effort: 'low', confidence: 0.9,
    effect: 'Licence and cloud cost removed', estimate: ({ monthlyCost }) => (monthlyCost.licence ?? 0) + (monthlyCost.cloud ?? 0) + (monthlyCost.platform ?? 0), proposed: () => ({}) },
  { key: 'duplicate_agents', title: 'Consolidate onto the best performer', findingTypes: ['duplicate'], action_type: 'manual', effort: 'high', confidence: 0.6,
    effect: 'Platform and licence cost minus one agent', estimate: ({ monthlyCost }) => (monthlyCost.licence ?? 0) + (monthlyCost.platform ?? 0) + (monthlyCost.cloud ?? 0), proposed: (_a, f) => ({ cluster: f.metrics?.cluster ?? [] }) },
  { key: 'below_target', title: 'Root-cause review with the owner; redesign or retire', findingTypes: ['below_target'], action_type: 'manual', effort: 'high', confidence: 0.4,
    effect: 'Varies; requires owner input', estimate: ({ netValue, target }) => Math.max(0, (target - netValue) * 0.3), proposed: () => ({ task: 'root_cause_review' }) },
  { key: 'hitl_heavy', title: 'Raise confidence thresholds, add knowledge, retrain', findingTypes: ['hitl_heavy'], action_type: 'itsm_ticket', effort: 'medium', confidence: 0.6,
    effect: 'HITL cost minus 20 to 50 %', estimate: ({ monthlyCost }) => (monthlyCost.hitl ?? 0) * 0.35, proposed: () => ({ ticket_type: 'change_request' }) },
  { key: 'excess_permissions', title: 'Remove unused scopes', findingTypes: ['excess_permissions'], action_type: 'remove_permissions', effort: 'low', confidence: 0.85,
    effect: 'Risk score reduced', estimate: () => 0, proposed: (_a, f) => ({ tools: f.metrics?.unused ?? [] }) },
  { key: 'guardrail_friction', title: 'Tune detector threshold in monitor mode', findingTypes: ['guardrail_friction'], action_type: 'policy_change', effort: 'medium', confidence: 0.5,
    effect: 'Friction cost reduced', estimate: ({ monthlyCost }) => (monthlyCost.hitl ?? 0) * 0.1, proposed: () => ({ mode: 'monitor' }) },
  { key: 'orphaned', title: 'Assign a new owner or restrict the agent', findingTypes: ['orphaned'], action_type: 'restrict', effort: 'low', confidence: 0.9,
    effect: 'Governance gap closed', estimate: () => 0, proposed: () => ({}) },
  { key: 'quality_drift', title: 'Roll back to the previous version and investigate', findingTypes: ['quality_drift'], action_type: 'itsm_ticket', effort: 'medium', confidence: 0.5,
    effect: 'Quality restored', estimate: ({ netValue }) => Math.max(0, netValue * 0.1), proposed: () => ({ ticket_type: 'incident' }) },
  { key: 'depth_gap', title: 'Instrument with OpenTelemetry or route through the gateway', findingTypes: ['depth_gap', 'low_value_confidence'], action_type: 'itsm_ticket', effort: 'medium', confidence: 0.7,
    effect: 'Value confidence and control raised', estimate: () => 0, proposed: () => ({ ticket_type: 'change_request' }) }
];

/** Risk reduction per playbook in risk-score points, used as a secondary ranking signal. */
const RISK_DELTA: Record<string, number> = { excess_permissions: -8, orphaned: -10, depth_gap: -5, runaway_loop: -4, idle_agent: -3 };

/** Generate or refresh recommendations from open findings (FR-CHG-01, FR-CHG-02). */
export async function generateRecommendations(db: Db, tenantId: string): Promise<number> {
  const findings = await many(db, `SELECT f.*, a.name AS agent_name, a.owner_id, a.fallback_model, a.models FROM finding f LEFT JOIN agent a ON a.agent_id = f.agent_id WHERE f.status IN ('open','acknowledged')`);
  // Compute peer cost-per-outcome median dynamically without mutating admin tenant.settings.
  let peerMedian = 0;
  const cpoByAgent = new Map<string, number>();
  if (telemetry().available() && findings.some((f) => ['over_cap_80', 'over_cap_100', 'model_cost_high'].includes(f.type))) {
    const cpoRows = await telemetry().query<any>(
      `SELECT agent_id, sum(cost) / nullIf(sum(outcomes), 0) AS cpo FROM agent_hourly WHERE tenant_id = {tenant_id:UUID} AND hour >= now() - INTERVAL 30 DAY GROUP BY agent_id`,
      { tenant_id: tenantId }
    ).catch(() => []);
    const vals: number[] = [];
    for (const r of cpoRows) {
      const v = Number(r.cpo);
      if (Number.isFinite(v) && v > 0) { cpoByAgent.set(r.agent_id, v); vals.push(v); }
    }
    vals.sort((a, b) => a - b);
    peerMedian = vals.length ? vals[Math.floor(vals.length / 2)] : 0;
  }
  let created = 0;
  for (const f of findings) {
    for (const pb of PLAYBOOKS.filter((p) => p.findingTypes.includes(f.type))) {
      // Model right-sizing needs a frontier model and cost per outcome >= 1.5 x peer median (16.5).
      if (pb.key === 'model_right_sizing' && f.agent_id) {
        const frontier = (f.models ?? []).some((m: string) => /gpt-4|gpt-5|o3|opus|sonnet|gemini-.*pro|large/i.test(m));
        if (!frontier) continue;
        const cpo = cpoByAgent.get(f.agent_id);
        if (peerMedian && cpo !== undefined && cpo < 1.5 * peerMedian) continue;
      }
      const costs = f.agent_id ? await many(db, `SELECT key, sum(value::numeric) AS v FROM value_snapshot, jsonb_each_text(cost_by_component) WHERE agent_id = $1 AND period_date > now() - interval '30 days' GROUP BY key`, [f.agent_id]) : [];
      const monthlyCost = Object.fromEntries(costs.map((c) => [c.key, Number(c.v)]));
      const nv = f.agent_id ? await one(db, `SELECT coalesce(sum(net_value), 0) AS nv, coalesce(sum(target_daily), 0) AS target FROM value_snapshot WHERE agent_id = $1 AND period_date > now() - interval '30 days'`, [f.agent_id]) : { nv: 0, target: 0 };
      const delta = Math.round(pb.estimate({ monthlyCost, netValue: Number(nv?.nv ?? 0), target: Number(nv?.target ?? 0), agent: f, finding: f }) * 100) / 100;
      const risk = RISK_DELTA[pb.key] ?? 0;
      const rank = (delta + Math.abs(risk) * 100) * pb.confidence / EFFORT_WEIGHT[pb.effort];
      const r = await db.query(`INSERT INTO recommendation (tenant_id, agent_id, agent_ids, finding_ids, playbook, title, rationale, action_type, proposed_action, expected_delta_value, expected_risk_delta,
          confidence, effort, owner_id, evidence, rank_score, dedupe_key)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
        ON CONFLICT (tenant_id, dedupe_key) WHERE status IN ('open','accepted','in_progress')
        DO UPDATE SET expected_delta_value = EXCLUDED.expected_delta_value, rank_score = EXCLUDED.rank_score, rationale = EXCLUDED.rationale, evidence = EXCLUDED.evidence
        RETURNING rec_id, (xmax = 0) AS inserted`, [tenantId, f.agent_id, f.agent_id ? [f.agent_id] : [], [f.finding_id], pb.key,
        f.agent_name ? `${pb.title} for ${f.agent_name}` : pb.title, `${f.title}. ${f.detail}`.trim(), pb.action_type, pb.proposed(f, f), delta, risk, pb.confidence, pb.effort, f.owner_id,
        { finding: { id: f.finding_id, type: f.type, metrics: f.metrics }, expected_effect: pb.effect, monthly_cost: monthlyCost }, rank, `${pb.key}:${f.agent_id ?? f.finding_id}`]);
      if (r.rows[0]?.inserted) {
        created++;
        await emit(db, tenantId, 'recommendation.created', `recommendations/${r.rows[0].rec_id}`, { rec_id: r.rows[0].rec_id, agent_id: f.agent_id, playbook: pb.key, expected_delta_value: delta });
      }
    }
  }
  // Close recommendations whose findings are all resolved.
  await db.query(`UPDATE recommendation r SET status = 'done' WHERE r.status = 'open' AND NOT EXISTS (SELECT 1 FROM finding f WHERE f.finding_id = ANY(r.finding_ids) AND f.status IN ('open','acknowledged'))`);
  return created;
}
