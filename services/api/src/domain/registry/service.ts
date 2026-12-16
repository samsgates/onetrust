import { z } from 'zod';
import type { Db } from '../../db/pool.js';
import { one, many } from '../../db/pool.js';
import { badRequest, guardFailed, notFound, validation } from '../../lib/errors.js';
import { sha256 } from '../../lib/crypto.js';
import { canonicalJson } from '../../lib/canonical.js';
import { emit } from '../../services/outbox.js';
import { enqueue } from '../../services/jobs.js';
import { audit, type Actor } from '../../services/audit.js';
import { delegationSchema, memberRef, setMembers } from './members.js';
import { evaluateTransition, eventFor, missingRequiredFields, type State, type TransitionEvent, STATES } from './lifecycle.js';

export const CATEGORIES = ['CONV', 'TASK', 'AUTO', 'MAS', 'RPA', 'CODE', 'DATA', 'GOVA', 'GRDA', 'OBSA', 'VALA', 'CHGA'] as const;

export const agentInput = z.object({
  name: z.string().min(2).max(200),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,100}$/).optional(),
  description: z.string().max(5000).optional(),
  purpose: z.string().max(2000).optional(),
  category: z.enum(CATEGORIES),
  platform: z.string().min(2).max(60),
  bu_id: z.string().uuid().nullable().optional(),
  cost_centre: z.string().max(60).nullable().optional(),
  owner_id: z.string().uuid().nullable().optional(),
  tech_owner_id: z.string().uuid().nullable().optional(),
  autonomy_level: z.number().int().min(0).max(4).optional(),
  risk_tier: z.number().int().min(1).max(4).optional(),
  integration_depth: z.enum(['D0', 'D1', 'D2', 'D3', 'D4']).optional(),
  data_classes: z.array(z.string().max(60)).max(30).optional(),
  user_population: z.string().max(200).nullable().optional(),
  external_actions: z.boolean().optional(),
  regulated_use: z.boolean().optional(),
  environments: z.array(z.string().max(40)).max(10).optional(),
  tools: z.array(z.string().max(200)).max(200).optional(),
  models: z.array(z.string().max(200)).max(20).optional(),
  policy_keys: z.array(z.string().max(80)).max(100).optional(),
  prompt_hash: z.string().max(128).optional(),
  permissions: z.record(z.string(), z.unknown()).optional(),
  custom_attributes: z.record(z.string(), z.unknown()).optional(),
  timezone: z.string().max(60).optional(),
  approval_channel: z.string().max(200).nullable().optional(),
  fallback_model: z.string().max(200).nullable().optional(),
  content_capture: z.boolean().optional(),
  content_retention_days: z.number().int().min(1).max(30).optional(),
  sampling_rate: z.number().gt(0).max(1).optional(),
  // Multi-agent systems: delegation limits and the sub-agents this agent may delegate to.
  delegation: delegationSchema.optional(),
  members: z.array(memberRef).max(200).optional(),
  platform_links: z.array(z.object({
    platform: z.string(), platform_agent_id: z.string(), identity_id: z.string().optional(), endpoint_fingerprint: z.string().optional()
  })).optional()
});
export type AgentInput = z.infer<typeof agentInput>;

export const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 90) || 'agent';

const VERSIONED = ['models', 'tools', 'prompt_hash', 'permissions', 'policy_keys'] as const;

export async function validateCustomAttributes(db: Db, tenantId: string, attrs: Record<string, unknown>): Promise<void> {
  const defs = await many(db, `SELECT * FROM custom_attribute_def WHERE tenant_id = $1`, [tenantId]);
  const errors: { path: string; message: string }[] = [];
  const byKey = new Map(defs.map((d) => [d.key, d]));
  for (const [k, v] of Object.entries(attrs)) {
    const d = byKey.get(k);
    if (!d) { errors.push({ path: `custom_attributes.${k}`, message: 'Unknown attribute' }); continue; }
    if (v === null) continue;
    const ok =
      d.type === 'string' ? typeof v === 'string' :
      d.type === 'number' ? typeof v === 'number' && Number.isFinite(v) :
      d.type === 'enum' ? typeof v === 'string' && (d.enum_values ?? []).includes(v) :
      d.type === 'date' ? typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) :
      d.type === 'user' ? typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v) :
      d.type === 'url' ? typeof v === 'string' && /^https?:\/\/\S+$/.test(v) : false;
    if (!ok) errors.push({ path: `custom_attributes.${k}`, message: `Expected ${d.type}${d.type === 'enum' ? ` (${d.enum_values.join(', ')})` : ''}` });
  }
  for (const d of defs) if (d.required && (attrs[d.key] === undefined || attrs[d.key] === null)) errors.push({ path: `custom_attributes.${d.key}`, message: 'Required' });
  if (errors.length) throw validation('Custom attributes are invalid', errors);
}

