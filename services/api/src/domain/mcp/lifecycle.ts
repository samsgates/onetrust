/**
 * MCP server lifecycle. Pure, like the agent state machine: guards run against facts the caller
 * loads, so the rules are unit-testable without a database.
 *
 *   Discovered --submit--> Intake --approve--> Approved
 *                                 --reject---> Rejected --submit--> Intake
 *   Approved --restrict--> Restricted --lift_restriction--> Approved
 *   Approved | Restricted --suspend--> Suspended --reinstate--> Approved
 *   any but Retired --retire--> Retired
 *
 * Approval only happens through the approval workflow (submit opens a request; its decision
 * fires approve or reject), so "approve" and "reject" are not offered as direct transitions.
 */
export const MCP_STATES = ['Discovered', 'Intake', 'Approved', 'Restricted', 'Suspended', 'Rejected', 'Retired'] as const;
export type McpState = (typeof MCP_STATES)[number];

/** States in which the gateway lets calls through (Restricted: read-only tools only). */
export const CALLABLE_STATES: McpState[] = ['Approved', 'Restricted'];

export type McpEvent = 'submit' | 'approve' | 'reject' | 'restrict' | 'lift_restriction' | 'suspend' | 'reinstate' | 'retire';

export interface McpFacts {
  ownerAssigned: boolean;
  endpointKnown: boolean;
  toolsCatalogued: number;
  riskTier: number;
  reason?: string;
  /** The actor holds mcp:approve (governance or security). */
  actorCanApprove: boolean;
}

interface Rule { from: McpState[]; event: McpEvent; to: McpState; direct: boolean; guard: (f: McpFacts) => string[] }

const needReason = (f: McpFacts) => (f.reason && f.reason.trim() ? [] : ['reason']);
const needApprover = (f: McpFacts) => (f.actorCanApprove ? [] : ['governance or security role']);

export const MCP_RULES: Rule[] = [
  {
    from: ['Discovered', 'Rejected'], event: 'submit', to: 'Intake', direct: false,
    guard: (f) => [
      ...(f.ownerAssigned ? [] : ['owner']),
      ...(f.endpointKnown ? [] : ['endpoint URL']),
      ...(f.toolsCatalogued > 0 ? [] : ['at least one catalogued tool'])
    ]
  },
  { from: ['Intake'], event: 'approve', to: 'Approved', direct: false, guard: () => [] },
  { from: ['Intake'], event: 'reject', to: 'Rejected', direct: false, guard: () => [] },
  { from: ['Approved'], event: 'restrict', to: 'Restricted', direct: true, guard: (f) => [...needApprover(f), ...needReason(f)] },
  { from: ['Restricted'], event: 'lift_restriction', to: 'Approved', direct: true, guard: (f) => [...needApprover(f), ...needReason(f)] },
  { from: ['Approved', 'Restricted'], event: 'suspend', to: 'Suspended', direct: true, guard: (f) => [...needApprover(f), ...needReason(f)] },
  { from: ['Suspended'], event: 'reinstate', to: 'Approved', direct: true, guard: (f) => [...needApprover(f), ...needReason(f)] },
  { from: ['Discovered', 'Intake', 'Rejected'], event: 'retire', to: 'Retired', direct: true, guard: needReason },
  { from: ['Approved', 'Restricted', 'Suspended'], event: 'retire', to: 'Retired', direct: true, guard: (f) => [...needApprover(f), ...needReason(f)] }
];

export function mcpEventFor(from: McpState, to: McpState): McpEvent | undefined {
  return MCP_RULES.find((r) => r.direct && r.to === to && r.from.includes(from))?.event;
}

export type McpTransitionResult = { ok: true; to: McpState; event: McpEvent } | { ok: false; missing: string[]; message: string };

export function evaluateMcpTransition(from: McpState, event: McpEvent, facts: McpFacts): McpTransitionResult {
  const rule = MCP_RULES.find((r) => r.event === event && r.from.includes(from));
  if (!rule) return { ok: false, missing: [], message: `Cannot ${event.replace(/_/g, ' ')} an MCP server that is ${from}` };
  const missing = rule.guard(facts);
  if (missing.length) return { ok: false, missing, message: `Cannot move from ${from} to ${rule.to}: missing ${missing.join(', ')}` };
  return { ok: true, to: rule.to, event };
}

/**
 * Approvers for an MCP server intake: tier 1 and 2 servers need security, then governance
 * (sequential); tier 3 and 4 need governance only.
 */
export function approvalSteps(riskTier: number): { role: string; order: number }[] {
  return riskTier <= 2
    ? [{ role: 'security_analyst', order: 1 }, { role: 'governance_lead', order: 2 }]
    : [{ role: 'governance_lead', order: 1 }];
}

/** Recertification interval by tier, matching agents. */
export const recertifyDays = (tier: number) => (tier === 1 ? 90 : tier === 2 ? 180 : 365);

const WRITE_VERBS = ['create', 'update', 'delete', 'remove', 'add', 'write', 'set', 'send', 'post', 'put', 'patch', 'grant', 'revoke', 'assign', 'close', 'approve',
  'submit', 'execute', 'run', 'transfer', 'pay', 'disable', 'enable', 'insert', 'upload', 'move', 'rename', 'merge', 'push', 'publish', 'cancel'];

/**
 * Classify a tool as read or write. MCP annotations win (readOnlyHint, destructiveHint); otherwise
 * the verb in the name decides, the same way the gateway infers operations.
 */
export function inferOperation(name: string, annotations: Record<string, unknown> = {}): 'read' | 'write' {
  if (annotations.readOnlyHint === true) return 'read';
  if (annotations.destructiveHint === true || annotations.readOnlyHint === false) return 'write';
  // Words of the name: snake, kebab, dotted and camelCase all split.
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some((w) => WRITE_VERBS.includes(w))) return 'write';
  return 'read';
}

/** Suggested tool risk from its operation and annotations. */
export function inferRisk(operation: 'read' | 'write', annotations: Record<string, unknown> = {}): 'low' | 'medium' | 'high' | 'critical' {
  if (annotations.destructiveHint === true) return 'high';
  if (operation === 'write') return annotations.openWorldHint === true ? 'high' : 'medium';
  return 'low';
}

/** Normalise a server key seen in traffic (a gateway path name or a URL) to a registry slug. */
export function slugFromKey(key: string): string {
  let s = key.trim().toLowerCase();
  try { if (/^[a-z]+:\/\//.test(s)) { const u = new URL(s); s = u.hostname.replace(/^(www|mcp|api)\./, '').split('.')[0] + (u.pathname.length > 1 ? '-' + u.pathname.split('/').filter(Boolean).pop() : ''); } } catch { /* not a URL */ }
  s = s.replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 63);
  return s || 'mcp-server';
}

/** Tenant setting mcp_enforcement: enforce (default), monitor (allow and record), off (registry not consulted). */
export function enforcementMode(v: unknown): 'enforce' | 'monitor' | 'off' {
  return v === 'monitor' || v === 'off' ? v : 'enforce';
}
