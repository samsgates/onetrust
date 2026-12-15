import { forbidden } from '../lib/errors.js';

export const ROLES = [
  'tenant_admin', 'governance_lead', 'security_analyst', 'business_owner', 'agent_owner',
  'finops_analyst', 'platform_engineer', 'auditor', 'viewer'
] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'agents:read', 'agents:write', 'agents:transition', 'agents:import', 'agents:keys',
  'discovery:run', 'discovery:resolve',
  'mcp:read', 'mcp:write', 'mcp:approve',
  'intake:read', 'intake:submit', 'intake:review', 'intake:approve', 'intake:cohorts',
  'policies:read', 'policies:write', 'policies:activate',
  'access:read', 'access:write',
  'risk:assess', 'risk:override',
  'compliance:read', 'compliance:write', 'evidence:generate',
  'contracts:read', 'contracts:write', 'contracts:approve_finance',
  'ledger:read', 'ledger:write', 'ledger:close', 'ledger:export',
  'telemetry:read', 'events:ingest', 'costs:read', 'costs:write',
  'findings:read', 'findings:write',
  'recommendations:read', 'recommendations:decide',
  'actions:read', 'actions:create', 'actions:approve', 'killswitch:execute', 'experiments:write',
  'portfolio:read', 'portfolio:write',
  'connectors:read', 'connectors:write', 'connectors:act_scope',
  'approvals:read', 'approvals:decide',
  'admin:users', 'admin:tenant', 'admin:clients', 'admin:webhooks',
  'audit:read', 'notifications:read', 'scim:provision',
  // Quality: reviewer annotations, evaluators (live scoring), datasets and experiments.
  'annotations:write', 'evaluators:write', 'datasets:write'
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const READ_ALL: Permission[] = [
  'agents:read', 'mcp:read', 'intake:read', 'policies:read', 'access:read', 'compliance:read', 'contracts:read',
  'ledger:read', 'telemetry:read', 'costs:read', 'findings:read', 'recommendations:read', 'actions:read',
  'portfolio:read', 'connectors:read', 'approvals:read', 'notifications:read'
];

// Role matrix (FR-ADM-02). Row-level business unit scoping is applied separately.
export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  tenant_admin: [...PERMISSIONS],
  governance_lead: [
    ...READ_ALL, 'agents:write', 'agents:transition', 'agents:import', 'discovery:run', 'discovery:resolve', 'mcp:write', 'mcp:approve',
    'intake:submit', 'intake:review', 'intake:approve', 'intake:cohorts', 'policies:write', 'policies:activate',
    'access:write', 'risk:assess', 'risk:override', 'compliance:write', 'evidence:generate', 'contracts:write',
    'findings:write', 'recommendations:decide', 'actions:create', 'actions:approve', 'portfolio:write',
    'approvals:decide', 'audit:read', 'annotations:write', 'evaluators:write', 'datasets:write'
  ],
  security_analyst: [
    ...READ_ALL, 'agents:transition', 'agents:keys', 'mcp:approve', 'access:write', 'risk:assess', 'intake:review',
    'findings:write', 'actions:create', 'actions:approve', 'killswitch:execute', 'approvals:decide', 'audit:read', 'annotations:write'
  ],
  business_owner: [
    ...READ_ALL, 'agents:write', 'agents:transition', 'intake:submit', 'intake:review', 'contracts:write',
    'recommendations:decide', 'actions:create', 'actions:approve', 'approvals:decide', 'events:ingest', 'annotations:write'
  ],
  agent_owner: [
    ...READ_ALL, 'agents:write', 'agents:transition', 'agents:keys', 'mcp:write', 'intake:submit', 'contracts:write',
    'recommendations:decide', 'actions:create', 'actions:approve', 'approvals:decide', 'risk:assess', 'experiments:write',
    'annotations:write', 'evaluators:write', 'datasets:write'
  ],
  finops_analyst: [
    ...READ_ALL, 'ledger:write', 'ledger:close', 'ledger:export', 'contracts:approve_finance', 'costs:write',
    'events:ingest', 'approvals:decide'
  ],
  platform_engineer: [
    ...READ_ALL, 'agents:write', 'agents:import', 'agents:keys', 'discovery:run', 'discovery:resolve', 'mcp:write',
    'connectors:write', 'events:ingest', 'costs:write', 'experiments:write', 'intake:submit', 'evaluators:write', 'datasets:write'
  ],
  auditor: [...READ_ALL, 'audit:read', 'evidence:generate', 'ledger:export'],
  viewer: ['agents:read', 'mcp:read', 'ledger:read', 'portfolio:read', 'contracts:read', 'notifications:read', 'telemetry:read']
};

export interface RoleGrant { role: Role; bu_ids: string[] | null }

export interface Principal {
  kind: 'user' | 'client' | 'service';
  id: string;
  name: string;
  email?: string;
  tenantId: string;
  roles: RoleGrant[];
  personId?: string | null;
}

export function permissionsOf(p: Principal): Set<Permission> {
  const out = new Set<Permission>();
  for (const g of p.roles) for (const perm of ROLE_PERMISSIONS[g.role] ?? []) out.add(perm);
  return out;
}

export function can(p: Principal, perm: Permission): boolean {
  return permissionsOf(p).has(perm);
}

export function requirePerm(p: Principal, perm: Permission): void {
  if (!can(p, perm)) throw forbidden(`Missing permission ${perm}`);
}

export const hasRole = (p: Principal, ...roles: Role[]) => p.roles.some((g) => roles.includes(g.role));

/**
 * Business units the principal may see for a permission. null = all units.
 * A grant without bu_ids gives tenant-wide scope; otherwise scopes are unioned.
 */
export function buScope(p: Principal, perm: Permission): string[] | null {
  const scope = new Set<string>();
  for (const g of p.roles) {
    if (!(ROLE_PERMISSIONS[g.role] ?? []).includes(perm)) continue;
    if (g.bu_ids == null) return null;
    for (const b of g.bu_ids) scope.add(b);
  }
  return [...scope];
}

export function assertBuAccess(p: Principal, perm: Permission, buId: string | null | undefined): void {
  requirePerm(p, perm);
  const scope = buScope(p, perm);
  if (scope === null) return;
  if (!buId || !scope.includes(buId)) throw forbidden('This record is outside your business unit scope');
}
