import { z } from 'zod';
import { parse as parseCsv } from 'csv-parse/sync';
import type { Router } from '../../http/app.js';
import { one, many } from '../../db/pool.js';
import { compileFilter, type FieldSpec } from '../../lib/filter.js';
import { decodeCursor, pageOf, parseLimit } from '../../lib/pagination.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { assertBuAccess, buScope, requirePerm, hasRole } from '../../auth/rbac.js';
import { randomToken, sha256 } from '../../lib/crypto.js';
import { enqueue } from '../../services/jobs.js';
import { agentInput, createAgent, getAgent, transitionAgent, updateAgent, effectivePolicyKeys } from './service.js';
import { STATES } from './lifecycle.js';
import { importAgents } from './import.js';

export const AGENT_FIELDS: Record<string, FieldSpec> = {
  name: { column: 'a.name', type: 'text' }, platform: { column: 'a.platform', type: 'text' },
  category: { column: 'a.category', type: 'text' }, risk_tier: { column: 'a.risk_tier', type: 'number' },
  autonomy_level: { column: 'a.autonomy_level', type: 'number' }, state: { column: 'a.lifecycle_state', type: 'text' },
  lifecycle_state: { column: 'a.lifecycle_state', type: 'text' }, integration_depth: { column: 'a.integration_depth', type: 'text' },
  bu_id: { column: 'a.bu_id', type: 'uuid' }, owner_id: { column: 'a.owner_id', type: 'uuid' },
  has_contract: { column: "EXISTS (SELECT 1 FROM intent_contract c WHERE c.agent_id = a.agent_id AND c.status = 'approved')", type: 'bool' },
  data_classes: { column: 'a.data_classes', type: 'text[]' }, tools: { column: 'a.tools', type: 'text[]' },
  models: { column: 'a.models', type: 'text[]' }, created_at: { column: 'a.created_at', type: 'date' },
  recertify_due: { column: 'a.recertify_due', type: 'date' }, cost_centre: { column: 'a.cost_centre', type: 'text' }
};

const SORTS: Record<string, string> = { name: 'a.name', created_at: 'a.created_at', risk_tier: 'a.risk_tier', net_value: 'coalesce(v.net_value, -1e15)' };

/** SQL for the business-unit scope of the caller. */
export function scopeClause(scope: string[] | null, params: unknown[], col = 'a.bu_id'): string {
  if (scope === null) return 'TRUE';
  params.push(scope);
  return `${col} = ANY($${params.length}::uuid[])`;
}

