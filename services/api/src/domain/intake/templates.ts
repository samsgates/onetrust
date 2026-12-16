/** Intake templates per agent category (FR-INTK-13): questions, default policies, KPI template, lane hint. */
export interface IntakeTemplate {
  category: string;
  label: string;
  questions: string[];
  default_policies: string[];
  kpi_template: string | null;
  min_lane?: 'standard' | 'full';
}

export const INTAKE_TEMPLATES: IntakeTemplate[] = [
  { category: 'CONV', label: 'Conversational assistant', questions: ['grounding_sources', 'disclosure_text'], default_policies: ['pii-redact', 'content-safety'], kpi_template: 'itsm.deflection_self_service' },
  { category: 'TASK', label: 'Task and workflow agent', questions: ['high_impact_actions', 'fallback_process'], default_policies: ['pii-redact', 'tool-allowlist', 'high-impact-approval', 'cost-cap'], kpi_template: 'itsm.l1_resolved_without_reassignment' },
  { category: 'AUTO', label: 'Autonomous multi-step agent', questions: ['step_budget', 'kill_switch_owner', 'high_impact_actions'], default_policies: ['tool-allowlist', 'step-budget', 'cost-cap', 'high-impact-approval'], kpi_template: 'proc.cycle_time', min_lane: 'full' },
  { category: 'MAS', label: 'Multi-agent system', questions: ['member_agents', 'delegation_rules', 'step_budget'], default_policies: ['tool-allowlist', 'delegation-tracking', 'cost-cap'], kpi_template: null, min_lane: 'full' },
  { category: 'RPA', label: 'RPA and automation', questions: ['credential_scope', 'change_control_ref'], default_policies: ['tool-allowlist'], kpi_template: 'doc.processing_throughput' },
  { category: 'CODE', label: 'Coding agent', questions: ['repositories', 'secrets_scanning', 'review_required'], default_policies: ['repo-scope', 'secrets-block'], kpi_template: 'dev.merged_prs' },
  { category: 'DATA', label: 'Data and analytics agent', questions: ['datasets', 'row_level_policies', 'query_cost_cap'], default_policies: ['pii-redact', 'cost-cap'], kpi_template: 'data.analyst_hours_saved' },
  { category: 'GOVA', label: 'Governance agent', questions: ['rule_set', 'human_agreement_sample'], default_policies: ['read-only'], kpi_template: 'risk.issues_caught' },
  { category: 'GRDA', label: 'Guardrail agent', questions: ['labelled_sample', 'fail_mode', 'shadow_period_days'], default_policies: [], kpi_template: 'grd.harm_avoided' },
  { category: 'OBSA', label: 'Observability agent', questions: ['signals_read', 'finding_targets'], default_policies: ['read-only'], kpi_template: 'obs.mttd_reduction' },
  { category: 'VALA', label: 'Value and ROI agent', questions: ['finance_close_source'], default_policies: ['read-only'], kpi_template: 'val.reconciliation_accuracy' },
  { category: 'CHGA', label: 'Change agent', questions: ['change_targets', 'human_merge_confirmed'], default_policies: ['proposals-only'], kpi_template: 'chg.accepted_change_value' }
];

/**
 * One entry of the multi-agent template's `member_agents` answer: an existing agent (id or
 * slug) or a new sub-agent to register with the orchestrator. Plain strings name an
 * existing agent by slug or name, or else a new agent.
 */
export interface MemberAnswer {
  agent_id?: string;
  name?: string;
  purpose?: string;
  category?: string;
  platform?: string;
  role?: string;
  autonomy_level?: number;
  tools?: string[];
  models?: string[];
}

const CATEGORY_CODES = new Set(['CONV', 'TASK', 'AUTO', 'MAS', 'RPA', 'CODE', 'DATA', 'GOVA', 'GRDA', 'OBSA', 'VALA', 'CHGA']);

/** Normalise the member_agents answer; returns the entries and any problems found. */
export function parseMemberAnswers(v: unknown): { members: MemberAnswer[]; errors: string[] } {
  const errors: string[] = [];
  const members: MemberAnswer[] = [];
  const list = typeof v === 'string' ? v.split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean) : Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
  for (const [i, raw] of list.entries()) {
    if (typeof raw === 'string') {
      if (raw.trim()) members.push({ name: raw.trim() });
      continue;
    }
    if (!raw || typeof raw !== 'object') { errors.push(`member ${i + 1}: expected a name or an object`); continue; }
    const r = raw as Record<string, unknown>;
    const m: MemberAnswer = {};
    if (typeof r.agent_id === 'string' && r.agent_id.trim()) m.agent_id = r.agent_id.trim();
    if (typeof r.name === 'string' && r.name.trim()) m.name = r.name.trim().slice(0, 200);
    if (typeof r.purpose === 'string') m.purpose = r.purpose.slice(0, 2000);
    if (typeof r.category === 'string') {
      if (CATEGORY_CODES.has(r.category)) m.category = r.category; else errors.push(`member ${i + 1}: unknown category ${r.category}`);
    }
    if (typeof r.platform === 'string' && r.platform.length >= 2) m.platform = r.platform.slice(0, 60);
    if (typeof r.role === 'string' && /^[a-z0-9][a-z0-9_ -]{0,59}$/.test(r.role)) m.role = r.role;
    if (r.autonomy_level !== undefined) {
      const n = Number(r.autonomy_level);
      if (Number.isInteger(n) && n >= 0 && n <= 4) m.autonomy_level = n; else errors.push(`member ${i + 1}: autonomy_level must be 0 to 4`);
    }
    if (Array.isArray(r.tools)) m.tools = r.tools.filter((t): t is string => typeof t === 'string').slice(0, 200);
    if (Array.isArray(r.models)) m.models = r.models.filter((t): t is string => typeof t === 'string').slice(0, 20);
    if (!m.agent_id && !m.name) { errors.push(`member ${i + 1}: needs an agent_id or a name`); continue; }
    members.push(m);
  }
  return { members, errors };
}