export async function getAgent(db: Db, id: string): Promise<any> {
  const a = await one(db, `SELECT * FROM agent WHERE agent_id::text = $1 OR slug = $1`, [id]);
  if (!a) throw notFound('Agent');
  return a;
}

async function uniqueSlug(db: Db, tenantId: string, base: string): Promise<string> {
  let slug = base;
  for (let i = 2; await one(db, `SELECT 1 FROM agent WHERE tenant_id = $1 AND slug = $2`, [tenantId, slug]); i++) slug = `${base}-${i}`;
  return slug;
}

export async function createVersion(db: Db, tenantId: string, agent: any, changes: Partial<AgentInput>, reason: string, actor: string): Promise<any> {
  const last = await one(db, `SELECT * FROM agent_version WHERE agent_id = $1 ORDER BY version_no DESC LIMIT 1`, [agent.agent_id]);
  const tools = changes.tools ?? agent.tools ?? [];
  const models = changes.models ?? agent.models ?? [];
  const permissions = changes.permissions ?? last?.permissions ?? {};
  const policyKeys = changes.policy_keys ?? agent.policy_keys ?? [];
  if (last) await db.query(`UPDATE agent_version SET valid_to = now() WHERE agent_version_id = $1`, [last.agent_version_id]);
  const v = await one(db, `INSERT INTO agent_version (tenant_id, agent_id, version_no, model_refs, prompt_hash, toolset_hash, tools, permissions, policy_hash, change_reason, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`, [
    tenantId, agent.agent_id, (last?.version_no ?? 0) + 1, models, changes.prompt_hash ?? last?.prompt_hash ?? null,
    sha256(canonicalJson([...tools].sort())), tools, permissions, sha256(canonicalJson([...policyKeys].sort())), reason, actor
  ]);
  await db.query(`UPDATE agent SET current_version_id = $2 WHERE agent_id = $1`, [agent.agent_id, v.agent_version_id]);
  await emit(db, tenantId, 'agent.version_created', `agents/${agent.agent_id}`, { agent_id: agent.agent_id, version_no: v.version_no, reason });
  return v;
}

export async function syncDependencies(db: Db, tenantId: string, agentId: string, tools: string[], models: string[]): Promise<void> {
  await db.query(`DELETE FROM dependency WHERE tenant_id = $1 AND from_type = 'agent' AND from_id = $2 AND relation IN ('uses_tool','uses_model')`, [tenantId, agentId]);
  for (const t of tools) {
    await db.query(`INSERT INTO dependency (tenant_id, from_type, from_id, to_type, to_id, relation) VALUES ($1,'agent',$2,'tool',$3,'uses_tool') ON CONFLICT DO NOTHING`, [tenantId, agentId, t]);
    await db.query(`INSERT INTO tool (tenant_id, name, kind, is_write) VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id, name) DO NOTHING`,
      [tenantId, t, t.startsWith('mcp:') ? 'mcp' : 'api', /\.(update|create|delete|write|reset|send|post)/.test(t)]);
  }
  for (const m of models) {
    await db.query(`INSERT INTO dependency (tenant_id, from_type, from_id, to_type, to_id, relation) VALUES ($1,'agent',$2,'model',$3,'uses_model') ON CONFLICT DO NOTHING`, [tenantId, agentId, m]);
  }
  const { syncAgentMcpDependencies } = await import('../mcp/service.js');
  await syncAgentMcpDependencies(db, tenantId, agentId, tools);
}

