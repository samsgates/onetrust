// Agent identity and access rules: form state for the rule editor and the payload the API takes.

export type Mode = 'in' | 'not_in';

export interface RuleForm {
  name: string;
  description: string;
  state: 'on' | 'report_only' | 'off';
  priority: string;
  grant_control: 'block' | 'require_approval';
  all: boolean;
  include: { agent_ids: string[]; risk_tiers: string[]; platforms: string[]; categories: string[] };
  exclude: { agent_ids: string[]; platforms: string[] };
  networks: { on: boolean; mode: Mode; cidrs: string };
  schedule: { on: boolean; mode: Mode; days: number[]; start: string; end: string; timezone: string };
  environments: { on: boolean; mode: Mode; values: string };
  phases: string[];
  operations: string[];
  risk: string;
  delegated: '' | 'true' | 'false';
  credential_age: string;
}

export const PHASE_LABELS: Record<string, string> = { model_call: 'Model calls', tool_call: 'Tool calls', delegate: 'Delegation', output: 'Output checks' };
export const DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const GRANT_LABELS: Record<string, string> = { block: 'Block', require_approval: 'Require approval' };
export const STATE_LABELS: Record<string, string> = { on: 'On', report_only: 'Report only', off: 'Off' };

export function emptyRuleForm(): RuleForm {
  return {
    name: '', description: '', state: 'report_only', priority: '100', grant_control: 'block', all: true,
    include: { agent_ids: [], risk_tiers: [], platforms: [], categories: [] },
    exclude: { agent_ids: [], platforms: [] },
    networks: { on: false, mode: 'not_in', cidrs: '' },
    schedule: { on: false, mode: 'not_in', days: [1, 2, 3, 4, 5], start: '08:00', end: '18:00', timezone: '' },
    environments: { on: false, mode: 'not_in', values: 'prod' },
    phases: [], operations: [], risk: '', delegated: '', credential_age: ''
  };
}

const splitList = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
const nonEmpty = <T extends Record<string, unknown[]>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v.length > 0));

/** The API body for a rule form. */
export function toRulePayload(f: RuleForm): Record<string, unknown> {
  const conditions: Record<string, unknown> = {};
  if (f.networks.on) conditions.networks = { mode: f.networks.mode, cidrs: splitList(f.networks.cidrs) };
  if (f.schedule.on) conditions.schedule = { mode: f.schedule.mode, days: [...f.schedule.days].sort(), start: f.schedule.start, end: f.schedule.end, ...(f.schedule.timezone ? { timezone: f.schedule.timezone } : {}) };
  if (f.environments.on) conditions.environments = { mode: f.environments.mode, values: splitList(f.environments.values) };
  if (f.phases.length) conditions.phases = f.phases;
  if (f.operations.length) conditions.operations = f.operations;
  if (f.risk) conditions.risk = { min_level: f.risk };
  if (f.delegated) conditions.delegated = f.delegated === 'true';
  if (f.credential_age.trim()) conditions.credential_age_days = { over: Number(f.credential_age) };
  const include = f.all ? { all: true } : nonEmpty({ ...f.include, risk_tiers: f.include.risk_tiers.map(Number) });
  return {
    name: f.name.trim(), description: f.description.trim(), state: f.state, priority: Number(f.priority || 100), grant_control: f.grant_control,
    assignments: { include, exclude: nonEmpty(f.exclude) }, conditions
  };
}

/** A rule from the API as form state. */
export function fromRule(r: any): RuleForm {
  const f = emptyRuleForm();
  const inc = r.assignments?.include ?? {};
  const exc = r.assignments?.exclude ?? {};
  const c = r.conditions ?? {};
  return {
    ...f, name: r.name, description: r.description ?? '', state: r.state, priority: String(r.priority), grant_control: r.grant_control,
    all: !!inc.all,
    include: { agent_ids: inc.agent_ids ?? [], risk_tiers: (inc.risk_tiers ?? []).map(String), platforms: inc.platforms ?? [], categories: inc.categories ?? [] },
    exclude: { agent_ids: exc.agent_ids ?? [], platforms: exc.platforms ?? [] },
    networks: c.networks ? { on: true, mode: c.networks.mode, cidrs: c.networks.cidrs.join('\n') } : f.networks,
    schedule: c.schedule ? { on: true, mode: c.schedule.mode, days: c.schedule.days ?? [1, 2, 3, 4, 5, 6, 7], start: c.schedule.start, end: c.schedule.end, timezone: c.schedule.timezone ?? '' } : f.schedule,
    environments: c.environments ? { on: true, mode: c.environments.mode, values: c.environments.values.join(', ') } : f.environments,
    phases: c.phases ?? [], operations: c.operations ?? [], risk: c.risk?.min_level ?? '',
    delegated: c.delegated === undefined ? '' : c.delegated ? 'true' : 'false',
    credential_age: c.credential_age_days ? String(c.credential_age_days.over) : ''
  };
}

/** Plain-language status of an identity, for the agent page. */
export function identitySentence(status: string, reason?: string | null): string {
  if (status === 'active') return 'Active. The agent can call through the gateway with its keys, subject to the access rules below.';
  if (status === 'disabled') return `Disabled${reason ? ` (${reason})` : ''}. Every gateway refuses its calls until the identity is enabled again.`;
  return `Revoked${reason ? ` (${reason})` : ''}. Its keys are revoked and the identity cannot be enabled again.`;
}
