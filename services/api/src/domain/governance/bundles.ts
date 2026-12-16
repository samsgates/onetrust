import type { Db } from '../../db/pool.js';
import { one, many } from '../../db/pool.js';
import { canonicalJson } from '../../lib/canonical.js';
import { sha256 } from '../../lib/crypto.js';
import { signer } from '../../services/signing.js';
import { policyAppliesTo } from '../registry/service.js';
import { brand } from '../../brand.js';
import { effectiveDelegation } from '../registry/members.js';
import { enforcementMode } from '../mcp/lifecycle.js';

/**
 * Build the signed bundle gateways load (section 7.2, threat "policy tampering in transit"):
 * active policies, the agent directory (identity, tier, autonomy, bound policies, contract cap,
 * month-to-date cost, key hashes, sub-agent members and delegation limits), running experiments. Gateways verify the Ed25519 signature
 * with a public key configured on the gateway itself before loading.
 */
export async function buildBundle(db: Db, tenantId: string): Promise<{ revision: number; sha256: string; changed: boolean }> {
  // Serialize bundle builds per tenant so concurrent builds never collide on (tenant_id, revision).
  await db.query(`SELECT pg_advisory_xact_lock(727202, hashtext($1))`, [tenantId]);
  const policies = await many(db, `SELECT p.key, p.mode, p.fail_mode, p.phases, p.scope, pv.version, pv.rego
    FROM policy p JOIN policy_version pv ON pv.policy_id = p.policy_id AND pv.version = p.active_version
    WHERE p.status = 'active' AND p.mode <> 'off' ORDER BY p.key`);
  const agents = await many(db, `SELECT a.agent_id, a.slug, a.name, a.lifecycle_state, a.risk_tier, a.autonomy_level, a.category, a.bu_id, a.platform,
      a.tools, a.models, a.policy_keys, a.fallback_model, a.approval_channel, a.timezone, a.integration_depth, a.data_classes, a.sampling_rate,
      a.content_capture, a.current_version_id, a.delegation,
      coalesce((SELECT array_agg(m.member_agent_id::text ORDER BY m.member_agent_id) FROM agent_member m WHERE m.parent_agent_id = a.agent_id), '{}') AS members,
      coalesce((SELECT array_agg(m.parent_agent_id::text ORDER BY m.parent_agent_id) FROM agent_member m WHERE m.member_agent_id = a.agent_id), '{}') AS orchestrators,
      c.cost_cap_monthly, c.currency,
      coalesce((SELECT sum(coalesce((s.cost_by_component->>'model')::numeric, 0) + coalesce((s.cost_by_component->>'cloud')::numeric, 0))
                FROM value_snapshot s WHERE s.agent_id = a.agent_id AND s.period_date >= date_trunc('month', now() AT TIME ZONE 'UTC')::date), 0) AS cost_mtd
    FROM agent a LEFT JOIN intent_contract c ON c.agent_id = a.agent_id AND c.status = 'approved'
    WHERE a.lifecycle_state <> 'Retired' ORDER BY a.agent_id`);
  const keys = await many(db, `SELECT agent_id, prefix, key_hash, expires_at FROM agent_key WHERE revoked_at IS NULL AND expires_at > now() ORDER BY prefix`);
  // MCP registry: every server not retired, with its catalogue. Gateways let calls through only to
  // Approved and Restricted servers, and only to Approved tools (Restricted: read tools only).
  const mcpServers = await many(db, `SELECT server_id, slug, name, status, risk_tier, endpoint_url, auth_mode, unlisted_tools, price_per_call, currency, data_classes
    FROM mcp_server WHERE status <> 'Retired' ORDER BY slug`);
  const mcpTools = await many(db, `SELECT server_id, name, status, operation, risk, requires_approval, price_per_call, definition_sha256 FROM mcp_tool ORDER BY server_id, name`);
  const experiments = await many(db, `SELECT experiment_id, agent_id, variants, guard FROM experiment WHERE status = 'running' ORDER BY experiment_id`);
  const keysBy = new Map<string, any[]>();
  for (const k of keys) keysBy.set(k.agent_id, [...(keysBy.get(k.agent_id) ?? []), { prefix: k.prefix, sha256: k.key_hash, expires_at: k.expires_at }]);
  const tenant = await one(db, `SELECT slug, settings FROM tenant WHERE tenant_id = $1`, [tenantId]);
  if (!tenant) throw new Error(`Tenant ${tenantId} not found`);
  const manifest = {
    tenant_id: tenantId,
    tenant_slug: tenant.slug,
    outcome_ref_attribute: brand.outcomeRefAttribute,
    staleness_limit_seconds: Number(tenant.settings?.bundle_staleness_hours ?? 24) * 3600,
    hold_timeout_seconds: Number(tenant.settings?.gateway_hold_timeout_minutes ?? 15) * 60,
    provider_passthrough: tenant.settings?.gateway_provider_passthrough === true,
    policies: policies.map((p) => ({ key: p.key, version: p.version, mode: p.mode, fail_mode: p.fail_mode, phases: p.phases, scope: p.scope, rego: p.rego })),
    agents: agents.map((a) => ({
      agent_id: a.agent_id, slug: a.slug, name: a.name, state: a.lifecycle_state, risk_tier: a.risk_tier, autonomy_level: a.autonomy_level,
      category: a.category, bu_id: a.bu_id, platform: a.platform, tools: a.tools, models: a.models, version_id: a.current_version_id,
      policies: [...new Set([...(a.policy_keys ?? []), ...policies.filter((p) => policyAppliesTo(p.scope, a)).map((p) => p.key)])].sort(),
      fallback_model: a.fallback_model ?? '', approval_channel: a.approval_channel ?? '', timezone: a.timezone, depth: a.integration_depth,
      data_classes: a.data_classes, sampling_rate: Number(a.sampling_rate), content_capture: a.content_capture,
      contract: { cost_cap_monthly: a.cost_cap_monthly === null ? 0 : Number(a.cost_cap_monthly), currency: a.currency ?? 'USD' },
      cost_mtd: Number(a.cost_mtd), keys: keysBy.get(a.agent_id) ?? [],
      // Multi-agent systems: who this agent may delegate to, who delegates to it, and its limits.
      members: a.members, orchestrators: a.orchestrators, delegation: effectiveDelegation(a.delegation)
    })),
    mcp_enforcement: enforcementMode(tenant.settings?.mcp_enforcement),
    output_shield: outputShield(tenant.settings?.output_shield),
    mcp_servers: mcpServers.map((s) => ({
      server_id: s.server_id, slug: s.slug, name: s.name, status: s.status, risk_tier: s.risk_tier, endpoint: s.endpoint_url ?? '', auth_mode: s.auth_mode,
      unlisted_tools: s.unlisted_tools, price_per_call: Number(s.price_per_call), currency: s.currency, data_classes: s.data_classes,
      tools: mcpTools.filter((t) => t.server_id === s.server_id).map((t) => ({
        name: t.name, status: t.status, operation: t.operation, risk: t.risk, requires_approval: t.requires_approval,
        price_per_call: t.price_per_call === null ? Number(s.price_per_call) : Number(t.price_per_call), definition_sha256: t.definition_sha256 ?? ''
      }))
    })),
    experiments: experiments.map((e) => ({ experiment_id: e.experiment_id, agent_id: e.agent_id, variants: e.variants, guard: e.guard }))
  };
  const body = canonicalJson(manifest);
  const digest = sha256(body);
  const last = await one(db, `SELECT revision, sha256 FROM policy_bundle WHERE tenant_id = $1 ORDER BY revision DESC LIMIT 1`, [tenantId]);
  if (last && last.sha256 === digest) return { revision: Number(last.revision), sha256: digest, changed: false };
  const s = signer();
  const revision = Number(last?.revision ?? 0) + 1;
  await db.query(`INSERT INTO policy_bundle (tenant_id, revision, manifest, payload_text, sha256, signature, key_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [tenantId, revision, manifest, body, digest, s.sign(body), s.keyId]);
  // Keep the last 50 revisions for rollback and audit.
  await db.query(`DELETE FROM policy_bundle WHERE tenant_id = $1 AND revision < $2`, [tenantId, revision - 50]);
  return { revision, sha256: digest, changed: true };
}

const shieldMode = (v: unknown, d: 'enforce' | 'monitor' | 'off') => (v === 'enforce' || v === 'monitor' || v === 'off' ? v : d);

/**
 * Tenant setting output_shield, as gateways read it: harmful content and jailbreaks (hosted
 * moderation model) default to enforce; attack code (XSS, SQL injection) defaults to monitor
 * because agents that write queries or markup trip it legitimately until they are exempted.
 */
export function outputShield(v: any): { harmful: string; attack_code: string; fail_mode: string; exempt_agents: string[] } {
  return {
    harmful: shieldMode(v?.harmful, 'enforce'),
    attack_code: shieldMode(v?.attack_code, 'monitor'),
    fail_mode: v?.fail_mode === 'closed' ? 'closed' : 'open',
    exempt_agents: Array.isArray(v?.exempt_agents) ? [...new Set<string>(v.exempt_agents.filter((x: unknown) => typeof x === 'string'))].sort() : []
  };
}
