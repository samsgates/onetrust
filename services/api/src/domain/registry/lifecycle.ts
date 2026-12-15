/**
 * Agent lifecycle state machine (FR-REG-04, section 7.6). Pure: guards are evaluated
 * against facts the caller loads, so the rules are unit-testable without a database.
 */
export const STATES = ['Discovered', 'Intake', 'Registered', 'Approved', 'Active', 'Restricted', 'Paused', 'Retiring', 'Retired'] as const;
export type State = (typeof STATES)[number];

export type TransitionEvent =
  | 'intake_started' | 'profile_complete' | 'approval_granted' | 'first_production_run'
  | 'restrict' | 'pause' | 'kill_switch' | 'resume' | 'retire' | 'checklist_complete' | 'reject_not_agent' | 'lift_restriction';

export interface TransitionFacts {
  ownerAssigned: boolean;
  requiredFieldsMissing: string[];
  riskTier: number;
  hasApprovedContract: boolean;
  policiesBound: boolean;
  actorIsApproverOrSecurity: boolean;
  actorIsGovernanceApprover?: boolean;
  rootCauseRecorded: boolean;
  identityRevoked: boolean;
  ledgerClosed: boolean;
  reason?: string;
  /** Quality gate (datasets and experiments): required for this agent, and passed for its current version. */
  qualityGateRequired?: boolean;
  qualityGatePassed?: boolean;
}

interface Rule { from: State[] | '*'; event: TransitionEvent; to: State; guard: (f: TransitionFacts) => string[] }

const QUALITY_GATE = 'passing experiment for the current version on the regression dataset (quality gate)';
const qualityGate = (f: TransitionFacts) => (f.qualityGateRequired && !f.qualityGatePassed ? [QUALITY_GATE] : []);
const needReason = (f: TransitionFacts) => (f.reason && f.reason.trim() ? [] : ['reason']);

export const RULES: Rule[] = [
  { from: ['Discovered'], event: 'intake_started', to: 'Intake', guard: (f) => (f.ownerAssigned ? [] : ['owner']) },
  { from: ['Intake'], event: 'profile_complete', to: 'Registered', guard: (f) => f.requiredFieldsMissing },
  {
    from: ['Registered'], event: 'approval_granted', to: 'Approved',
    guard: (f) => [
      ...((f.actorIsGovernanceApprover ?? f.actorIsApproverOrSecurity) ? [] : ['governance or security role']),
      ...(f.riskTier <= 2 && !f.hasApprovedContract ? ['approved intent contract (required for tier 1 and 2)'] : []),
      ...(f.policiesBound ? [] : ['policy bundle']),
      ...qualityGate(f)
    ]
  },
  { from: ['Approved'], event: 'first_production_run', to: 'Active', guard: qualityGate },
  { from: ['Active'], event: 'restrict', to: 'Restricted', guard: needReason },
  { from: ['Restricted'], event: 'lift_restriction', to: 'Active', guard: needReason },
  {
    from: ['Active', 'Restricted'], event: 'pause', to: 'Paused',
    guard: (f) => [...(f.actorIsApproverOrSecurity ? [] : ['approver or security role']), ...needReason(f)]
  },
  {
    from: ['Active', 'Restricted', 'Approved'], event: 'kill_switch', to: 'Paused',
    guard: (f) => [...(f.actorIsApproverOrSecurity ? [] : ['security role']), ...needReason(f)]
  },
  { from: ['Paused'], event: 'resume', to: 'Active', guard: (f) => (f.riskTier === 1 && !f.rootCauseRecorded ? ['root cause (required for tier 1)'] : []) },
  {
    from: ['Discovered', 'Intake', 'Registered', 'Approved', 'Active', 'Restricted', 'Paused'], event: 'retire', to: 'Retiring', guard: needReason
  },
  {
    from: ['Retiring'], event: 'checklist_complete', to: 'Retired',
    guard: (f) => [...(f.identityRevoked ? [] : ['identity revoked']), ...(f.ledgerClosed ? [] : ['ledger closed'])]
  },
  { from: ['Discovered'], event: 'reject_not_agent', to: 'Retired', guard: needReason }
];

export function eventFor(from: State, to: State): TransitionEvent | undefined {
  return RULES.find((r) => r.to === to && (r.from === '*' || r.from.includes(from)) && r.event !== 'kill_switch')?.event;
}

export type TransitionResult = { ok: true; to: State; event: TransitionEvent } | { ok: false; missing: string[]; message: string };

export function evaluateTransition(from: State, event: TransitionEvent, facts: TransitionFacts): TransitionResult {
  const rule = RULES.find((r) => r.event === event && (r.from === '*' || r.from.includes(from)));
  if (!rule) return { ok: false, missing: [], message: `Cannot ${event.replace(/_/g, ' ')} from ${from}` };
  const missing = rule.guard(facts);
  if (missing.length) {
    return { ok: false, missing, message: `Cannot move from ${from} to ${rule.to}: missing ${missing.join(', ')}` };
  }
  return { ok: true, to: rule.to, event };
}

/** Required profile fields to leave Intake (FR-REG-02). */
export function missingRequiredFields(a: Record<string, any>): string[] {
  const req: [string, (v: any) => boolean][] = [
    ['name', (v) => !!v], ['purpose', (v) => !!v && String(v).length >= 10], ['category', (v) => !!v],
    ['platform', (v) => !!v], ['bu_id', (v) => !!v], ['owner_id', (v) => !!v], ['tech_owner_id', (v) => !!v],
    ['data_classes', (v) => Array.isArray(v) && v.length > 0], ['models', (v) => Array.isArray(v) && v.length > 0],
    ['user_population', (v) => !!v]
  ];
  return req.filter(([k, ok]) => !ok(a[k])).map(([k]) => k);
}
