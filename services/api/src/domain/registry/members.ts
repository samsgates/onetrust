import { z } from 'zod';
import type { Db } from '../../db/pool.js';
import { one, many } from '../../db/pool.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { audit, type Actor } from '../../services/audit.js';
import { emit } from '../../services/outbox.js';
import { fgaClient } from '../../services/fga.js';

/**
 * Multi-agent systems: an orchestrator (harness) and the sub-agents it may delegate to.
 *
 * Links are stored in agent_member and mirrored as `delegates_to` edges in the dependency
 * graph, as `delegated_by` tuples in OpenFGA when it is configured, and in the signed gateway
 * bundle (members, orchestrators, delegation limits) so the gateway can enforce them.
 */

export const delegationSchema = z.object({
  max_depth: z.number().int().min(1).max(10).optional(),
  max_fan_out: z.number().int().min(1).max(200).optional(),
  allow_unlisted: z.boolean().optional()
}).strict();
export type Delegation = z.infer<typeof delegationSchema>;

/** Platform defaults when an orchestrator sets no limits of its own. */
export const DEFAULT_DELEGATION: Required<Delegation> = { max_depth: 3, max_fan_out: 10, allow_unlisted: false };

export const memberRef = z.object({
  agent_id: z.string().min(1).max(120),
  role: z.string().regex(/^[a-z0-9][a-z0-9_ -]{0,59}$/).default('member'),
  note: z.string().max(500).optional()
});
export type MemberRef = z.input<typeof memberRef>;

export function effectiveDelegation(d: Delegation | null | undefined): Required<Delegation> {
  return { ...DEFAULT_DELEGATION, ...Object.fromEntries(Object.entries(d ?? {}).filter(([, v]) => v !== undefined && v !== null)) } as Required<Delegation>;
}

async function resolveAgent(db: Db, ref: string): Promise<any> {
  const a = await one(db, `SELECT agent_id, slug, name, bu_id, lifecycle_state FROM agent WHERE agent_id::text = $1 OR slug = $1`, [ref]);
  if (!a) throw notFound(`Agent ${ref}`);
  return a;
}

/** True when `from` reaches `to` through member links (so linking to → from would close a cycle). */
export async function reaches(db: Db, from: string, to: string): Promise<boolean> {
  // UNION without depth deduplicates visited vertices so cycles/diamonds terminate in O(V+E).
  const r = await one(db, `WITH RECURSIVE down(id) AS (
      SELECT member_agent_id FROM agent_member WHERE parent_agent_id = $1
      UNION
      SELECT m.member_agent_id FROM agent_member m JOIN down d ON m.parent_agent_id = d.id
    ) SELECT 1 AS hit FROM down WHERE id = $2 LIMIT 1`, [from, to]);
  return !!r;
}

async function syncEdges(db: Db, tenantId: string, parentId: string): Promise<{ added: string[]; removed: string[] }> {
  const want = (await many(db, `SELECT member_agent_id FROM agent_member WHERE parent_agent_id = $1`, [parentId])).map((r) => r.member_agent_id as string);
  const have = (await many(db, `SELECT to_id FROM dependency WHERE from_type = 'agent' AND from_id = $1 AND to_type = 'agent' AND relation = 'delegates_to'`, [parentId])).map((r) => r.to_id as string);
  const added = want.filter((w) => !have.includes(w));
  const removed = have.filter((h) => !want.includes(h));
  for (const m of added) {
    await db.query(`INSERT INTO dependency (tenant_id, from_type, from_id, to_type, to_id, relation) VALUES ($1,'agent',$2,'agent',$3,'delegates_to') ON CONFLICT DO NOTHING`, [tenantId, parentId, m]);
  }
  if (removed.length) {
    await db.query(`DELETE FROM dependency WHERE from_type = 'agent' AND from_id = $1 AND to_type = 'agent' AND to_id = ANY($2::text[]) AND relation = 'delegates_to'`, [parentId, removed]);
  }
  return { added, removed };
}