export async function createAgent(db: Db, tenantId: string, input: AgentInput, actor: Actor, initialState: State = 'Intake'): Promise<any> {
  if (input.custom_attributes) await validateCustomAttributes(db, tenantId, input.custom_attributes);
  const slug = await uniqueSlug(db, tenantId, input.slug ?? slugify(input.name));
  const tier = input.risk_tier ?? 3;
  const a = await one(db, `INSERT INTO agent (tenant_id, slug, name, description, purpose, category, platform, bu_id, cost_centre, owner_id, tech_owner_id,
      autonomy_level, risk_tier, lifecycle_state, integration_depth, data_classes, user_population, external_actions, regulated_use, environments,
      tools, models, policy_keys, custom_attributes, timezone, approval_channel, fallback_model, content_capture, content_retention_days, sampling_rate, delegation, recertify_due)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,
      (now() + make_interval(days => CASE $13::smallint WHEN 1 THEN 90 WHEN 2 THEN 180 ELSE 365 END))::date)
    RETURNING *`, [
    tenantId, slug, input.name, input.description ?? '', input.purpose ?? '', input.category, input.platform, input.bu_id ?? null,
    input.cost_centre ?? null, input.owner_id ?? null, input.tech_owner_id ?? null, input.autonomy_level ?? 0, tier, initialState,
    input.integration_depth ?? 'D0', input.data_classes ?? [], input.user_population ?? null, input.external_actions ?? false,
    input.regulated_use ?? false, input.environments ?? [], input.tools ?? [], input.models ?? [], input.policy_keys ?? [],
    input.custom_attributes ?? {}, input.timezone ?? 'UTC', input.approval_channel ?? null, input.fallback_model ?? null,
    input.content_capture ?? false, input.content_retention_days ?? 30, input.sampling_rate ?? 1, input.delegation ?? {}
  ]);
  await createVersion(db, tenantId, a, input.delegation ? { ...input, permissions: { ...(input.permissions ?? {}), delegation: input.delegation } } : input, 'initial registration', actor.id);
  await syncDependencies(db, tenantId, a.agent_id, a.tools, a.models);
  for (const l of input.platform_links ?? []) {
    await db.query(`INSERT INTO platform_link (tenant_id, agent_id, platform, platform_agent_id, identity_id, endpoint_fingerprint, match_method)
                    VALUES ($1,$2,$3,$4,$5,$6,'explicit')`, [tenantId, a.agent_id, l.platform, l.platform_agent_id, l.identity_id ?? null, l.endpoint_fingerprint ?? null]);
  }
  await db.query(`INSERT INTO agent_state_transition (tenant_id, agent_id, from_state, to_state, event, actor, reason) VALUES ($1,$2,NULL,$3,'created',$4,'registered')`,
    [tenantId, a.agent_id, initialState, actor.id]);
  if (input.members?.length) await setMembers(db, tenantId, a.agent_id, input.members, actor);
  await audit(db, tenantId, actor, { action: 'agent.registered', subjectType: 'agent', subjectId: a.agent_id, after: a });
  await emit(db, tenantId, 'agent.registered', `agents/${a.agent_id}`, { agent_id: a.agent_id, name: a.name, platform: a.platform, state: initialState });
  return getAgent(db, a.agent_id);
}

const PATCHABLE = ['name', 'description', 'purpose', 'category', 'platform', 'bu_id', 'cost_centre', 'owner_id', 'tech_owner_id', 'autonomy_level',
  'risk_tier', 'integration_depth', 'data_classes', 'user_population', 'external_actions', 'regulated_use', 'environments', 'tools', 'models',
  'policy_keys', 'custom_attributes', 'timezone', 'approval_channel', 'fallback_model', 'content_capture', 'content_retention_days', 'sampling_rate', 'delegation'] as const;

const GATEWAY_FIELDS = new Set(['risk_tier', 'autonomy_level', 'tools', 'models', 'policy_keys', 'fallback_model', 'approval_channel', 'data_classes', 'sampling_rate', 'content_capture', 'delegation', 'bu_id', 'timezone', 'integration_depth']);

