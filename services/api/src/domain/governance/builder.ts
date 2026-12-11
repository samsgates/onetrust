import { z } from 'zod';

/**
 * No-code policy builder (FR-GOV-01): a small rule model that compiles to Rego.
 * The generated module follows the platform convention: package platform.policies.<key>
 * with a `decisions` set (hand-written policies may also define a single `decision`).
 */
export const builderSchema = z.object({
  rule: z.string().regex(/^[a-z0-9_]{2,60}$/),
  when: z.object({
    phase: z.enum(['model_call', 'tool_call', 'output', 'delegate']).optional(),
    tools: z.array(z.string()).optional(),
    operation: z.enum(['read', 'write']).optional(),
    resource_priority: z.number().int().optional(),
    min_autonomy: z.number().int().min(0).max(4).optional(),
    tiers: z.array(z.number().int().min(1).max(4)).optional(),
    data_labels: z.array(z.string()).optional(),
    detector: z.object({ name: z.string().regex(/^[a-z_]+$/), gte: z.number().min(0).max(1) }).optional(),
    cost_cap_pct_gte: z.number().min(0).max(10).optional(),
    tool_not_allowlisted: z.boolean().optional(),
    // Multi-agent systems: the call is part of a delegation at or below this depth, or to an unregistered member.
    delegation_depth_gte: z.number().int().min(1).max(10).optional(),
    undeclared_delegation: z.boolean().optional()
  }),
  then: z.object({
    result: z.enum(['deny', 'redact', 'transform', 'require_approval', 'route', 'throttle']),
    route: z.string().optional(),
    timeout_s: z.number().int().min(10).max(86400).optional(),
    on_timeout: z.enum(['deny', 'allow']).optional(),
    target_model: z.string().optional(),
    max_rpm: z.number().int().min(1).optional(),
    redact: z.array(z.string()).optional()
  })
});
export type BuilderRule = z.infer<typeof builderSchema>;

export const packageFor = (key: string) => `platform.policies.${key.replace(/[^a-z0-9]/g, '_')}`;
const lit = (v: unknown) => JSON.stringify(v);

export function builderToRego(key: string, rules: BuilderRule[]): string {
  // Rules contribute to a `decisions` set so that several matching rules never conflict;
  // the gateway combines them by precedence (deny > require_approval > throttle > route > redact > transform > allow).
  const lines = [`package ${packageFor(key)}`, '', 'import rego.v1', ''];
  for (const r of rules) {
    const w = r.when;
    const cond: string[] = [];
    if (w.phase) cond.push(`input.phase == ${lit(w.phase)}`);
    if (w.tools?.length) cond.push(`input.action.tool in ${lit(w.tools).replace(/^\[/, '{').replace(/\]$/, '}')}`);
    if (w.operation) cond.push(`input.action.operation == ${lit(w.operation)}`);
    if (w.resource_priority !== undefined) cond.push(`input.resource.priority == ${w.resource_priority}`);
    if (w.min_autonomy !== undefined) cond.push(`input.agent.autonomy_level >= ${w.min_autonomy}`);
    if (w.tiers?.length) cond.push(`input.agent.risk_tier in ${lit(w.tiers).replace(/^\[/, '{').replace(/\]$/, '}')}`);
    if (w.data_labels?.length) cond.push(`some label in input.resource.labels`, `label in ${lit(w.data_labels).replace(/^\[/, '{').replace(/\]$/, '}')}`);
    if (w.detector) cond.push(`input.input.detectors.${w.detector.name} >= ${w.detector.gte}`);
    if (w.cost_cap_pct_gte !== undefined) cond.push(`input.agent.contract.cost_cap_monthly > 0`, `input.context.cost_mtd >= ${w.cost_cap_pct_gte} * input.agent.contract.cost_cap_monthly`);
    if (w.tool_not_allowlisted) cond.push(`input.phase == "tool_call"`, `not input.action.tool in {t | some t in input.agent.tools}`);
    if (w.delegation_depth_gte !== undefined) cond.push(`input.delegation.present == true`, `input.delegation.depth >= ${w.delegation_depth_gte}`);
    if (w.undeclared_delegation) cond.push(`input.delegation.present == true`, `input.delegation.declared == false`);
    if (!cond.length) cond.push('true');
    const t = r.then;
    const out: Record<string, unknown> = { result: t.result, rule: r.rule };
    if (t.route) out.route = t.route;
    if (t.timeout_s) out.timeout_s = t.timeout_s;
    if (t.on_timeout) out.on_timeout = t.on_timeout;
    if (t.target_model) out.target_model = t.target_model;
    if (t.max_rpm) out.max_rpm = t.max_rpm;
    if (t.redact) out.redact = t.redact;
    lines.push(`decisions contains ${lit(out)} if {`, ...cond.map((c) => `  ${c}`), '}', '');
  }
  return lines.join('\n');
}

export function packageOf(rego: string): string | null {
  const m = /^\s*package\s+([A-Za-z0-9_.]+)/m.exec(rego);
  return m ? m[1] : null;
}
