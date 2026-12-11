import { parseMemberAnswers } from './templates.js';
import type { RiskSignals } from '../governance/risk.js';
import { addBusinessDays } from '../../lib/time.js';

export type Lane = 'fast' | 'standard' | 'full';
export const STAGES = ['Submitted', 'Triage', 'Assessment', 'Design review', 'Approval', 'Onboarded'] as const;
export type Stage = (typeof STAGES)[number];
export const LANE_SLA_DAYS: Record<Lane, number> = { fast: 1, standard: 5, full: 15 };

/** Risk-based lanes (section 5.12). */
export function laneFor(tier: number, s: RiskSignals): Lane {
  if (tier === 1 || s.autonomy >= 3 || s.externalActions || s.regulatedDomain) return 'full';
  if (tier === 4 || (tier === 3 && s.dataSensitivity < 2)) return 'fast';
  return 'standard';
}

export function slaDue(lane: Lane, from: Date = new Date()): Date {
  return addBusinessDays(from, LANE_SLA_DAYS[lane]);
}

export type ReviewKind = 'governance' | 'security' | 'privacy' | 'legal' | 'model_risk' | 'owner' | 'finance';
/** Reviewer tasks that run in parallel per lane (FR-INTK-05). */
export function reviewersFor(lane: Lane, tier: number): ReviewKind[] {
  if (lane === 'fast') return [];
  const base: ReviewKind[] = ['governance', 'owner'];
  if (tier <= 2) base.push('finance');
  if (lane === 'full') base.push('security', 'privacy', 'legal', 'model_risk');
  return base;
}

/** Next stage; existing agents skip Design review (built ones too). */
export function nextStage(stage: Stage, kind: 'new_build' | 'existing'): Stage | null {
  const order: Stage[] = kind === 'new_build' ? [...STAGES] : STAGES.filter((s) => s !== 'Design review');
  const i = order.indexOf(stage);
  return i >= 0 && i < order.length - 1 ? order[i + 1] : null;
}

export interface CompletenessItem { key: string; label: string; done: boolean; required: boolean }

/** The multi-agent template needs at least one valid member agent. */
function validMembers(v: unknown): boolean {
  const { members, errors } = parseMemberAnswers(v);
  return members.length > 0 && errors.length === 0;
}

/** Completeness score (FR-INTK-04): lists missing fields and documents. */
export function completeness(item: any, agent: any | null, opts: { contractReady: boolean; templateQuestions: string[] }): { score: number; items: CompletenessItem[] } {
  const a = { ...(item.answers ?? {}) };
  const tier = item.proposed_tier ?? agent?.risk_tier ?? 3;
  const docs: string[] = (item.documents ?? []).map((d: any) => d.kind);
  const items: CompletenessItem[] = [
    { key: 'purpose', label: 'Purpose, owner and users', required: true, done: !!(item.description || agent?.purpose) && !!(item.owner_id || agent?.owner_id) && !!(a.user_population || agent?.user_population) },
    { key: 'actions', label: 'Tools, actions and autonomy level', required: true, done: a.autonomy_level !== undefined && Array.isArray(a.tools ?? agent?.tools) },
    { key: 'data', label: 'Data classes and regions', required: true, done: Array.isArray(a.data_classes) && a.data_classes.length > 0 && Array.isArray(a.regions) && a.regions.length > 0 },
    { key: 'classification', label: 'Regulatory classification confirmed', required: true, done: !!item.confirmed_classification },
    { key: 'contract', label: 'Intent contract and evidence source', required: tier <= 2, done: opts.contractReady },
    ...opts.templateQuestions.map((q) => ({ key: `q:${q}`, label: `Answer: ${q.replace(/_/g, ' ')}`, required: true,
      done: a[q] !== undefined && a[q] !== '' && !(Array.isArray(a[q]) && a[q].length === 0) && (q !== 'member_agents' || validMembers(a[q])) })),
    ...(item.channel === 'vendor' ? [
      { key: 'doc:vendor_questionnaire', label: 'Vendor questionnaire', required: true, done: docs.includes('vendor_questionnaire') },
      { key: 'doc:model_card', label: 'Model card', required: true, done: docs.includes('model_card') },
      { key: 'doc:dpa', label: 'Data processing terms', required: true, done: docs.includes('dpa') }
    ] : [])
  ];
  const req = items.filter((i) => i.required);
  const score = req.length ? Math.round((req.filter((i) => i.done).length / req.length) * 10000) / 100 : 100;
  return { score, items };
}

/** Ready-to-monitor checklist (FR-INTK-07). */
export function monitorChecklist(agent: any, facts: { evidenceSources: number; costTagged: boolean }): { ready: boolean; items: CompletenessItem[] } {
  const items: CompletenessItem[] = [
    { key: 'evidence', label: 'Evidence sources connected', required: true, done: facts.evidenceSources > 0 || agent.risk_tier >= 3 },
    { key: 'telemetry', label: 'Telemetry depth set (D1 or deeper)', required: true, done: agent.integration_depth !== 'D0' },
    { key: 'cost_tags', label: 'Cost tags or allocation rule in place', required: true, done: facts.costTagged }
  ];
  return { ready: items.every((i) => i.done), items };
}
