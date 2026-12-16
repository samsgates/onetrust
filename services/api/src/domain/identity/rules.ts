import { isIP } from 'node:net';
import { z } from 'zod';

/**
 * Access rules: context-based (conditional) access for agent identities. The gateway evaluates
 * them on every call (services/gateway/internal/server/access.go); this module validates them
 * and answers "which rules apply to this agent" for the console.
 *
 * Semantics, as in conditional access for people:
 * - Assignments pick the agents: included when `all` is set or any include list matches,
 *   unless any exclude list matches (exclusions win).
 * - Every condition that is present must match the call. A rule with no conditions matches
 *   every call of its agents. Without a phases condition a rule covers the request phases
 *   (model_call, tool_call, delegate), not output checks.
 * - When it matches, the grant control applies: block (deny) or require_approval (hold for a
 *   person). State report_only records what would have happened without enforcing it.
 */

export const RULE_STATES = ['on', 'report_only', 'off'] as const;
export const GRANT_CONTROLS = ['block', 'require_approval'] as const;
export const PHASES = ['model_call', 'tool_call', 'output', 'delegate'] as const;
export const RISK_LEVELS = ['low', 'medium', 'high'] as const;

/** Accepts an IPv4/IPv6 address or CIDR block and returns it in CIDR form. */
export function normalizeCidr(raw: string): string | null {
  const s = raw.trim();
  const [addr, bits, ...rest] = s.split('/');
  if (rest.length) return null;
  const v = isIP(addr);
  if (!v) return null;
  const max = v === 4 ? 32 : 128;
  if (bits === undefined) return `${addr}/${max}`;
  if (!/^\d{1,3}$/.test(bits) || Number(bits) > max) return null;
  return `${addr}/${Number(bits)}`;
}

export function validTimezone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

const cidr = z.string().max(64).transform((s, c) => {
  const n = normalizeCidr(s);
  if (!n) { c.addIssue({ code: 'custom', message: `"${s}" is not an IP address or CIDR block` }); return z.NEVER; }
  return n;
});
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM, 24-hour');
const inOrNot = z.enum(['in', 'not_in']);
const label = z.string().trim().min(1).max(60);

const assignmentSet = z.object({
  agent_ids: z.array(z.string().uuid()).max(500).optional(),
  risk_tiers: z.array(z.number().int().min(1).max(4)).max(4).optional(),
  platforms: z.array(label).max(50).optional(),
  bu_ids: z.array(z.string().uuid()).max(200).optional(),
  categories: z.array(label).max(50).optional()
}).strict();

export const assignmentsSchema = z.object({
  include: assignmentSet.extend({ all: z.boolean().optional() }).strict().default({}),
  exclude: assignmentSet.default({})
}).strict().refine((a) => a.include.all || Object.entries(a.include).some(([k, v]) => k !== 'all' && Array.isArray(v) && v.length > 0),
  { message: 'Include all agents, or at least one agent, risk tier, platform, business unit or category', path: ['include'] });

export const conditionsSchema = z.object({
  networks: z.object({ mode: inOrNot, cidrs: z.array(cidr).min(1).max(200) }).strict().optional(),
  schedule: z.object({
    mode: inOrNot,
    days: z.array(z.number().int().min(1).max(7)).min(1).max(7).default([1, 2, 3, 4, 5, 6, 7]),
    start: hhmm,
    end: hhmm,
    timezone: z.string().max(64).refine(validTimezone, 'Unknown time zone').optional()
  }).strict().refine((s) => s.start !== s.end, { message: 'start and end must differ', path: ['end'] }).optional(),
  environments: z.object({ mode: inOrNot, values: z.array(z.string().trim().toLowerCase().min(1).max(40)).min(1).max(20) }).strict().optional(),
  phases: z.array(z.enum(PHASES)).min(1).max(4).optional(),
  operations: z.array(z.enum(['read', 'write'])).min(1).max(2).optional(),
  risk: z.object({ min_level: z.enum(RISK_LEVELS) }).strict().optional(),
  delegated: z.boolean().optional(),
  credential_age_days: z.object({ over: z.number().int().min(1).max(3650) }).strict().optional()
}).strict();

export const ruleInput = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).default(''),
  state: z.enum(RULE_STATES).default('report_only'),
  priority: z.number().int().min(0).max(10000).default(100),
  assignments: assignmentsSchema,
  conditions: conditionsSchema.default({}),
  grant_control: z.enum(GRANT_CONTROLS)
});
export type RuleInput = z.infer<typeof ruleInput>;
export const rulePatch = ruleInput.partial();

export interface AgentFacts { agent_id: string; risk_tier: number; platform: string | null; bu_id: string | null; category: string | null }

function hits(set: Record<string, any> | undefined, a: AgentFacts): boolean {
  if (!set) return false;
  const lower = (v: string | null) => (v ?? '').toLowerCase();
  return !!(set.agent_ids?.includes(a.agent_id)
    || set.risk_tiers?.includes(Number(a.risk_tier))
    || set.platforms?.some((p: string) => p.toLowerCase() === lower(a.platform))
    || (a.bu_id && set.bu_ids?.includes(a.bu_id))
    || set.categories?.some((c: string) => c.toLowerCase() === lower(a.category)));
}

/** Whether a rule's assignments include the agent (same logic as the gateway). */
export function appliesTo(assignments: any, a: AgentFacts): boolean {
  const inc = assignments?.include ?? {};
  if (hits(assignments?.exclude, a)) return false;
  return inc.all === true || hits(inc, a);
}

/** One-line, human description of a rule's conditions, for lists and audit. */
export function describeConditions(c: any): string[] {
  const out: string[] = [];
  if (!c) return out;
  const word = (m: string) => (m === 'in' ? 'from' : 'outside');
  if (c.networks) out.push(`network ${word(c.networks.mode)} ${c.networks.cidrs.join(', ')}`);
  if (c.schedule) {
    const days = c.schedule.days?.length === 7 ? 'any day' : (c.schedule.days ?? []).map((d: number) => ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][d - 1]).join(',');
    out.push(`time ${c.schedule.mode === 'in' ? 'within' : 'outside'} ${days} ${c.schedule.start}-${c.schedule.end}${c.schedule.timezone ? ` ${c.schedule.timezone}` : ' (agent time zone)'}`);
  }
  if (c.environments) out.push(`environment ${c.environments.mode === 'in' ? 'is' : 'is not'} ${c.environments.values.join(' or ')}`);
  if (c.phases) out.push(`phase is ${c.phases.join(' or ')}`);
  if (c.operations) out.push(`operation is ${c.operations.join(' or ')}`);
  if (c.risk) out.push(`request risk ${c.risk.min_level} or higher`);
  if (c.delegated !== undefined) out.push(c.delegated ? 'called by an orchestrator' : 'called directly');
  if (c.credential_age_days) out.push(`key older than ${c.credential_age_days.over} days`);
  return out;
}
