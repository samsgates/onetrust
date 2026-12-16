import type { Db } from '../../db/pool.js';
import { many, one } from '../../db/pool.js';
import { isoDate } from '../../lib/time.js';
import { policyAppliesTo } from '../registry/service.js';

/** Default control -> evidence mappings copied into each tenant (tenant-editable, FR-GOV-05). */
export const DEFAULT_MAPPINGS: { control_id: string; evidence_type: string; applies_when?: Record<string, unknown>; policy_key?: string }[] = [
  { control_id: 'eu_ai_act.art5', evidence_type: 'risk_assessment' },
  { control_id: 'eu_ai_act.art6', evidence_type: 'risk_assessment' },
  { control_id: 'eu_ai_act.art9', evidence_type: 'risk_assessment', applies_when: { eu_classes: ['high'] } },
  { control_id: 'eu_ai_act.art10', evidence_type: 'profile', applies_when: { eu_classes: ['high'] } },
  { control_id: 'eu_ai_act.art11', evidence_type: 'model_card', applies_when: { eu_classes: ['high'] } },
  { control_id: 'eu_ai_act.art12', evidence_type: 'telemetry', applies_when: { eu_classes: ['high', 'limited'] } },
  { control_id: 'eu_ai_act.art13', evidence_type: 'model_card', applies_when: { eu_classes: ['high', 'limited'] } },
  { control_id: 'eu_ai_act.art14', evidence_type: 'approval_policy', applies_when: { eu_classes: ['high'] } },
  { control_id: 'eu_ai_act.art15', evidence_type: 'guardrail', applies_when: { eu_classes: ['high', 'limited'] } },
  { control_id: 'eu_ai_act.art26', evidence_type: 'owner' },
  { control_id: 'eu_ai_act.art50', evidence_type: 'disclosure', applies_when: { eu_classes: ['limited', 'high'] } },
  { control_id: 'eu_ai_act.art72', evidence_type: 'findings', applies_when: { eu_classes: ['high'] } },
  { control_id: 'eu_ai_act.art73', evidence_type: 'audit', applies_when: { eu_classes: ['high'] } },
  { control_id: 'nist_ai_rmf.govern1.6', evidence_type: 'profile' },
  { control_id: 'nist_ai_rmf.govern2.1', evidence_type: 'owner' },
  { control_id: 'nist_ai_rmf.map1.1', evidence_type: 'profile' },
  { control_id: 'nist_ai_rmf.map3.1', evidence_type: 'contract', applies_when: { tiers: [1, 2] } },
  { control_id: 'nist_ai_rmf.measure2.1', evidence_type: 'evaluation', applies_when: { tiers: [1, 2] } },
  { control_id: 'nist_ai_rmf.measure2.7', evidence_type: 'guardrail', applies_when: { tiers: [1, 2] } },
  { control_id: 'nist_ai_rmf.measure3.1', evidence_type: 'findings' },
  { control_id: 'nist_ai_rmf.manage2.4', evidence_type: 'change', applies_when: { tiers: [1, 2] } },
  { control_id: 'nist_ai_rmf.manage4.1', evidence_type: 'telemetry' },
  { control_id: 'iso_42001.a.2.2', evidence_type: 'policy' },
  { control_id: 'iso_42001.a.3.2', evidence_type: 'owner' },
  { control_id: 'iso_42001.a.5.2', evidence_type: 'risk_assessment' },
  { control_id: 'iso_42001.a.6.1.2', evidence_type: 'contract', applies_when: { tiers: [1, 2] } },
  { control_id: 'iso_42001.a.6.2.6', evidence_type: 'telemetry' },
  { control_id: 'iso_42001.a.6.2.8', evidence_type: 'audit' },
  { control_id: 'iso_42001.a.7.2', evidence_type: 'profile' },
  { control_id: 'iso_42001.a.8.2', evidence_type: 'model_card' },
  { control_id: 'iso_42001.a.9.2', evidence_type: 'approval_policy', applies_when: { tiers: [1, 2] } },
  { control_id: 'iso_42001.a.10.2', evidence_type: 'owner' },
  { control_id: 'iso_23894.6.4', evidence_type: 'risk_assessment' },
  { control_id: 'iso_23894.6.5', evidence_type: 'recertification' },
  { control_id: 'eu_ai_act.art73', evidence_type: 'incident_reporting', applies_when: { eu_classes: ['high'] } },
  // Colorado SB 26-189 (replaces SB 24-205): consequential decisions made on or after 2027-01-01.
  { control_id: 'co_admt.pre_use_notice', evidence_type: 'disclosure', applies_when: { us_states: ['CO'], consequential: true } },
  { control_id: 'co_admt.adverse_outcome', evidence_type: 'decision_explanation', applies_when: { us_states: ['CO'], consequential: true } },
  { control_id: 'co_admt.correction', evidence_type: 'consumer_rights', applies_when: { us_states: ['CO'], consequential: true } },
  { control_id: 'co_admt.human_review', evidence_type: 'human_review', applies_when: { us_states: ['CO'], consequential: true } },
  { control_id: 'co_admt.developer_docs', evidence_type: 'model_card', applies_when: { us_states: ['CO'], consequential: true } },
  { control_id: 'co_admt.anti_discrimination', evidence_type: 'evaluation', applies_when: { us_states: ['CO'], consequential: true } },
  { control_id: 'co_admt.anti_discrimination', evidence_type: 'incident_reporting', applies_when: { us_states: ['CO'], consequential: true } },
  // California: CCPA ADMT regulations, FEHA ADS rules, SB 947, chatbot and GenAI disclosure laws, SB 53.
  { control_id: 'ca_ai.ccpa_admt_notice', evidence_type: 'disclosure', applies_when: { us_states: ['CA'], consequential: true } },
  { control_id: 'ca_ai.ccpa_admt_opt_out', evidence_type: 'consumer_rights', applies_when: { us_states: ['CA'], consequential: true } },
  { control_id: 'ca_ai.ccpa_admt_access', evidence_type: 'decision_explanation', applies_when: { us_states: ['CA'], consequential: true } },
  { control_id: 'ca_ai.ccpa_risk_assessment', evidence_type: 'risk_assessment', applies_when: { us_states: ['CA'], consequential: true } },
  { control_id: 'ca_ai.feha_ads_testing', evidence_type: 'evaluation', applies_when: { us_states: ['CA'], domains: ['employment'] } },
  { control_id: 'ca_ai.feha_ads_records', evidence_type: 'audit', applies_when: { us_states: ['CA'], domains: ['employment'] } },
  { control_id: 'ca_ai.sb947_human_review', evidence_type: 'human_review', applies_when: { us_states: ['CA'], domains: ['employment'] } },
  { control_id: 'ca_ai.bot_disclosure', evidence_type: 'disclosure', applies_when: { us_states: ['CA'], interacts: true } },
  { control_id: 'ca_ai.human_handoff', evidence_type: 'human_review', applies_when: { us_states: ['CA'], interacts: true } },
  { control_id: 'ca_ai.genai_transparency', evidence_type: 'disclosure', applies_when: { us_states: ['CA'], generates_content: true } },
  { control_id: 'ca_ai.safety_incidents', evidence_type: 'incident_reporting', applies_when: { us_states: ['CA'] } }
];