/** Mirror links into OpenFGA (agent:<member>#delegated_by@agent:<parent>) when it is configured. */
async function syncFga(db: Db, tenantId: string, parentId: string, added: string[], removed: string[]): Promise<void> {
  const fga = fgaClient();
  if (!fga.configured() || (!added.length && !removed.length)) return;
  const t = (m: string) => ({ user: `agent:${parentId}`, relation: 'delegated_by', object: `agent:${m}` });
  await fga.write(added.map(t), removed.map(t));
  for (const m of added) {
    await db.query(`INSERT INTO access_tuple (tenant_id, subject, relation, object, created_by) VALUES ($1,$2,'delegated_by',$3,'registry') ON CONFLICT DO NOTHING`,
      [tenantId, `agent:${parentId}`, `agent:${m}`]);
  }
  if (removed.length) {
    await db.query(`DELETE FROM access_tuple WHERE subject = $1 AND relation = 'delegated_by' AND object = ANY($2::text[])`, [`agent:${parentId}`, removed.map((m) => `agent:${m}`)]);
  }
}

async function afterChange(db: Db, tenantId: string, parent: any, actor: Actor, before: string[]): Promise<any[]> {
  const { added, removed } = await syncEdges(db, tenantId, parent.agent_id);
  await syncFga(db, tenantId, parent.agent_id, added, removed);
  const members = await listMembers(db, parent.agent_id);
  const after = members.map((m) => m.agent_id);
  if (added.length || removed.length) {
    // Membership is part of the agent's permissions: a change creates a new version.
    const { createVersion } = await import('./service.js');
    const last = await one(db, `SELECT permissions FROM agent_version WHERE agent_version_id = $1`, [parent.current_version_id]);
    const full = await one(db, `SELECT * FROM agent WHERE agent_id = $1`, [parent.agent_id]);
    await createVersion(db, tenantId, full, { permissions: { ...(last?.permissions ?? {}), members: [...after].sort() } }, 'sub-agent membership changed', actor.id);
    await audit(db, tenantId, actor, { action: 'agent.members_changed', subjectType: 'agent', subjectId: parent.agent_id, before: { members: before }, after: { members: after }, payload: { added, removed } });
    await emit(db, tenantId, 'agent.members_changed', `agents/${parent.agent_id}`, { agent_id: parent.agent_id, added, removed });
    const { enqueue } = await import('../../services/jobs.js');
    await enqueue(db, tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${tenantId}` });
  }
  return members;
}

export async function listMembers(db: Db, parentId: string): Promise<any[]> {
  return many(db, `SELECT m.member_agent_id AS agent_id, m.role, m.note, m.created_at, a.slug, a.name, a.category, a.platform, a.lifecycle_state, a.risk_tier, a.autonomy_level,
      (SELECT count(*)::int FROM agent_member x WHERE x.parent_agent_id = a.agent_id) AS member_count
    FROM agent_member m JOIN agent a ON a.agent_id = m.member_agent_id WHERE m.parent_agent_id = $1 ORDER BY m.role, a.name`, [parentId]);
}

export async function listOrchestrators(db: Db, memberId: string): Promise<any[]> {
  return many(db, `SELECT m.parent_agent_id AS agent_id, m.role, a.slug, a.name, a.category, a.platform, a.lifecycle_state, a.risk_tier
    FROM agent_member m JOIN agent a ON a.agent_id = m.parent_agent_id WHERE m.member_agent_id = $1 ORDER BY a.name`, [memberId]);
}

async function insertMember(db: Db, tenantId: string, parent: any, ref: MemberRef, actor: Actor): Promise<void> {
  const m = await resolveAgent(db, ref.agent_id);
  if (m.agent_id === parent.agent_id) throw badRequest('An agent cannot be a member of itself');
  if (m.lifecycle_state === 'Retired') throw badRequest(`${m.name} is retired and cannot be added as a member`);
  if (await reaches(db, m.agent_id, parent.agent_id)) throw conflict(`Adding ${m.name} would create a delegation cycle (${m.name} already delegates to ${parent.name})`);
  await db.query(`INSERT INTO agent_member (tenant_id, parent_agent_id, member_agent_id, role, note, created_by) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (parent_agent_id, member_agent_id) DO UPDATE SET role = EXCLUDED.role, note = EXCLUDED.note`,
    [tenantId, parent.agent_id, m.agent_id, ref.role ?? 'member', ref.note ?? '', actor.id]);
}

/** Replace the member list of an orchestrator. */
export async function setMembers(db: Db, tenantId: string, parentRef: string, refs: MemberRef[], actor: Actor): Promise<any[]> {
  await db.query(`SELECT pg_advisory_xact_lock(727203, hashtext($1))`, [tenantId]);
  const parent = await one(db, `SELECT * FROM agent WHERE agent_id::text = $1 OR slug = $1`, [parentRef]);
  if (!parent) throw notFound('Agent');
  if (parent.lifecycle_state === 'Retired') throw badRequest('Retired agents cannot be changed');
  const before = (await listMembers(db, parent.agent_id)).map((m) => m.agent_id);
  await db.query(`DELETE FROM agent_member WHERE parent_agent_id = $1`, [parent.agent_id]);
  const seen = new Set<string>();
  for (const r of refs) {
    const parsed = memberRef.parse(r);
    if (seen.has(parsed.agent_id)) continue;
    seen.add(parsed.agent_id);
    await insertMember(db, tenantId, parent, parsed, actor);
  }
  return afterChange(db, tenantId, parent, actor, before);
}

export async function addMember(db: Db, tenantId: string, parentRef: string, ref: MemberRef, actor: Actor): Promise<any[]> {
  await db.query(`SELECT pg_advisory_xact_lock(727203, hashtext($1))`, [tenantId]);
  const parent = await one(db, `SELECT * FROM agent WHERE agent_id::text = $1 OR slug = $1`, [parentRef]);
  if (!parent) throw notFound('Agent');
  if (parent.lifecycle_state === 'Retired') throw badRequest('Retired agents cannot be changed');
  const before = (await listMembers(db, parent.agent_id)).map((m) => m.agent_id);
  await insertMember(db, tenantId, parent, memberRef.parse(ref), actor);
  return afterChange(db, tenantId, parent, actor, before);
}

export async function removeMember(db: Db, tenantId: string, parentRef: string, memberRefId: string, actor: Actor): Promise<any[]> {
  const parent = await one(db, `SELECT * FROM agent WHERE agent_id::text = $1 OR slug = $1`, [parentRef]);
  if (!parent) throw notFound('Agent');
  const m = await resolveAgent(db, memberRefId);
  const before = (await listMembers(db, parent.agent_id)).map((x) => x.agent_id);
  const r = await db.query(`DELETE FROM agent_member WHERE parent_agent_id = $1 AND member_agent_id = $2`, [parent.agent_id, m.agent_id]);
  if (!r.rowCount) throw notFound('Member');
  return afterChange(db, tenantId, parent, actor, before);
}

/**
 * The declared delegation tree below an agent (members, their members, ...), as nodes and
 * edges, with the depth of each node from the root. Depth is capped to stop runaway graphs.
 */
export async function declaredTree(db: Db, rootId: string, maxDepth = 10): Promise<{ nodes: any[]; edges: any[] }> {
  const edges = await many(db, `WITH RECURSIVE t(parent, member, role, depth) AS (
      SELECT parent_agent_id, member_agent_id, role, 1 FROM agent_member WHERE parent_agent_id = $1
      UNION
      SELECT m.parent_agent_id, m.member_agent_id, m.role, t.depth + 1 FROM agent_member m JOIN t ON m.parent_agent_id = t.member WHERE t.depth < $2
    ) SELECT DISTINCT parent::text AS parent, member::text AS member, role, min(depth) OVER (PARTITION BY member) AS depth FROM t`, [rootId, maxDepth]);
  const ids = [...new Set([rootId, ...edges.flatMap((e) => [e.parent, e.member])])];
  const nodes = await many(db, `SELECT agent_id, slug, name, category, platform, lifecycle_state, risk_tier, autonomy_level, delegation FROM agent WHERE agent_id = ANY($1::uuid[])`, [ids]);
  const depth = new Map<string, number>([[rootId, 0]]);
  for (const e of edges) depth.set(e.member, Math.min(depth.get(e.member) ?? 99, Number(e.depth)));
  return {
    nodes: nodes.map((n) => ({ ...n, depth: depth.get(n.agent_id) ?? 0 })),
    edges: edges.map((e) => ({ from: e.parent, to: e.member, role: e.role }))
  };
}
