import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { one, many } from '../../db/pool.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { isUuid } from '../../lib/uuid.js';
import { assertBuAccess, buScope } from '../../auth/rbac.js';
import { enqueue } from '../../services/jobs.js';
import { getAgent } from '../registry/service.js';
import { scopeClause } from '../registry/routes.js';
import { IDENTITY_STATUSES, identityDetail, setIdentityStatus, setSponsor } from './service.js';
import { appliesTo, describeConditions, ruleInput, rulePatch } from './rules.js';

/**
 * Agent identity (one per agent, with its keys as credentials) and context-based access rules
 * that every gateway enforces on every call.
 */
export function identityRoutes(r: Router) {
  // ---- Identities ----
  r.route('GET', '/v1/agent-identities', 'agents:read', async (ctx) => {
    const q = ctx.query(z.object({ status: z.enum(IDENTITY_STATUSES).optional(), q: z.string().max(200).optional() }));
    const params: unknown[] = [];
    const where = [scopeClause(buScope(ctx.p, 'agents:read'), params)];
    if (q.status) { params.push(q.status); where.push(`i.status = $${params.length}`); }
    if (q.q) { params.push(`%${q.q.toLowerCase()}%`); where.push(`(lower(a.name) LIKE $${params.length} OR lower(a.slug) LIKE $${params.length} OR lower(i.subject) LIKE $${params.length})`); }
    return ctx.tx(async (db) => ({
      items: await many(db, `SELECT i.identity_id, i.agent_id, i.subject, i.status, i.status_reason, i.status_changed_at, i.created_at,
          a.name AS agent_name, a.slug AS agent_slug, a.platform, a.risk_tier, a.lifecycle_state,
          coalesce(sp.display_name, ow.display_name) AS sponsor_name,
          (SELECT count(*)::int FROM agent_key k WHERE k.agent_id = a.agent_id AND k.revoked_at IS NULL AND k.expires_at > now()) AS active_keys,
          (SELECT min(k.created_at) FROM agent_key k WHERE k.agent_id = a.agent_id AND k.revoked_at IS NULL AND k.expires_at > now()) AS oldest_key_at,
          (SELECT count(*)::int FROM platform_link pl WHERE pl.agent_id = a.agent_id AND pl.identity_id IS NOT NULL) AS linked_identities
        FROM agent_identity i JOIN agent a ON a.agent_id = i.agent_id
        LEFT JOIN person sp ON sp.person_id = i.sponsor_id LEFT JOIN person ow ON ow.person_id = a.owner_id
        WHERE ${where.join(' AND ')} ORDER BY a.name LIMIT 2000`, params)
    }));
  });

  r.route('GET', '/v1/agents/:id/identity', 'agents:read', async (ctx) => ctx.tx(async (db) => {
    const a = await getAgent(db, ctx.params.id);
    assertBuAccess(ctx.p, 'agents:read', a.bu_id);
    return identityDetail(db, a);
  }));

  r.route('PATCH', '/v1/agents/:id/identity', 'agents:write', async (ctx) => {
    const b = ctx.body(z.object({ sponsor_id: z.string().uuid().nullable() }).strict());
    return ctx.tx(async (db) => {
      const a = await getAgent(db, ctx.params.id);
      assertBuAccess(ctx.p, 'agents:write', a.bu_id);
      await setSponsor(db, ctx.tenantId, a, b.sponsor_id, ctx.actor, ctx.req.ip);
      return identityDetail(db, a);
    });
  });

  const statusRoute = (verb: 'disable' | 'enable' | 'revoke', to: 'disabled' | 'active' | 'revoked') =>
    r.route('POST', `/v1/agents/:id/identity/${verb}`, 'agents:keys', async (ctx) => {
      const b = ctx.body(z.object({ reason: z.string().trim().max(2000).optional() }));
      return ctx.tx(async (db) => {
        const a = await getAgent(db, ctx.params.id);
        assertBuAccess(ctx.p, 'agents:keys', a.bu_id);
        await setIdentityStatus(db, ctx.tenantId, a, to, b.reason ?? null, ctx.actor, ctx.req.ip);
        return identityDetail(db, a);
      });
    });
  statusRoute('disable', 'disabled');
  statusRoute('enable', 'active');
  statusRoute('revoke', 'revoked');

  // ---- Access rules ----
  const rebuild = (db: any, tenantId: string) => enqueue(db, tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${tenantId}` });
  const getRule = async (db: any, id: string) => {
    if (!isUuid(id)) throw notFound('Access rule');
    const row = await one(db, `SELECT * FROM access_rule WHERE rule_id = $1`, [id]);
    if (!row) throw notFound('Access rule');
    return row;
  };
  const shape = (row: any) => ({ ...row, summary: describeConditions(row.conditions) });

  r.route('GET', '/v1/access-rules', 'access:read', async (ctx) => ctx.tx(async (db) => {
    const rules = await many(db, `SELECT * FROM access_rule ORDER BY priority, name`);
    const agents = await many(db, `SELECT agent_id, risk_tier, platform, bu_id, category FROM agent WHERE lifecycle_state <> 'Retired'`);
    return { items: rules.map((x) => ({ ...shape(x), agents_in_scope: agents.filter((a) => appliesTo(x.assignments, a)).length })) };
  }));

  r.route('GET', '/v1/access-rules/:id', 'access:read', async (ctx) => ctx.tx(async (db) => shape(await getRule(db, ctx.params.id))));

  r.route('POST', '/v1/access-rules', 'access:write', async (ctx) => {
    const b = ctx.body(ruleInput);
    return ctx.tx(async (db) => {
      if (await one(db, `SELECT 1 FROM access_rule WHERE name = $1`, [b.name])) throw conflict(`An access rule named "${b.name}" already exists`);
      const row = await one(db, `INSERT INTO access_rule (tenant_id, name, description, state, priority, assignments, conditions, grant_control, created_by, updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9) RETURNING *`,
        [ctx.tenantId, b.name, b.description, b.state, b.priority, b.assignments, b.conditions, b.grant_control, ctx.actor.id]);
      await ctx.audit(db, { action: 'access_rule.created', subjectType: 'access_rule', subjectId: row.rule_id, after: row });
      await rebuild(db, ctx.tenantId);
      return shape(row);
    });
  }, { status: 201 });

  r.route('PATCH', '/v1/access-rules/:id', 'access:write', async (ctx) => {
    const b = ctx.body(rulePatch);
    if (Object.keys(b).length === 0) throw badRequest('Nothing to change');
    return ctx.tx(async (db) => {
      const before = await getRule(db, ctx.params.id);
      if (b.name && b.name !== before.name && await one(db, `SELECT 1 FROM access_rule WHERE name = $1`, [b.name])) throw conflict(`An access rule named "${b.name}" already exists`);
      const next = { ...before, ...b };
      const row = await one(db, `UPDATE access_rule SET name = $2, description = $3, state = $4, priority = $5, assignments = $6, conditions = $7, grant_control = $8, updated_by = $9
        WHERE rule_id = $1 RETURNING *`,
        [before.rule_id, next.name, next.description, next.state, next.priority, next.assignments, next.conditions, next.grant_control, ctx.actor.id]);
      await ctx.audit(db, { action: 'access_rule.updated', subjectType: 'access_rule', subjectId: row.rule_id, before, after: row });
      await rebuild(db, ctx.tenantId);
      return shape(row);
    });
  });

  r.route('DELETE', '/v1/access-rules/:id', 'access:write', async (ctx) => ctx.tx(async (db) => {
    const before = await getRule(db, ctx.params.id);
    await db.query(`DELETE FROM access_rule WHERE rule_id = $1`, [before.rule_id]);
    await ctx.audit(db, { action: 'access_rule.deleted', subjectType: 'access_rule', subjectId: before.rule_id, before });
    await rebuild(db, ctx.tenantId);
    return undefined;
  }));
}
