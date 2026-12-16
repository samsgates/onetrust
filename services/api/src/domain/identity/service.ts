import type { Db } from '../../db/pool.js';
import { one, many } from '../../db/pool.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { audit, type Actor } from '../../services/audit.js';
import { emit } from '../../services/outbox.js';
import { enqueue } from '../../services/jobs.js';
import { appliesTo, describeConditions } from './rules.js';

export const IDENTITY_STATUSES = ['active', 'disabled', 'revoked'] as const;
export type IdentityStatus = (typeof IDENTITY_STATUSES)[number];

const rebuild = (db: Db, tenantId: string) => enqueue(db, tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${tenantId}` });

/** The agent's identity row. Created by a trigger on agent insert; created here if missing. */
export async function identityOf(db: Db, agent: { agent_id: string; tenant_id: string }): Promise<any> {
  const row = await one(db, `SELECT * FROM agent_identity WHERE agent_id = $1`, [agent.agent_id]);
  if (row) return row;
  return one(db, `INSERT INTO agent_identity (tenant_id, agent_id, subject)
    SELECT $1, $2, 'spiffe://' || t.slug || '/agent/' || $2::text FROM tenant t WHERE t.tenant_id = $1
    ON CONFLICT (agent_id) DO UPDATE SET agent_id = EXCLUDED.agent_id RETURNING *`, [agent.tenant_id, agent.agent_id]);
}

/** Identity with its credentials, linked platform identities and the access rules that apply. */
export async function identityDetail(db: Db, agent: any): Promise<any> {
  const id = await identityOf(db, agent);
  const sponsor = await one(db, `SELECT person_id, display_name, email FROM person WHERE person_id = $1`, [id.sponsor_id ?? agent.owner_id ?? null]);
  const keys = await one(db, `SELECT count(*) FILTER (WHERE revoked_at IS NULL AND expires_at > now())::int AS active,
      min(created_at) FILTER (WHERE revoked_at IS NULL AND expires_at > now()) AS oldest_active_at,
      min(expires_at) FILTER (WHERE revoked_at IS NULL AND expires_at > now()) AS next_expiry_at,
      max(created_at) AS last_issued_at
    FROM agent_key WHERE agent_id = $1`, [agent.agent_id]);
  const linked = await many(db, `SELECT platform, platform_agent_id, identity_id FROM platform_link WHERE agent_id = $1 AND identity_id IS NOT NULL ORDER BY platform`, [agent.agent_id]);
  const rules = await many(db, `SELECT rule_id, name, state, priority, grant_control, assignments, conditions FROM access_rule WHERE state <> 'off' ORDER BY priority, name`);
  return {
    ...id,
    sponsor: sponsor ?? null,
    sponsor_is_owner: !id.sponsor_id,
    credentials: { active_keys: keys?.active ?? 0, oldest_active_at: keys?.oldest_active_at ?? null, next_expiry_at: keys?.next_expiry_at ?? null, last_issued_at: keys?.last_issued_at ?? null },
    linked_identities: linked,
    access_rules: rules.filter((r) => appliesTo(r.assignments, agent)).map((r) => ({
      rule_id: r.rule_id, name: r.name, state: r.state, priority: r.priority, grant_control: r.grant_control, conditions: describeConditions(r.conditions)
    }))
  };
}

/**
 * Change an identity's status. disable is reversible (enable). revoke is final: every key is
 * revoked and the identity can never be enabled again. Gateways deny calls from any identity
 * that is not active as soon as they load the rebuilt bundle.
 */
export async function setIdentityStatus(db: Db, tenantId: string, agent: any, to: IdentityStatus, reason: string | null, actor: Actor, ip?: string): Promise<any> {
  const id = await identityOf(db, agent);
  if (id.status === to) return id;
  if (id.status === 'revoked') throw conflict('This identity was revoked and cannot be changed. Register a new agent for a new identity.');
  if (to !== 'active' && !reason?.trim()) throw badRequest('A reason is required');
  const row = await one(db, `UPDATE agent_identity SET status = $2, status_reason = $3, status_changed_at = now(), status_changed_by = $4 WHERE identity_id = $1 RETURNING *`,
    [id.identity_id, to, reason?.trim() || null, actor.id]);
  let revokedKeys = 0;
  if (to === 'revoked') {
    revokedKeys = (await many(db, `UPDATE agent_key SET revoked_at = now() WHERE agent_id = $1 AND revoked_at IS NULL RETURNING key_id`, [agent.agent_id])).length;
  }
  const action = to === 'active' ? 'enabled' : to;
  await audit(db, tenantId, actor, { action: `agent.identity_${action}`, subjectType: 'agent', subjectId: agent.agent_id, ip,
    before: { status: id.status }, after: { status: to }, payload: { subject: id.subject, reason, revoked_keys: revokedKeys } });
  await emit(db, tenantId, 'agent.identity_changed', `agents/${agent.agent_id}`, { agent_id: agent.agent_id, subject: id.subject, from: id.status, to, reason });
  await rebuild(db, tenantId);
  return row;
}

export async function setSponsor(db: Db, tenantId: string, agent: any, sponsorId: string | null, actor: Actor, ip?: string): Promise<any> {
  const id = await identityOf(db, agent);
  if (sponsorId && !(await one(db, `SELECT 1 FROM person WHERE person_id = $1`, [sponsorId]))) throw notFound('Person');
  const row = await one(db, `UPDATE agent_identity SET sponsor_id = $2 WHERE identity_id = $1 RETURNING *`, [id.identity_id, sponsorId]);
  await audit(db, tenantId, actor, { action: 'agent.identity_sponsor_changed', subjectType: 'agent', subjectId: agent.agent_id, ip, before: { sponsor_id: id.sponsor_id }, after: { sponsor_id: sponsorId } });
  return row;
}

/** Refuse to issue credentials to an identity that is not active. */
export async function assertCanIssueKey(db: Db, agent: any): Promise<void> {
  const id = await identityOf(db, agent);
  if (id.status !== 'active') throw conflict(`The agent's identity is ${id.status}. Enable it before issuing a key.`);
}