/** Agent attributes the compliance checks read; seeded so owners can record the evidence. */
export const COMPLIANCE_ATTRIBUTES: { key: string; label: string; type: 'string' | 'url' }[] = [
  { key: 'disclosure_text', label: 'AI disclosure or pre-use notice text', type: 'string' },
  { key: 'model_card_url', label: 'Model card or developer documentation', type: 'url' },
  { key: 'evaluation_ref', label: 'Evaluation or bias test report', type: 'string' },
  { key: 'decision_explanation_url', label: 'Adverse decision explanation template', type: 'url' },
  { key: 'consumer_rights_url', label: 'Consumer rights process (opt-out, correction, appeal)', type: 'url' },
  { key: 'human_review_process', label: 'Human review and reconsideration process', type: 'string' }
];

export async function seedMappings(db: Db, tenantId: string): Promise<void> {
  for (const m of DEFAULT_MAPPINGS) {
    await db.query(`INSERT INTO control_mapping (tenant_id, control_id, evidence_type, applies_when, policy_key) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [tenantId, m.control_id, m.evidence_type, m.applies_when ?? {}, m.policy_key ?? null]);
  }
  for (const a of COMPLIANCE_ATTRIBUTES) {
    await db.query(`INSERT INTO custom_attribute_def (tenant_id, key, label, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [tenantId, a.key, a.label, a.type]);
  }
}

/** Does a mapping's applies_when condition hold for this agent? Empty means always. */
export function mappingApplies(when: Record<string, any> | null | undefined, agent: any): boolean {
  const w = when ?? {};
  const reg = agent.regulatory ?? {};
  const euClass = reg.eu_ai_act ?? null;
  if (w.tiers && !w.tiers.includes(agent.risk_tier)) return false;
  if (w.eu_classes && !(euClass && w.eu_classes.includes(euClass))) return false;
  if (w.us_states) {
    const states: string[] = Array.isArray(reg.us_states) ? reg.us_states : [];
    if (!w.us_states.some((st: string) => states.includes(st))) return false;
  }
  if (w.consequential === true && !reg.consequential_decision) return false;
  if (w.domains && !w.domains.includes(reg.consequential_domain)) return false;
  if (w.interacts === true && reg.interacts_with_people !== true) return false;
  if (w.generates_content === true && !reg.generates_content) return false;
  return true;
}

const NOT_APPLICABLE: Record<string, string> = {
  EU_AI_ACT: 'Not required for this classification',
  COLORADO_ADMT: 'No consequential decisions about Colorado consumers',
  CALIFORNIA_AI: 'Not in scope of this California rule'
};

export interface ControlStatus { control_id: string; framework: string; clause: string; title: string; evidence_type: string; status: 'met' | 'partly_met' | 'gap' | 'not_applicable'; evidence: string }

interface AgentEvidenceFacts {
  assessment: boolean;
  contract: boolean;
  change: boolean;
  hitl: boolean;
  /** Evaluator results or reviewer labels in the last 90 days (live scoring, reviews, imported evaluations). */
  evaluated?: boolean;
  /** A passed dataset experiment for the agent's current version. */
  experimentPassed?: boolean;
  effectivePolicies: Set<string>;
  /** The tenant accepts AI incident reports (anonymous channel on). */
  incidentChannel?: boolean;
  /** Open incident reports about this agent past their triage or regulator deadline. */
  overdueIncidents?: number;
}

function evaluateAgentControls(agent: any, mappings: any[], f: AgentEvidenceFacts, today: string): ControlStatus[] {
  const euClass = agent.regulatory?.eu_ai_act ?? null;
  const approvalPolicy = f.hitl || [...f.effectivePolicies].some((k) => /approval|human/.test(k));
  const guardrail = f.effectivePolicies.size > 0;
  const findingsMonitored = ['D1', 'D2', 'D3', 'D4'].includes(agent.integration_depth);
  const recertDue = agent.recertify_due ? String(agent.recertify_due).slice(0, 10) : null;
  const recert = !!agent.last_recertified_at && (!recertDue || recertDue >= today);
  const disclosure = !!agent.custom_attributes?.disclosure_text || f.effectivePolicies.has('disclosure-check');
  const modelCard = !!agent.custom_attributes?.model_card_url;
  const decisionExplanation = !!agent.custom_attributes?.decision_explanation_url;
  const consumerRights = !!agent.custom_attributes?.consumer_rights_url;
  const humanReview = !!agent.custom_attributes?.human_review_process;
  const evaluation = !!agent.custom_attributes?.evaluation_ref || agent.integration_depth === 'D4' || !!f.evaluated || !!f.experimentPassed;

  const out: ControlStatus[] = [];
  for (const m of mappings) {
    const applies = mappingApplies(m.applies_when, agent);
    if (!applies && NOT_APPLICABLE[m.framework]) { out.push({ ...pick(m), status: 'not_applicable', evidence: NOT_APPLICABLE[m.framework] }); continue; }
    if (!applies) { out.push({ ...pick(m), status: 'not_applicable', evidence: 'Not required for this tier' }); continue; }

    // EU AI Act Art. 5 prohibits certain practices outright.
    if (m.control_id === 'eu_ai_act.art5' && euClass === 'prohibited') {
      out.push({ ...pick(m), status: 'gap', evidence: 'Agent is classified as an EU AI Act prohibited practice' });
      continue;
    }

    // If the mapping names a specific policy_key, verify that policy is actively bound to the agent.
    if (m.policy_key) {
      const bound = f.effectivePolicies.has(m.policy_key);
      out.push({
        ...pick(m),
        status: bound ? (['D3', 'D4'].includes(agent.integration_depth) ? 'met' : 'partly_met') : 'gap',
        evidence: bound ? `Active policy ${m.policy_key} bound (depth ${agent.integration_depth})` : `Required active policy ${m.policy_key} is not bound`
      });
      continue;
    }

    let status: ControlStatus['status'] = 'gap';
    let evidence = 'No evidence recorded';
    switch (m.evidence_type) {
      case 'risk_assessment': status = f.assessment ? 'met' : 'gap'; evidence = f.assessment ? 'Risk assessment on record' : 'No risk assessment in the last year'; break;
      case 'owner': status = agent.owner_id && agent.tech_owner_id ? 'met' : agent.owner_id ? 'partly_met' : 'gap'; evidence = 'Named owners in the registry'; break;
      case 'profile': status = agent.purpose && agent.data_classes?.length ? 'met' : agent.purpose ? 'partly_met' : 'gap'; evidence = 'Registry profile: purpose, data classes, tools'; break;
      case 'telemetry': status = ['D2', 'D3', 'D4'].includes(agent.integration_depth) ? 'met' : agent.integration_depth === 'D1' ? 'partly_met' : 'gap'; evidence = `Telemetry depth ${agent.integration_depth}, decisions and audit chain`; break;
      case 'approval_policy': status = approvalPolicy ? 'met' : 'gap'; evidence = 'Approval policies and HITL records'; break;
      case 'guardrail': status = guardrail ? (['D3', 'D4'].includes(agent.integration_depth) ? 'met' : 'partly_met') : 'gap'; evidence = 'Guardrail policies and events'; break;
      case 'findings': status = findingsMonitored ? 'met' : 'gap'; evidence = 'Findings and change actions'; break;
      case 'change': status = f.change ? 'met' : 'partly_met'; evidence = 'Kill switch and change actions available'; break;
      case 'contract': status = f.contract ? 'met' : 'gap'; evidence = 'Approved intent contract'; break;
      case 'audit': status = 'met'; evidence = 'Hash-chained audit log'; break;
      case 'recertification': status = recert ? 'met' : 'partly_met'; evidence = 'Periodic recertification'; break;
      case 'disclosure': status = disclosure ? 'met' : 'gap'; evidence = 'Disclosure text check'; break;
      case 'model_card': status = modelCard ? 'met' : 'partly_met'; evidence = 'Agent profile and model card'; break;
      case 'evaluation': status = evaluation ? 'met' : 'gap'; evidence = 'Evaluation results'; break;
      case 'policy': status = guardrail ? 'met' : 'gap'; evidence = 'Policies bound to the agent'; break;
      case 'decision_explanation':
        status = decisionExplanation ? 'met' : modelCard ? 'partly_met' : 'gap';
        evidence = decisionExplanation ? 'Adverse decision explanation template on record' : modelCard ? 'Model card only; no plain-language decision explanation' : 'No decision explanation on record';
        break;
      case 'consumer_rights':
        status = consumerRights ? 'met' : 'gap';
        evidence = consumerRights ? 'Consumer rights process (opt-out, correction, appeal) on record' : 'No consumer rights process recorded';
        break;
      case 'human_review':
        status = humanReview && approvalPolicy ? 'met' : humanReview || approvalPolicy ? 'partly_met' : 'gap';
        evidence = humanReview && approvalPolicy ? 'Human review process with approval or HITL records' : humanReview ? 'Human review process documented, no HITL records yet' : approvalPolicy ? 'HITL records, but no documented reconsideration process' : 'No human review process';
        break;
      case 'incident_reporting':
        status = (f.overdueIncidents ?? 0) > 0 ? 'gap' : f.incidentChannel ? 'met' : 'partly_met';
        evidence = (f.overdueIncidents ?? 0) > 0 ? `${f.overdueIncidents} incident report(s) past triage or regulator deadline` : f.incidentChannel ? 'Anonymous AI incident reporting channel open, no overdue reports' : 'Anonymous incident reporting channel is turned off';
        break;
      default: break;
    }
    out.push({ ...pick(m), status, evidence });
  }
  return out;
}

/** Bulk-evaluate mapped controls for many agents using 6 constant queries instead of N*4 queries. */
export async function agentComplianceBatch(db: Db, agents: any[]): Promise<Map<string, ControlStatus[]>> {
  const result = new Map<string, ControlStatus[]>();
  if (!agents.length) return result;
  const ids = agents.map((a) => a.agent_id);
  const mappings = await many(db, `SELECT m.*, c.framework, c.clause, c.title FROM control_mapping m JOIN control c ON c.control_id = m.control_id ORDER BY c.framework, c.control_id`);
  const activePolicies = await many(db, `SELECT key, scope FROM policy WHERE status = 'active' AND mode <> 'off'`);
  const assessed = new Set((await many(db, `SELECT DISTINCT agent_id FROM risk_assessment WHERE agent_id = ANY($1::uuid[]) AND created_at > now() - interval '400 days'`, [ids])).map((r: any) => r.agent_id));
  const contracted = new Set((await many(db, `SELECT DISTINCT agent_id FROM intent_contract WHERE agent_id = ANY($1::uuid[]) AND status = 'approved'`, [ids])).map((r: any) => r.agent_id));
  const changed = new Set((await many(db, `SELECT DISTINCT agent_id FROM change_action WHERE agent_id = ANY($1::uuid[])`, [ids])).map((r: any) => r.agent_id));
  const hitl = new Set((await many(db, `SELECT DISTINCT agent_id FROM hitl_record WHERE agent_id = ANY($1::uuid[]) AND occurred_at > now() - interval '90 days'`, [ids])).map((r: any) => r.agent_id));
  const evaluated = new Set((await many(db, `SELECT DISTINCT agent_id FROM annotation WHERE agent_id = ANY($1::uuid[]) AND source IN ('evaluator','human','import') AND updated_at > now() - interval '90 days'`, [ids])).map((r: any) => r.agent_id));
  const experimented = new Set((await many(db, `SELECT DISTINCT x.agent_id FROM dataset_experiment x JOIN agent a ON a.agent_id = x.agent_id AND a.current_version_id = x.agent_version_id WHERE x.agent_id = ANY($1::uuid[]) AND x.passed`, [ids])).map((r: any) => r.agent_id));
  const overdue = new Map((await many(db, `SELECT agent_id, count(*)::int AS n FROM ai_incident_report WHERE agent_id = ANY($1::uuid[]) AND status NOT IN ('resolved','dismissed')
    AND ((status = 'new' AND triage_due_at < now()) OR (regulator_due_at < now() AND regulator_notified_at IS NULL)) GROUP BY agent_id`, [ids])).map((r: any) => [r.agent_id, r.n]));
  const tenant = await one(db, `SELECT settings FROM tenant WHERE tenant_id = app_tenant()`);
  const incidentChannel = tenant?.settings?.anonymous_incident_reporting !== false;
  const today = isoDate(new Date());

  for (const agent of agents) {
    const eff = new Set<string>(agent.policy_keys ?? []);
    for (const p of activePolicies) if (policyAppliesTo(p.scope, agent)) eff.add(p.key);
    result.set(agent.agent_id, evaluateAgentControls(agent, mappings, {
      assessment: assessed.has(agent.agent_id),
      contract: contracted.has(agent.agent_id),
      change: changed.has(agent.agent_id),
      hitl: hitl.has(agent.agent_id),
      evaluated: evaluated.has(agent.agent_id),
      experimentPassed: experimented.has(agent.agent_id),
      incidentChannel,
      overdueIncidents: overdue.get(agent.agent_id) ?? 0,
      effectivePolicies: eff
    }, today));
  }
  return result;
}

/** Evaluate each mapped control for one agent against the evidence the platform holds. */
export async function agentCompliance(db: Db, agent: any): Promise<ControlStatus[]> {
  const map = await agentComplianceBatch(db, [agent]);
  return map.get(agent.agent_id) ?? [];
}

function pick(m: any) {
  return { control_id: m.control_id, framework: m.framework, clause: m.clause, title: m.title, evidence_type: m.evidence_type };
}