export async function updateAgent(db: Db, tenantId: string, id: string, patch: Partial<AgentInput>, actor: Actor): Promise<any> {
  const before = await getAgent(db, id);
  if (before.lifecycle_state === 'Retired') throw badRequest('Retired agents cannot be changed');
  // JSON Merge Patch semantics for custom_attributes.
  if (patch.custom_attributes) {
    const merged = { ...before.custom_attributes };
    for (const [k, v] of Object.entries(patch.custom_attributes)) { if (v === null) delete merged[k]; else merged[k] = v; }
    await validateCustomAttributes(db, tenantId, merged);
    patch = { ...patch, custom_attributes: merged };
  }
  // Enforce tenant content_capture policy when enabling content capture or setting retention days.
  if (patch.content_capture === true || patch.content_retention_days !== undefined) {
    const t = await one(db, `SELECT settings FROM tenant WHERE tenant_id = $1`, [tenantId]);
    if (patch.content_capture === true && t?.settings?.content_capture_allowed !== true) {
      throw badRequest('Content capture is disabled by tenant settings');
    }
    const maxDays = Number(t?.settings?.content_retention_days_max ?? 30);
    if (patch.content_retention_days !== undefined && patch.content_retention_days > maxDays) {
      throw badRequest(`content_retention_days cannot exceed tenant maximum of ${maxDays} days`);
    }
  }
  // Delegation limits are part of the agent's permissions: a change is versioned.
  if (patch.delegation !== undefined && canonicalJson(patch.delegation) !== canonicalJson(before.delegation ?? {})) {
    const last = await one(db, `SELECT permissions FROM agent_version WHERE agent_version_id = $1`, [before.current_version_id]);
    patch = { ...patch, permissions: { ...(last?.permissions ?? {}), ...(patch.permissions ?? {}), delegation: patch.delegation } };
  }
  const sets: string[] = [];
  const params: unknown[] = [before.agent_id];
  for (const k of PATCHABLE) {
    if ((patch as any)[k] === undefined) continue;
    params.push((patch as any)[k]);
    sets.push(`${k} = $${params.length}`);
  }
  if (patch.owner_id) sets.push('orphaned_at = NULL');
  const after = sets.length ? await one(db, `UPDATE agent SET ${sets.join(', ')} WHERE agent_id = $1 RETURNING *`, params) : before;
  const versionedChange = VERSIONED.some((k) => {
    if ((patch as any)[k] === undefined) return false;
    if (k === 'prompt_hash' || k === 'permissions') return true;
    return canonicalJson([...((patch as any)[k] ?? [])].sort()) !== canonicalJson([...(before[k] ?? [])].sort());
  });
  if (versionedChange) {
    const v = await createVersion(db, tenantId, after, patch, 'model, prompt, tools, permissions or policies changed', actor.id);
    // A live agent that changed version must prove the new version on its regression dataset.
    if (['Active', 'Restricted'].includes(after.lifecycle_state)) {
      const { qualityGate } = await import('../quality/experiments.js');
      const gate = await qualityGate(db, { ...after, current_version_id: v.agent_version_id });
      if (gate.required && !gate.passed) {
        const { raiseFinding } = await import('../change/findings.js');
        await raiseFinding(db, tenantId, {
          agent_id: after.agent_id, type: 'quality_drift', severity: after.risk_tier <= 2 ? 'high' : 'medium',
          title: `${after.name} version ${v.version_no} is live without a passing experiment`,
          detail: `${gate.reason}. Run the regression dataset against version ${v.version_no}.`,
          metrics: { version_no: v.version_no, dataset_id: gate.dataset_id }, dedupe: `quality_gate:${after.agent_id}:${v.version_no}`
        });
      }
    }
  }
  if (patch.tools || patch.models) await syncDependencies(db, tenantId, after.agent_id, after.tools, after.models);
  if (patch.members !== undefined) await setMembers(db, tenantId, after.agent_id, patch.members, actor);
  await audit(db, tenantId, actor, { action: 'agent.updated', subjectType: 'agent', subjectId: before.agent_id, before, after });
  await emit(db, tenantId, 'agent.updated', `agents/${before.agent_id}`, { agent_id: before.agent_id, fields: Object.keys(patch) });
  if (Object.keys(patch).some((k) => GATEWAY_FIELDS.has(k))) {
    await enqueue(db, tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${tenantId}` });
  }
  return getAgent(db, before.agent_id);
}

export async function effectivePolicyKeys(db: Db, agent: any): Promise<string[]> {
  const rows = await many(db, `SELECT key, scope FROM policy WHERE status = 'active' AND mode <> 'off'`);
  const keys = new Set<string>(agent.policy_keys ?? []);
  for (const r of rows) if (policyAppliesTo(r.scope, agent)) keys.add(r.key);
  return [...keys];
}

export function policyAppliesTo(scope: any, agent: any): boolean {
  if (!scope || scope.all) return true;
  if (scope.agent_ids?.length && !scope.agent_ids.includes(agent.agent_id)) return false;
  if (scope.bu_ids?.length && !scope.bu_ids.includes(agent.bu_id)) return false;
  if (scope.categories?.length && !scope.categories.includes(agent.category)) return false;
  if (scope.tiers?.length && !scope.tiers.includes(agent.risk_tier)) return false;
  if (scope.platforms?.length && !scope.platforms.includes(agent.platform)) return false;
  if (scope.min_autonomy !== undefined && agent.autonomy_level < scope.min_autonomy) return false;
  return true;
}

export interface TransitionOpts { to?: State; event?: TransitionEvent; reason?: string; actor: Actor; actorRoles: string[]; skipApproval?: boolean }

/** Apply a lifecycle transition with its guards; records actor, time and reason. */
export async function transitionAgent(db: Db, tenantId: string, id: string, opts: TransitionOpts): Promise<any> {
  const a = await getAgent(db, id);
  const from = a.lifecycle_state as State;
  const event = opts.event ?? (opts.to ? eventFor(from, opts.to) : undefined);
  if (!event) throw badRequest(`No transition from ${from} to ${opts.to ?? '?'}. Allowed states: ${STATES.join(', ')}`);
  const contract = await one(db, `SELECT 1 FROM intent_contract WHERE agent_id = $1 AND status = 'approved'`, [a.agent_id]);
  const policyKeys = await effectivePolicyKeys(db, a);
  const facts = {
    ownerAssigned: !!a.owner_id,
    requiredFieldsMissing: missingRequiredFields(a),
    riskTier: a.risk_tier,
    hasApprovedContract: !!contract,
    policiesBound: policyKeys.length > 0,
    actorIsApproverOrSecurity: opts.actorRoles.some((r) => ['security_analyst', 'governance_lead', 'tenant_admin', 'agent_owner', 'business_owner'].includes(r))
      && (event !== 'kill_switch' || opts.actorRoles.some((r) => ['security_analyst', 'tenant_admin'].includes(r))),
    actorIsGovernanceApprover: opts.skipApproval === true || opts.actorRoles.some((r) => ['security_analyst', 'governance_lead', 'tenant_admin'].includes(r)),
    rootCauseRecorded: !!(await one(db, `SELECT 1 FROM incident WHERE agent_id = $1 AND root_cause IS NOT NULL AND opened_at > now() - interval '90 days'`, [a.agent_id])) || !!(opts.reason && opts.reason.toLowerCase().startsWith('root cause:')),
    identityRevoked: !!(await one(db, `SELECT 1 FROM change_action WHERE agent_id = $1 AND action_type IN ('revoke_identity','retire','kill') AND state IN ('executed','verified')`, [a.agent_id])) || a.platform === 'custom',
    ledgerClosed: !(await one(db, `SELECT 1 FROM intent_contract WHERE agent_id = $1 AND status IN ('approved','in_review','draft')`, [a.agent_id])),
    reason: opts.reason,
    qualityGateRequired: false,
    qualityGatePassed: true
  };
  if (event === 'approval_granted' || event === 'first_production_run') {
    const { qualityGate } = await import('../quality/experiments.js');
    const gate = await qualityGate(db, a);
    facts.qualityGateRequired = gate.required;
    facts.qualityGatePassed = gate.passed;
  }
  const res = evaluateTransition(from, event, facts);
  if (!res.ok) throw guardFailed(res.message, res.missing);
  const extra = res.to === 'Retired' ? ', retired_at = now()' : res.to === 'Active' && !a.first_run_at ? ', first_run_at = now()' : '';
  await db.query(`UPDATE agent SET lifecycle_state = $2 ${extra} WHERE agent_id = $1`, [a.agent_id, res.to]);
  if (res.to === 'Retired') {
    // A retired agent's identity is revoked for good, with its keys.
    await db.query(`UPDATE agent_key SET revoked_at = now() WHERE agent_id = $1 AND revoked_at IS NULL`, [a.agent_id]);
    await db.query(`UPDATE agent_identity SET status = 'revoked', status_reason = 'agent retired', status_changed_at = now(), status_changed_by = $2 WHERE agent_id = $1 AND status <> 'revoked'`, [a.agent_id, opts.actor.id]);
  }
  await db.query(`INSERT INTO agent_state_transition (tenant_id, agent_id, from_state, to_state, event, actor, reason) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [tenantId, a.agent_id, from, res.to, event, opts.actor.id, opts.reason ?? null]);
  await audit(db, tenantId, opts.actor, { action: `agent.transition.${event}`, subjectType: 'agent', subjectId: a.agent_id, payload: { from, to: res.to, reason: opts.reason } });
  await emit(db, tenantId, 'agent.state_changed', `agents/${a.agent_id}`, { agent_id: a.agent_id, from, to: res.to, event, reason: opts.reason ?? null });
  await enqueue(db, tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${tenantId}` });
  return getAgent(db, a.agent_id);
}