export function registryRoutes(r: Router) {
  r.route('GET', '/v1/agents', 'agents:read', async (ctx) => {
    const q = ctx.query(z.object({
      filter: z.string().optional(), q: z.string().max(200).optional(), limit: z.string().optional(), cursor: z.string().optional(),
      sort: z.enum(['name', 'created_at', 'risk_tier', 'net_value']).default('name'), order: z.enum(['asc', 'desc']).default('asc')
    }));
    const limit = parseLimit(q.limit);
    const params: unknown[] = [];
    const where: string[] = [scopeClause(buScope(ctx.p, 'agents:read'), params)];
    const f = compileFilter(q.filter, AGENT_FIELDS, params);
    if (f) where.push(`(${f})`);
    if (q.q) {
      params.push(q.q);
      where.push(`(a.search @@ websearch_to_tsquery('english', $${params.length}) OR a.name ILIKE '%' || $${params.length} || '%' OR a.slug = $${params.length})`);
    }
    const sortCol = SORTS[q.sort];
    const cur = decodeCursor(q.cursor);
    const dir = q.order === 'desc' ? '<' : '>';
    if (cur) {
      params.push(cur[0], cur[1]);
      where.push(`(${sortCol}, a.agent_id) ${dir} ($${params.length - 1}, $${params.length}::uuid)`);
    }
    params.push(limit + 1);
    return ctx.tx(async (db) => {
      const rows = await many(db, `
        SELECT a.agent_id, a.slug, a.name, a.platform, a.category, a.risk_tier, a.autonomy_level, a.lifecycle_state, a.integration_depth,
               a.bu_id, bu.name AS bu_name, a.owner_id, o.display_name AS owner_name, o.status AS owner_status, a.recertify_due,
               v.net_value, v.pct_target, v.confidence, v.estimated,
               (SELECT count(*) FROM finding fi WHERE fi.agent_id = a.agent_id AND fi.status = 'open')::int AS open_findings,
               EXISTS (SELECT 1 FROM intent_contract c WHERE c.agent_id = a.agent_id AND c.status = 'approved') AS has_contract
        FROM agent a
        LEFT JOIN business_unit bu ON bu.bu_id = a.bu_id
        LEFT JOIN person o ON o.person_id = a.owner_id
        LEFT JOIN LATERAL (
          SELECT sum(net_value) AS net_value, CASE WHEN sum(target_daily) > 0 THEN sum(net_value) / sum(target_daily) END AS pct_target,
                 avg(confidence) AS confidence, bool_or(estimated) AS estimated
          FROM value_snapshot s WHERE s.agent_id = a.agent_id AND s.period_date >= date_trunc('month', now() - interval '1 day')::date
        ) v ON TRUE
        WHERE ${where.join(' AND ')}
        ORDER BY ${sortCol} ${q.order}, a.agent_id ${q.order}
        LIMIT $${params.length}`, params);
      const page = pageOf(rows, limit, (row: any) => [q.sort === 'net_value' ? (row.net_value ?? -1e15) : row[q.sort === 'name' ? 'name' : q.sort], row.agent_id]);
      return { ...page, items: page.items.map((a: any) => ({ ...a, status: valueStatus(a) })) };
    });
  });

  r.route('GET', '/v1/agents/summary', 'agents:read', async (ctx) => ctx.tx(async (db) => {
    const params: unknown[] = [];
    const scope = scopeClause(buScope(ctx.p, 'agents:read'), params);
    const states = await many(db, `SELECT lifecycle_state AS state, count(*)::int AS n FROM agent a WHERE ${scope} GROUP BY 1`, params);
    const retiredQ = await one(db, `SELECT count(*)::int AS n FROM agent a WHERE ${scope} AND retired_at >= date_trunc('quarter', now())`, params);
    const unowned = await one(db, `SELECT count(*)::int AS n FROM agent a LEFT JOIN person p ON p.person_id = a.owner_id
      WHERE ${scope} AND a.lifecycle_state <> 'Retired' AND (a.owner_id IS NULL OR p.status <> 'active')`, params);
    const total = await one(db, `SELECT count(*)::int AS n FROM agent a WHERE ${scope} AND lifecycle_state <> 'Retired'`, params);
    const discoveryQueue = await one(db, `SELECT count(*)::int AS n FROM discovery_match WHERE status = 'review'`);
    return {
      by_state: Object.fromEntries(STATES.map((s) => [s, states.find((x) => x.state === s)?.n ?? 0])),
      retired_this_quarter: retiredQ?.n ?? 0, unowned: unowned?.n ?? 0, total: total?.n ?? 0,
      unowned_share: total?.n ? (unowned?.n ?? 0) / total.n : 0, discovery_review_queue: discoveryQueue?.n ?? 0
    };
  }));

  r.route('POST', '/v1/agents', 'agents:write', async (ctx) => {
    const b = ctx.body(agentInput.extend({ intake_channel: z.enum(['developer_registration', 'use_case_request', 'vendor', 'bulk_import']).optional() }));
    assertBuAccess(ctx.p, 'agents:write', b.bu_id ?? null);
    return ctx.tx(async (db) => {
      const a = await createAgent(db, ctx.tenantId, b, ctx.actor, b.owner_id ? 'Intake' : 'Discovered');
      const { openIntakeForAgent } = await import('../intake/service.js');
      await openIntakeForAgent(db, ctx.tenantId, a, b.intake_channel ?? 'developer_registration', ctx.p.kind === 'user' ? ctx.p.id : null);
      return a;
    });
  }, { status: 201 });

  r.route('GET', '/v1/agents/:id', 'agents:read', async (ctx) => ctx.tx(async (db) => {
    const a = await getAgent(db, ctx.params.id);
    assertBuAccess(ctx.p, 'agents:read', a.bu_id);
    const [version, links, owner, techOwner, bu, contract, findings, value, assessment] = await Promise.all([
      one(db, `SELECT * FROM agent_version WHERE agent_version_id = $1`, [a.current_version_id]),
      many(db, `SELECT * FROM platform_link WHERE agent_id = $1`, [a.agent_id]),
      one(db, `SELECT person_id, display_name, email, status FROM person WHERE person_id = $1`, [a.owner_id]),
      one(db, `SELECT person_id, display_name, email, status FROM person WHERE person_id = $1`, [a.tech_owner_id]),
      one(db, `SELECT bu_id, name, cost_centre FROM business_unit WHERE bu_id = $1`, [a.bu_id]),
      one(db, `SELECT contract_id, version, status, outcome_statement, target_net_value_monthly, cost_cap_monthly, currency, attribution_method
               FROM intent_contract WHERE agent_id = $1 ORDER BY (status = 'approved') DESC, version DESC LIMIT 1`, [a.agent_id]),
      many(db, `SELECT finding_id, type, severity, title, detected_at FROM finding WHERE agent_id = $1 AND status = 'open' ORDER BY detected_at DESC LIMIT 20`, [a.agent_id]),
      one(db, `SELECT sum(benefit) AS benefit, sum(cost_total) AS cost, sum(net_value) AS net_value,
                 CASE WHEN sum(target_daily) > 0 THEN sum(net_value)/sum(target_daily) END AS pct_target,
                 CASE WHEN sum(abs(net_value)) > 0 THEN sum(confidence * abs(net_value)) / sum(abs(net_value)) ELSE avg(confidence) END AS confidence,
                 bool_or(estimated) AS estimated, sum(volume) AS volume
               FROM value_snapshot WHERE agent_id = $1 AND period_date >= date_trunc('month', now() - interval '1 day')::date`, [a.agent_id]),
      one(db, `SELECT * FROM risk_assessment WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 1`, [a.agent_id])
    ]);
    const policies = await effectivePolicyKeys(db, a);
    return {
      ...a, current_version: version, platform_links: links, owner, tech_owner: techOwner, business_unit: bu, contract, open_findings: findings,
      value_mtd: value?.net_value === null ? null : value, effective_policies: policies, latest_assessment: assessment,
      status: valueStatus({ ...value, has_contract: !!contract, lifecycle_state: a.lifecycle_state }),
      status_sentence: statusSentence(a, value, contract)
    };
  }));

  r.route('PATCH', '/v1/agents/:id', 'agents:write', async (ctx) => {
    const patch = ctx.body(agentInput.partial());
    return ctx.tx(async (db) => {
      const a = await getAgent(db, ctx.params.id);
      assertBuAccess(ctx.p, 'agents:write', a.bu_id);
      if (patch.bu_id !== undefined) assertBuAccess(ctx.p, 'agents:write', patch.bu_id);
      return updateAgent(db, ctx.tenantId, a.agent_id, patch, ctx.actor);
    });
  });

  r.route('POST', '/v1/agents/:id/transitions', 'agents:transition', async (ctx) => {
    const b = ctx.body(z.object({ to: z.enum(STATES), reason: z.string().max(2000).optional() }));
    return ctx.tx(async (db) => {
      const a = await getAgent(db, ctx.params.id);
      assertBuAccess(ctx.p, 'agents:transition', a.bu_id);
      return transitionAgent(db, ctx.tenantId, a.agent_id, { to: b.to, reason: b.reason, actor: ctx.actor, actorRoles: ctx.p.roles.map((g) => g.role) });
    });
  });

  r.route('GET', '/v1/agents/:id/transitions', 'agents:read', async (ctx) => ctx.tx(async (db) => {
    const a = await getAgent(db, ctx.params.id);
    return { items: await many(db, `SELECT * FROM agent_state_transition WHERE agent_id = $1 ORDER BY at DESC`, [a.agent_id]) };
  }));

  r.route('GET', '/v1/agents/:id/versions', 'agents:read', async (ctx) => ctx.tx(async (db) => {
    const a = await getAgent(db, ctx.params.id);
    return { items: await many(db, `SELECT * FROM agent_version WHERE agent_id = $1 ORDER BY version_no DESC`, [a.agent_id]) };
  }));

  // Dependency graph and blast radius (FR-REG-06, UC-G10).
  r.route('GET', '/v1/agents/:id/graph', 'agents:read', async (ctx) => ctx.tx(async (db) => {
    const a = await getAgent(db, ctx.params.id);
    const out = await many(db, `SELECT * FROM dependency WHERE from_type = 'agent' AND from_id = $1`, [a.agent_id]);
    const inbound = await many(db, `SELECT * FROM dependency WHERE to_type = 'agent' AND to_id = $1`, [a.agent_id]);
    const nodes = new Map<string, any>([[`agent:${a.agent_id}`, { id: `agent:${a.agent_id}`, type: 'agent', label: a.name }]]);
    for (const d of [...out, ...inbound]) {
      for (const [t, id] of [[d.from_type, d.from_id], [d.to_type, d.to_id]]) if (!nodes.has(`${t}:${id}`)) nodes.set(`${t}:${id}`, { id: `${t}:${id}`, type: t, label: id });
    }
    return { nodes: [...nodes.values()], edges: [...out, ...inbound].map((d) => ({ from: `${d.from_type}:${d.from_id}`, to: `${d.to_type}:${d.to_id}`, relation: d.relation })) };
  }));

  r.route('GET', '/v1/impact', 'agents:read', async (ctx) => {
    const q = ctx.query(z.object({ type: z.enum(['model', 'tool', 'data_source', 'agent']), id: z.string().min(1) }));
    return ctx.tx(async (db) => ({
      items: await many(db, `SELECT a.agent_id, a.name, a.platform, a.risk_tier, a.lifecycle_state, d.relation
        FROM dependency d JOIN agent a ON a.agent_id::text = d.from_id AND d.from_type = 'agent'
        WHERE d.to_type = $1 AND d.to_id = $2 AND a.lifecycle_state <> 'Retired' ORDER BY a.risk_tier, a.name`, [q.type, q.id])
    }));
  });

  r.route('POST', '/v1/agents/:id/links', 'agents:write', async (ctx) => {
    const b = ctx.body(z.object({ platform: z.string(), platform_agent_id: z.string(), identity_id: z.string().optional(), endpoint_fingerprint: z.string().optional() }));
    return ctx.tx(async (db) => {
      const a = await getAgent(db, ctx.params.id);
      const l = await one(db, `INSERT INTO platform_link (tenant_id, agent_id, platform, platform_agent_id, identity_id, endpoint_fingerprint, match_method)
        VALUES ($1,$2,$3,$4,$5,$6,'manual') RETURNING *`, [ctx.tenantId, a.agent_id, b.platform, b.platform_agent_id, b.identity_id ?? null, b.endpoint_fingerprint ?? null]);
      await ctx.audit(db, { action: 'agent.link_added', subjectType: 'agent', subjectId: a.agent_id, after: l });
      return l;
    });
  }, { status: 201 });

  // Agent keys for the gateway and SDK (D3/D4); shown once, rotated every 90 days.
  r.route('POST', '/v1/agents/:id/keys', 'agents:keys', async (ctx) => ctx.tx(async (db) => {
    const a = await getAgent(db, ctx.params.id);
    assertBuAccess(ctx.p, 'agents:keys', a.bu_id);
    const prefix = `ak_${randomToken(6).replace(/[-_]/g, 'x')}`;
    const secret = randomToken(32);
    const k = await one(db, `INSERT INTO agent_key (tenant_id, agent_id, prefix, key_hash, created_by, expires_at)
      VALUES ($1,$2,$3,$4,$5, now() + interval '90 days') RETURNING key_id, prefix, created_at, expires_at`, [ctx.tenantId, a.agent_id, prefix, sha256(secret), ctx.p.id]);
    await ctx.audit(db, { action: 'agent.key_issued', subjectType: 'agent', subjectId: a.agent_id, payload: { prefix } });
    await enqueue(db, ctx.tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${ctx.tenantId}` });
    return { ...k, api_key: `${prefix}.${secret}`, note: 'Store this key now. It is not shown again.' };
  }), { status: 201 });

  r.route('GET', '/v1/agents/:id/keys', 'agents:read', async (ctx) => ctx.tx(async (db) => {
    const a = await getAgent(db, ctx.params.id);
    return { items: await many(db, `SELECT key_id, prefix, created_at, expires_at, revoked_at FROM agent_key WHERE agent_id = $1 ORDER BY created_at DESC`, [a.agent_id]) };
  }));

  r.route('DELETE', '/v1/agents/:id/keys/:keyId', 'agents:keys', async (ctx) => ctx.tx(async (db) => {
    const a = await getAgent(db, ctx.params.id);
    const k = await one(db, `UPDATE agent_key SET revoked_at = now() WHERE key_id = $1 AND agent_id = $2 RETURNING prefix`, [ctx.params.keyId, a.agent_id]);
    if (!k) throw notFound('Key');
    await ctx.audit(db, { action: 'agent.key_revoked', subjectType: 'agent', subjectId: a.agent_id, payload: { prefix: k.prefix } });
    await enqueue(db, ctx.tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${ctx.tenantId}` });
    return undefined;
  }));

  // Recertification (UC-G07).
  r.route('POST', '/v1/agents/:id/recertify', 'agents:write', async (ctx) => {
    const b = ctx.body(z.object({ purpose_confirmed: z.literal(true), access_confirmed: z.literal(true), contract_confirmed: z.boolean(), note: z.string().max(2000).optional() }));
    return ctx.tx(async (db) => {
      const a = await getAgent(db, ctx.params.id);
      assertBuAccess(ctx.p, 'agents:write', a.bu_id);
      const days = a.risk_tier === 1 ? 90 : a.risk_tier === 2 ? 180 : 365;
      const u = await one(db, `UPDATE agent SET last_recertified_at = now(), recertify_due = (now() + make_interval(days => $2))::date WHERE agent_id = $1 RETURNING recertify_due, last_recertified_at`, [a.agent_id, days]);
      await db.query(`UPDATE finding SET status = 'resolved', resolved_at = now() WHERE agent_id = $1 AND type = 'recertification_due' AND status = 'open'`, [a.agent_id]);
      await ctx.audit(db, { action: 'agent.recertified', subjectType: 'agent', subjectId: a.agent_id, payload: b });
      return u;
    });
  });

  // Bulk actions from the inventory (S03).
  r.route('POST', '/v1/agents/bulk', 'agents:write', async (ctx) => {
    const b = ctx.body(z.object({
      agent_ids: z.array(z.string().uuid()).min(1).max(5000),
      action: z.enum(['assign_owner', 'add_to_wave', 'apply_policy_set', 'start_recertification']),
      owner_id: z.string().uuid().optional(), wave_id: z.string().uuid().optional(), policy_set: z.string().optional()
    }));
    return ctx.tx(async (db) => {
      const agents = await many(db, `SELECT agent_id, bu_id, policy_keys FROM agent WHERE agent_id = ANY($1::uuid[])`, [b.agent_ids]);
      for (const a of agents) assertBuAccess(ctx.p, 'agents:write', a.bu_id);
      let affected = 0;
      if (b.action === 'assign_owner') {
        if (!b.owner_id) throw badRequest('owner_id is required');
        affected = (await db.query(`UPDATE agent SET owner_id = $2, orphaned_at = NULL WHERE agent_id = ANY($1::uuid[])`, [b.agent_ids, b.owner_id])).rowCount ?? 0;
      } else if (b.action === 'add_to_wave') {
        if (!b.wave_id) throw badRequest('wave_id is required');
        requirePerm(ctx.p, 'portfolio:write');
        for (const a of agents) affected += (await db.query(`INSERT INTO wave_member (wave_id, agent_id, tenant_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [b.wave_id, a.agent_id, ctx.tenantId])).rowCount ?? 0;
      } else if (b.action === 'apply_policy_set') {
        requirePerm(ctx.p, 'policies:write');
        const set = await one(db, `SELECT policy_keys FROM policy_set WHERE key = $1`, [b.policy_set]);
        if (!set) throw notFound('Policy set');
        for (const a of agents) {
          const keys = [...new Set([...(a.policy_keys ?? []), ...set.policy_keys])];
          await updateAgent(db, ctx.tenantId, a.agent_id, { policy_keys: keys }, ctx.actor);
          affected++;
        }
        await enqueue(db, ctx.tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${ctx.tenantId}` });
      } else {
        affected = (await db.query(`UPDATE agent SET recertify_due = current_date WHERE agent_id = ANY($1::uuid[])`, [b.agent_ids])).rowCount ?? 0;
        await enqueue(db, ctx.tenantId, 'governance.recertification_scan', {});
      }
      await ctx.audit(db, { action: `agent.bulk.${b.action}`, subjectType: 'agent', payload: { count: agents.length, ...b, agent_ids: undefined } });
      return { affected };
    });
  });

  // Bulk import (FR-REG-08): CSV or JSON. Large files run as an async job.
  r.route('POST', '/v1/agents/import', 'agents:import', async (ctx) => {
    const ct = String(ctx.req.headers['content-type'] ?? '');
    let rows: any[];
    if (ct.includes('text/csv')) {
      rows = parseCsv(String(ctx.req.body), { columns: true, skip_empty_lines: true, trim: true, bom: true });
    } else {
      const b = parse(z.object({ items: z.array(z.record(z.string(), z.unknown())).max(200_000) }), ctx.req.body);
      rows = b.items;
    }
    if (rows.length === 0) throw badRequest('No rows to import');
    const mode = (ctx.req.query as any).mode === 'upsert' ? 'upsert' : 'create';
    if (rows.length > 1000) {
      const jobId = await ctx.tx(async (db) => {
        const { storeImportPayload } = await import('./import.js');
        const ref = await storeImportPayload(ctx.tenantId, rows);
        return enqueue(db, ctx.tenantId, 'registry.import', { ref, mode, actor: ctx.actor }, { maxAttempts: 1, createdBy: ctx.p.id });
      });
      ctx.reply.code(202);
      return { job_id: jobId, rows: rows.length, status: 'queued' };
    }
    return ctx.tx((db) => importAgents(db, ctx.tenantId, rows, mode, ctx.actor));
  }, { bodyLimit: 200 * 1024 * 1024 });

  r.route('GET', '/v1/jobs/:id', null, async (ctx) => ctx.tx(async (db) => {
    const j = await one(db, `SELECT job_id, kind, status, attempts, last_error, result, created_at, finished_at FROM job WHERE job_id = $1 AND tenant_id = $2`, [ctx.params.id, ctx.tenantId]);
    if (!j) throw notFound('Job');
    return j;
  }));

  r.route('GET', '/v1/agents/export', 'agents:read', async (ctx) => {
    const q = ctx.query(z.object({ format: z.enum(['csv', 'json']).default('csv'), filter: z.string().optional() }));
    const params: unknown[] = [];
    const where = [scopeClause(buScope(ctx.p, 'agents:read'), params)];
    const f = compileFilter(q.filter, AGENT_FIELDS, params);
    if (f) where.push(`(${f})`);
    const rows = await ctx.tx((db) => many(db, `SELECT a.agent_id, a.slug, a.name, a.purpose, a.category, a.platform, bu.key AS business_unit, a.cost_centre,
        o.email AS owner_email, t.email AS tech_owner_email, a.autonomy_level, a.risk_tier, a.lifecycle_state, a.integration_depth,
        array_to_string(a.data_classes, ';') AS data_classes, array_to_string(a.tools, ';') AS tools, array_to_string(a.models, ';') AS models,
        a.user_population, a.created_at, a.updated_at
      FROM agent a LEFT JOIN business_unit bu ON bu.bu_id = a.bu_id LEFT JOIN person o ON o.person_id = a.owner_id LEFT JOIN person t ON t.person_id = a.tech_owner_id
      WHERE ${where.join(' AND ')} ORDER BY a.name`, params));
    if (q.format === 'json') return { items: rows };
    const cols = rows.length ? Object.keys(rows[0]) : ['agent_id'];
    const esc = (v: unknown) => {
      const s = v instanceof Date ? v.toISOString() : v === null || v === undefined ? '' : String(v);
      const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; // neutralise spreadsheet formulas
      return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };
    ctx.reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="agents.csv"');
    return [cols.join(','), ...rows.map((r) => cols.map((c) => esc((r as any)[c])).join(','))].join('\n');
  });

  r.route('GET', '/v1/custom-attributes', 'agents:read', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT * FROM custom_attribute_def ORDER BY key`) })));
  r.route('PUT', '/v1/custom-attributes/:key', 'admin:tenant', async (ctx) => {
    const b = ctx.body(z.object({ label: z.string().min(1), type: z.enum(['string', 'number', 'enum', 'date', 'user', 'url']), enum_values: z.array(z.string()).optional(), required: z.boolean().default(false) }));
    if (b.type === 'enum' && !b.enum_values?.length) throw badRequest('enum_values are required for enum attributes');
    return ctx.tx((db) => one(db, `INSERT INTO custom_attribute_def (tenant_id, key, label, type, enum_values, required) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (tenant_id, key) DO UPDATE SET label = EXCLUDED.label, type = EXCLUDED.type, enum_values = EXCLUDED.enum_values, required = EXCLUDED.required RETURNING *`,
      [ctx.tenantId, ctx.params.key, b.label, b.type, b.enum_values ?? null, b.required]));
  });

  r.route('GET', '/v1/people', 'agents:read', async (ctx) => {
    const q = ctx.query(z.object({ q: z.string().max(100).optional() }));
    return ctx.tx(async (db) => ({ items: await many(db, `SELECT person_id, display_name, email, status, bu_id FROM person WHERE ($1::text IS NULL OR display_name ILIKE '%' || $1 || '%' OR email ILIKE '%' || $1 || '%') ORDER BY display_name LIMIT 50`, [q.q ?? null]) }));
  });
  r.route('GET', '/v1/business-units', 'agents:read', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT * FROM business_unit ORDER BY name`) })));
  r.route('GET', '/v1/models', 'agents:read', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT * FROM model ORDER BY provider, name`) })));
  r.route('PUT', '/v1/models', 'admin:tenant', async (ctx) => {
    const b = ctx.body(z.object({ provider: z.string(), name: z.string(), version: z.string().optional(), input_price_per_1k: z.number().min(0), output_price_per_1k: z.number().min(0), currency: z.string().length(3).default('USD'), tier: z.enum(['frontier', 'standard', 'small']).default('standard'), deprecation_date: z.string().nullable().optional() }));
    return ctx.tx((db) => one(db, `INSERT INTO model (tenant_id, provider, name, version, input_price_per_1k, output_price_per_1k, currency, tier, deprecation_date)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tenant_id, provider, name) DO UPDATE SET version = EXCLUDED.version, input_price_per_1k = EXCLUDED.input_price_per_1k,
      output_price_per_1k = EXCLUDED.output_price_per_1k, currency = EXCLUDED.currency, tier = EXCLUDED.tier, deprecation_date = EXCLUDED.deprecation_date RETURNING *`,
      [ctx.tenantId, b.provider, b.name, b.version ?? null, b.input_price_per_1k, b.output_price_per_1k, b.currency, b.tier, b.deprecation_date ?? null]));
  });
  r.route('GET', '/v1/tools', 'agents:read', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT * FROM tool ORDER BY name`) })));
}

