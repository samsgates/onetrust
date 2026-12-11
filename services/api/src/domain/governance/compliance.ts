import type { Db } from '../../db/pool.js';
import { one, many } from '../../db/pool.js';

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
  { control_id: 'iso_23894.6.5', evidence_type: 'recertification' }
];

export async function seedMappings(db: Db, tenantId: string): Promise<void> {
  for (const m of DEFAULT_MAPPINGS) {
    await db.query(`INSERT INTO control_mapping (tenant_id, control_id, evidence_type, applies_when, policy_key) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [tenantId, m.control_id, m.evidence_type, m.applies_when ?? {}, m.policy_key ?? null]);
  }
}

export interface ControlStatus { control_id: string; framework: string; clause: string; title: string; evidence_type: string; status: 'met' | 'partly_met' | 'gap' | 'not_applicable'; evidence: string }

/** Evaluate each mapped control for one agent against the evidence the platform holds. */
export async function agentCompliance(db: Db, agent: any): Promise<ControlStatus[]> {
  const mappings = await many(db, `SELECT m.*, c.framework, c.clause, c.title FROM control_mapping m JOIN control c ON c.control_id = m.control_id ORDER BY c.framework, c.control_id`);
  const euClass = agent.regulatory?.eu_ai_act ?? null;
  const f = {
    assessment: await one(db, `SELECT created_at FROM risk_assessment WHERE agent_id = $1 AND created_at > now() - interval '400 days' ORDER BY created_at DESC LIMIT 1`, [agent.agent_id]),
    contract: await one(db, `SELECT status FROM intent_contract WHERE agent_id = $1 AND status = 'approved'`, [agent.agent_id]),
    approvalPolicy: (agent.policy_keys ?? []).some((k: string) => /approval|human/.test(k)),
    guardrail: (agent.policy_keys ?? []).length > 0,
    findingsMonitored: ['D1', 'D2', 'D3', 'D4'].includes(agent.integration_depth),
    change: await one(db, `SELECT 1 FROM change_action WHERE agent_id = $1 LIMIT 1`, [agent.agent_id]),
    audit: true,
    recert: agent.last_recertified_at && (!agent.recertify_due || new Date(agent.recertify_due) >= new Date()),
    disclosure: !!agent.custom_attributes?.disclosure_text || (agent.policy_keys ?? []).includes('disclosure-check'),
    modelCard: !!agent.custom_attributes?.model_card_url,
    evaluation: !!agent.custom_attributes?.evaluation_ref || agent.integration_depth === 'D4'
  };
  const out: ControlStatus[] = [];
  for (const m of mappings) {
    const when = m.applies_when ?? {};
    const applies = (!when.tiers || when.tiers.includes(agent.risk_tier)) && (!when.eu_classes || (euClass && when.eu_classes.includes(euClass)));
    if (m.framework === 'EU_AI_ACT' && !applies) { out.push({ ...pick(m), status: 'not_applicable', evidence: 'Not required for this classification' }); continue; }
    if (!applies) { out.push({ ...pick(m), status: 'not_applicable', evidence: 'Not required for this tier' }); continue; }
    let status: ControlStatus['status'] = 'gap';
    let evidence = 'No evidence recorded';
    switch (m.evidence_type) {
      case 'risk_assessment': status = f.assessment ? 'met' : 'gap'; evidence = f.assessment ? 'Risk assessment on record' : 'No risk assessment in the last year'; break;
      case 'owner': status = agent.owner_id && agent.tech_owner_id ? 'met' : agent.owner_id ? 'partly_met' : 'gap'; evidence = 'Named owners in the registry'; break;
      case 'profile': status = agent.purpose && agent.data_classes?.length ? 'met' : agent.purpose ? 'partly_met' : 'gap'; evidence = 'Registry profile: purpose, data classes, tools'; break;
      case 'telemetry': status = ['D2', 'D3', 'D4'].includes(agent.integration_depth) ? 'met' : agent.integration_depth === 'D1' ? 'partly_met' : 'gap'; evidence = `Telemetry depth ${agent.integration_depth}, decisions and audit chain`; break;
      case 'approval_policy': status = f.approvalPolicy ? 'met' : 'gap'; evidence = 'Approval policies and HITL records'; break;
      case 'guardrail': status = f.guardrail ? (['D3', 'D4'].includes(agent.integration_depth) ? 'met' : 'partly_met') : 'gap'; evidence = 'Guardrail policies and events'; break;
      case 'findings': status = f.findingsMonitored ? 'met' : 'gap'; evidence = 'Findings and change actions'; break;
      case 'change': status = f.change ? 'met' : 'partly_met'; evidence = 'Kill switch and change actions available'; break;
      case 'contract': status = f.contract ? 'met' : 'gap'; evidence = 'Approved intent contract'; break;
      case 'audit': status = 'met'; evidence = 'Hash-chained audit log'; break;
      case 'recertification': status = f.recert ? 'met' : 'partly_met'; evidence = 'Periodic recertification'; break;
      case 'disclosure': status = f.disclosure ? 'met' : 'gap'; evidence = 'Disclosure text check'; break;
      case 'model_card': status = f.modelCard ? 'met' : 'partly_met'; evidence = 'Agent profile and model card'; break;
      case 'evaluation': status = f.evaluation ? 'met' : 'gap'; evidence = 'Evaluation results'; break;
      case 'policy': status = f.guardrail ? 'met' : 'gap'; evidence = 'Policies bound to the agent'; break;
      default: break;
    }
    out.push({ ...pick(m), status, evidence });
  }
  return out;
}

function pick(m: any) {
  return { control_id: m.control_id, framework: m.framework, clause: m.clause, title: m.title, evidence_type: m.evidence_type };
}