/** Delegation limits from the delegation_rules answer: an object, or text such as "depth 2, fan-out 4". */
export function parseDelegationRules(v: unknown): { max_depth?: number; max_fan_out?: number; allow_unlisted?: boolean } | null {
  const clamp = (n: unknown, lo: number, hi: number) => { const x = Number(n); return Number.isInteger(x) && x >= lo && x <= hi ? x : undefined; };
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const r = v as Record<string, unknown>;
    const out = { max_depth: clamp(r.max_depth, 1, 10), max_fan_out: clamp(r.max_fan_out, 1, 200), allow_unlisted: typeof r.allow_unlisted === 'boolean' ? r.allow_unlisted : undefined };
    const clean = Object.fromEntries(Object.entries(out).filter(([, x]) => x !== undefined));
    return Object.keys(clean).length ? clean : null;
  }
  if (typeof v === 'string') {
    const depth = /depth\D{0,12}(\d+)/i.exec(v)?.[1];
    const fan = /fan[- ]?out\D{0,12}(\d+)/i.exec(v)?.[1];
    const out = { max_depth: clamp(depth, 1, 10), max_fan_out: clamp(fan, 1, 200) };
    const clean = Object.fromEntries(Object.entries(out).filter(([, x]) => x !== undefined));
    return Object.keys(clean).length ? clean : null;
  }
  return null;
}

export const templateFor = (category: string): IntakeTemplate => INTAKE_TEMPLATES.find((t) => t.category === category) ?? INTAKE_TEMPLATES[1];

/** Default tenant questionnaire with branching (FR-INTK-02). */
export const DEFAULT_QUESTIONNAIRE = {
  title: 'AI agent intake',
  questions: [
    { id: 'use_case_type', label: 'What kind of use case is this?', type: 'select', required: true, options: ['service_desk', 'customer_service', 'finance', 'hr', 'sales', 'engineering', 'analytics', 'compliance', 'other'] },
    { id: 'user_population', label: 'Who uses it?', type: 'select', required: true, options: ['team', 'enterprise', 'external'] },
    { id: 'autonomy_level', label: 'How independently does it act?', type: 'select', required: true, options: [0, 1, 2, 3, 4], help: '0 assist, 1 act with confirmation, 2 act within bounds, 3 plan and act, 4 delegate to other agents' },
    { id: 'external_actions', label: 'Does it act outside the organisation (emails, payments, customer records)?', type: 'boolean', required: true },
    { id: 'data_classes', label: 'Which data does it read or write?', type: 'multiselect', required: true, options: ['public', 'internal', 'confidential', 'client_confidential', 'personal_basic', 'personal_special_category', 'financial'] },
    { id: 'regions', label: 'Where are its users and data?', type: 'multiselect', required: true, options: ['EU', 'UK', 'US', 'India', 'Australia', 'Other'] },
    { id: 'us_states', label: 'Which US states are its users or affected people in?', type: 'multiselect', required: false, options: ['California', 'Colorado', 'Other US state'], showIf: { regions: 'US' } },
    { id: 'regulated_domain', label: 'Does it make or materially influence decisions in one of these areas?', type: 'select', required: false, options: ['none', 'employment', 'education', 'credit', 'insurance_pricing', 'housing', 'healthcare', 'essential_services', 'biometrics', 'critical_infrastructure', 'law_enforcement', 'migration', 'justice'], showIf: { regions: ['EU', 'US'] } },
    { id: 'prohibited_practice', label: 'Does it do any of these?', type: 'select', required: false, options: ['none', 'social_scoring', 'manipulation', 'workplace_emotion_recognition'], showIf: { regions: 'EU' } },
    { id: 'interacts_with_people', label: 'Do people talk to it directly?', type: 'boolean', required: true },
    { id: 'generates_content', label: 'Does it generate text, images or audio that people see?', type: 'boolean', required: true },
    { id: 'tools', label: 'Which tools, APIs or MCP servers does it call?', type: 'list', required: false },
    { id: 'high_impact_actions', label: 'Which actions are high impact (for example P1 incident updates, payments)?', type: 'text', required: false, showIf: { autonomy_level: [2, 3, 4] } }
  ]
};

export function visibleQuestions(schema: typeof DEFAULT_QUESTIONNAIRE, answers: Record<string, any>) {
  return schema.questions.filter((q: any) => {
    if (!q.showIf) return true;
    return Object.entries(q.showIf).every(([k, v]) => {
      const a = answers[k];
      const want = Array.isArray(v) ? v : [v];
      return Array.isArray(a) ? a.some((x) => want.includes(x)) : want.includes(a);
    });
  });
}