function parse<T extends z.ZodTypeAny>(s: T, v: unknown): z.infer<T> {
  const r = s.safeParse(v);
  if (!r.success) throw badRequest('Expected {"items":[...]} or text/csv');
  return r.data;
}

/** Plain-language value status shown as a pill (S02, S03). */
export function valueStatus(a: any): string {
  if (a.lifecycle_state === 'Paused') return 'Paused';
  if (a.lifecycle_state === 'Discovered') return 'Needs intake';
  if (a.lifecycle_state === 'Approved' && (a.net_value === null || a.net_value === undefined)) return 'No data yet';
  if (a.net_value === null || a.net_value === undefined) return a.has_contract === false ? 'No contract' : 'No data yet';
  if (a.estimated) return 'Estimated';
  const pct = a.pct_target;
  if (pct === null || pct === undefined) return 'No target';
  if (pct >= 0.9) return 'On target';
  if (pct >= 0.5) return 'Watch';
  return 'Below target';
}

export function statusSentence(a: any, v: any, contract: any): string {
  if (!contract) return 'No contract yet. Create one from a template.';
  if (!v || v.net_value === null || v.net_value === undefined) return 'No value figures yet. Check that evidence sources and telemetry are connected.';
  const fmt = (n: number) => `${n < 0 ? '−' : ''}$${Math.abs(Math.round(n)).toLocaleString('en-US')}`;
  const pct = v.pct_target === null ? null : Math.round(v.pct_target * 100);
  const status = valueStatus({ ...v, lifecycle_state: a.lifecycle_state, has_contract: true });
  return `${status}: earning ${fmt(v.net_value)} this month${pct === null ? '' : `, ${pct}% of its ${fmt(contract.target_net_value_monthly)} monthly target`}.`;
}
