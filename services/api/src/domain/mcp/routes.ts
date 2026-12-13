import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { many, one, type Db } from '../../db/pool.js';
import { assertBuAccess, buScope, can } from '../../auth/rbac.js';
import { escapeLike } from '../../lib/csv.js';
import { scopeClause } from '../registry/routes.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { telemetry } from '../../services/clickhouse.js';
import { config } from '../../config.js';
import { getAgent } from '../registry/service.js';
import { MCP_STATES, enforcementMode } from './lifecycle.js';
import { runMcpDiscovery } from './discovery.js';
import { createServer, getServer, listTools, serverInput, setToolStatus, submitServer, toolInput, transitionServer, updateServer, upsertTools, mcpToolRef } from './service.js';

const n = (v: unknown) => Number(v ?? 0);
const round = (v: number, d = 4) => Math.round(v * 10 ** d) / 10 ** d;
const windowQ = z.object({ hours: z.coerce.number().int().min(1).max(24 * 90).default(24 * 7) });

/** The gateway URL agents call for a server: <gateway>/mcp/<slug>. */
const gatewayUrl = (slug: string) => (config().GATEWAY_PUBLIC_URL ? `${config().GATEWAY_PUBLIC_URL!.replace(/\/$/, '')}/mcp/${slug}` : null);

export function mcpRoutes(r: Router) {
  // ---- Registry -----------------------------------------------------------------------------
  r.route('GET', '/v1/mcp-servers', 'mcp:read', async (ctx) => {
    const q = ctx.query(z.object({
      status: z.enum(MCP_STATES).optional(),
      q: z.string().max(200).optional(),
      risk_tier: z.coerce.number().int().min(1).max(4).optional(),
      max_risk_tier: z.coerce.number().int().min(1).max(4).optional(),
      bu_id: z.string().uuid().optional()
    }));
    const params: unknown[] = [];
    const where: string[] = [scopeClause(buScope(ctx.p, 'mcp:read'), params, 's.bu_id')];
    if (q.status) where.push(`s.status = $${params.push(q.status)}`);
    if (q.risk_tier !== undefined) where.push(`s.risk_tier = $${params.push(q.risk_tier)}`);
    if (q.max_risk_tier !== undefined) where.push(`s.risk_tier <= $${params.push(q.max_risk_tier)}`);
    if (q.bu_id) where.push(`s.bu_id = $${params.push(q.bu_id)}`);
    if (q.q) {
      const p = params.push(`%${escapeLike(q.q)}%`);
      where.push(`(s.name ILIKE $${p} ESCAPE '\\' OR s.slug ILIKE $${p} ESCAPE '\\' OR s.endpoint_url ILIKE $${p} ESCAPE '\\')`);
    }
    return ctx.tx(async (db) => ({
      items: await many(db, `SELECT s.server_id, s.slug, s.name, s.description, s.endpoint_url, s.transport, s.source, s.vendor, s.risk_tier, s.status, s.data_classes,
          s.unlisted_tools, s.price_per_call, s.currency, s.recertify_due, s.last_seen_at, s.created_at, s.bu_id, s.owner_id, o.display_name AS owner_name, o.status AS owner_status,
          (SELECT count(*) FROM mcp_tool t WHERE t.server_id = s.server_id AND t.status = 'Approved')::int AS tools_approved,
          (SELECT count(*) FROM mcp_tool t WHERE t.server_id = s.server_id AND t.status = 'Pending')::int AS tools_pending,
          (SELECT count(*) FROM mcp_tool t WHERE t.server_id = s.server_id AND t.status = 'Blocked')::int AS tools_blocked,
          (SELECT count(*) FROM mcp_tool t WHERE t.server_id = s.server_id AND t.change_note IS NOT NULL)::int AS tools_changed,
          (SELECT count(DISTINCT d.from_id) FROM dependency d WHERE d.to_type = 'mcp_server' AND d.to_id = s.server_id::text)::int AS agent_count
        FROM mcp_server s LEFT JOIN person o ON o.person_id = s.owner_id
        WHERE ${where.join(' AND ')}
        ORDER BY s.status = 'Retired', s.name LIMIT 1000`, params)
    }));
  });

  r.route('GET', '/v1/mcp-servers/summary', 'mcp:read', async (ctx) => ctx.tx(async (db) => {
    const params: unknown[] = [];
    const scope = scopeClause(buScope(ctx.p, 'mcp:read'), params, 's.bu_id');
    const states = await many(db, `SELECT s.status, count(*)::int AS n FROM mcp_server s WHERE ${scope} GROUP BY s.status`, params);
    const tools = await one(db, `SELECT count(*) FILTER (WHERE t.status = 'Approved')::int AS approved, count(*) FILTER (WHERE t.status = 'Pending')::int AS pending,
        count(*) FILTER (WHERE t.status = 'Blocked')::int AS blocked, count(*) FILTER (WHERE t.change_note IS NOT NULL)::int AS changed
      FROM mcp_tool t JOIN mcp_server s ON s.server_id = t.server_id WHERE s.status <> 'Retired' AND ${scope}`, params);
    const sightings = await one(db, `SELECT count(*)::int AS n FROM mcp_sighting WHERE status = 'open'`);
    const unowned = await one(db, `SELECT count(*)::int AS n FROM mcp_server s LEFT JOIN person p ON p.person_id = s.owner_id
      WHERE s.status NOT IN ('Retired','Rejected') AND (s.owner_id IS NULL OR p.status <> 'active') AND ${scope}`, params);
    const t = await one(db, `SELECT settings->>'mcp_enforcement' AS mode FROM tenant WHERE tenant_id = $1`, [ctx.tenantId]);
    return {
      by_status: Object.fromEntries(MCP_STATES.map((s) => [s, states.find((x) => x.status === s)?.n ?? 0])),
      tools: tools ?? { approved: 0, pending: 0, blocked: 0, changed: 0 }, open_sightings: sightings?.n ?? 0, unowned: unowned?.n ?? 0,
      enforcement: enforcementMode(t?.mode)
    };
  }));

  r.route('POST', '/v1/mcp-servers', 'mcp:write', async (ctx) => {
    const b = ctx.body(serverInput.extend({ submit: z.boolean().optional(), note: z.string().max(2000).optional() }));
    assertBuAccess(ctx.p, 'mcp:write', b.bu_id ?? null);
    return ctx.tx(async (db) => {
      const s = await createServer(db, ctx.tenantId, b, ctx.actor, 'Discovered');
      if (b.submit) return submitServer(db, ctx.tenantId, s.server_id, { note: b.note }, ctx.actor, ctx.p.roles.map((g) => g.role));
      return s;
    });
  }, { status: 201 });

  r.route('GET', '/v1/mcp-servers/:id', 'mcp:read', async (ctx) => ctx.tx(async (db) => {
    const d = await serverDetail(db, ctx.params.id);
    assertBuAccess(ctx.p, 'mcp:read', d.bu_id);
    return d;
  }));

  r.route('PATCH', '/v1/mcp-servers/:id', 'mcp:write', async (ctx) => {
    const patch = ctx.body(serverInput.omit({ slug: true }).partial());
    return ctx.tx(async (db) => {
      const cur = await getServer(db, ctx.params.id);
      assertBuAccess(ctx.p, 'mcp:write', cur.bu_id);
      if (patch.bu_id !== undefined) assertBuAccess(ctx.p, 'mcp:write', patch.bu_id);
      return updateServer(db, ctx.tenantId, ctx.params.id, patch, ctx.actor, can(ctx.p, 'mcp:approve'));
    });
  });

  r.route('POST', '/v1/mcp-servers/:id/submit', 'mcp:write', async (ctx) => {
    const b = ctx.body(z.object({ tools: z.array(z.string().max(128)).max(500).optional(), note: z.string().max(2000).optional() }));
    return ctx.tx(async (db) => {
      const cur = await getServer(db, ctx.params.id);
      assertBuAccess(ctx.p, 'mcp:write', cur.bu_id);
      return submitServer(db, ctx.tenantId, ctx.params.id, b, ctx.actor, ctx.p.roles.map((g) => g.role));
    });
  });

  r.route('POST', '/v1/mcp-servers/:id/transitions', 'mcp:write', async (ctx) => {
    const b = ctx.body(z.object({ to: z.enum(MCP_STATES), reason: z.string().max(2000).optional() }));
    return ctx.tx(async (db) => {
      const cur = await getServer(db, ctx.params.id);
      assertBuAccess(ctx.p, 'mcp:write', cur.bu_id);
      return transitionServer(db, ctx.tenantId, ctx.params.id, { to: b.to, reason: b.reason, actor: ctx.actor, canApprove: can(ctx.p, 'mcp:approve') });
    });
  });

  r.route('GET', '/v1/mcp-servers/:id/transitions', 'mcp:read', async (ctx) => ctx.tx(async (db) => {
    const s = await getServer(db, ctx.params.id);
    assertBuAccess(ctx.p, 'mcp:read', s.bu_id);
    return { items: await many(db, `SELECT * FROM mcp_server_transition WHERE server_id = $1 ORDER BY at DESC`, [s.server_id]) };
  }));

  // Tool catalogue: add or change entries. Approving needs mcp:approve; others' approvals stay Pending.
  r.route('PUT', '/v1/mcp-servers/:id/tools', 'mcp:write', async (ctx) => {
    const b = ctx.body(z.object({ tools: z.array(toolInput).min(1).max(500) }));
    return ctx.tx(async (db) => {
      const s = await getServer(db, ctx.params.id);
      assertBuAccess(ctx.p, 'mcp:write', s.bu_id);
      if (s.status === 'Retired') throw badRequest('Retired MCP servers cannot be changed');
      await upsertTools(db, ctx.tenantId, s, b.tools, 'manual', ctx.actor, can(ctx.p, 'mcp:approve'));
      await ctx.audit(db, { action: 'mcp_server.tools_updated', subjectType: 'mcp_server', subjectId: s.server_id, payload: { tools: b.tools.map((t) => t.name) } });
      const { rebuildBundle } = await import('./service.js');
      await rebuildBundle(db, ctx.tenantId);
      return { items: await listTools(db, s.server_id) };
    });
  });

  r.route('POST', '/v1/mcp-servers/:id/tools/:name/decision', 'mcp:approve', async (ctx) => {
    const b = ctx.body(z.object({ status: z.enum(['Approved', 'Blocked', 'Pending']), note: z.string().max(2000).optional() }));
    return ctx.tx(async (db) => {
      const s = await getServer(db, ctx.params.id);
      assertBuAccess(ctx.p, 'mcp:approve', s.bu_id);
      return setToolStatus(db, ctx.tenantId, s, ctx.params.name, b.status, ctx.actor, b.note);
    });
  });

  // ---- Telemetry and cost -------------------------------------------------------------------
  r.route('GET', '/v1/mcp-servers/:id/usage', 'mcp:read', async (ctx) => {
    const q = ctx.query(windowQ);
    const s = await ctx.tx((db) => getServer(db, ctx.params.id));
    assertBuAccess(ctx.p, 'mcp:read', s.bu_id);
    const p = { tenant_id: ctx.tenantId, hours: q.hours, server: s.slug };
    const [totals] = await telemetry().query<any>(`SELECT sum(calls) AS calls_n, sum(errors) AS errors_n, sum(blocked) AS blocked_n, sum(cost) AS cost_sum,
        sum(latency_sum) AS latency_total, quantilesMerge(0.5, 0.95)(latency_q) AS latency_quantiles
      FROM mcp_tool_hourly WHERE tenant_id = {tenant_id:UUID} AND server = {server:String} AND hour >= now() - toIntervalHour({hours:UInt32})`, p);
    const byTool = await telemetry().query<any>(`SELECT tool, sum(calls) AS calls_n, sum(errors) AS errors_n, sum(blocked) AS blocked_n, sum(cost) AS cost_sum,
        sum(latency_sum) AS latency_total, quantilesMerge(0.5, 0.95)(latency_q) AS latency_quantiles, max(hour) AS last_hour
      FROM mcp_tool_hourly WHERE tenant_id = {tenant_id:UUID} AND server = {server:String} AND hour >= now() - toIntervalHour({hours:UInt32})
      GROUP BY tool ORDER BY calls_n DESC LIMIT 500`, p);
    const byAgent = await telemetry().query<any>(`SELECT toString(agent_id) AS agent_ref, sum(calls) AS calls_n, sum(errors) AS errors_n, sum(blocked) AS blocked_n, sum(cost) AS cost_sum
      FROM mcp_tool_hourly WHERE tenant_id = {tenant_id:UUID} AND server = {server:String} AND hour >= now() - toIntervalHour({hours:UInt32})
      GROUP BY agent_id ORDER BY calls_n DESC LIMIT 200`, p);
    const daily = await telemetry().query<any>(`SELECT toDate(hour) AS day, sum(calls) AS calls_n, sum(blocked) AS blocked_n, sum(cost) AS cost_sum
      FROM mcp_tool_hourly WHERE tenant_id = {tenant_id:UUID} AND server = {server:String} AND hour >= now() - toIntervalHour({hours:UInt32})
      GROUP BY day ORDER BY day`, p);
    const names = await ctx.tx((db) => many(db, `SELECT agent_id, name FROM agent WHERE agent_id = ANY($1::uuid[])`, [byAgent.map((a) => a.agent_ref).filter((x) => /^[0-9a-f-]{36}$/i.test(x))]));
    const nameOf = new Map(names.map((x: any) => [x.agent_id, x.name]));
    const calls = n(totals?.calls_n);
    return {
      server_id: s.server_id, slug: s.slug, window_hours: q.hours, telemetry_available: telemetry().available(), currency: s.currency,
      totals: {
        calls, errors: n(totals?.errors_n), blocked: n(totals?.blocked_n), cost: round(n(totals?.cost_sum)),
        error_rate: calls ? n(totals?.errors_n) / calls : null, blocked_share: calls ? n(totals?.blocked_n) / calls : null,
        avg_ms: calls ? Math.round(n(totals?.latency_total) / calls) : null,
        p50_ms: totals?.latency_quantiles?.[0] ?? null, p95_ms: totals?.latency_quantiles?.[1] ?? null
      },
      tools: byTool.map((t) => ({ tool: t.tool, calls: n(t.calls_n), errors: n(t.errors_n), blocked: n(t.blocked_n), cost: round(n(t.cost_sum)),
        avg_ms: n(t.calls_n) ? Math.round(n(t.latency_total) / n(t.calls_n)) : null, p95_ms: t.latency_quantiles?.[1] ?? t.latency_quantiles?.[0] ?? null, last_seen: t.last_hour })),
      agents: byAgent.map((a) => ({ agent_id: a.agent_ref, agent_name: nameOf.get(a.agent_ref) ?? a.agent_ref, calls: n(a.calls_n), errors: n(a.errors_n), blocked: n(a.blocked_n), cost: round(n(a.cost_sum)) })),
      daily: daily.map((d) => ({ day: d.day, calls: n(d.calls_n), blocked: n(d.blocked_n), cost: round(n(d.cost_sum)) }))
    };
  });

  // All servers: calls, blocks and spend per server (Cost and Overview screens).
  r.route('GET', '/v1/mcp/usage', 'mcp:read', async (ctx) => {
    const q = ctx.query(windowQ);
    const rows = await telemetry().query<any>(`SELECT server, sum(calls) AS calls_n, sum(errors) AS errors_n, sum(blocked) AS blocked_n, sum(cost) AS cost_sum,
        uniqExact(tool) AS tools_used, uniqExact(agent_id) AS agents_n, sumIf(calls, registered = 0) AS unregistered_calls
      FROM mcp_tool_hourly WHERE tenant_id = {tenant_id:UUID} AND hour >= now() - toIntervalHour({hours:UInt32})
      GROUP BY server ORDER BY cost_sum DESC, calls_n DESC LIMIT 500`, { tenant_id: ctx.tenantId, hours: q.hours });
    const servers = await ctx.tx((db) => many(db, `SELECT server_id, slug, name, status, risk_tier, currency FROM mcp_server`));
    const bySlug = new Map(servers.map((s: any) => [s.slug, s]));
    const items = rows.map((x) => {
      const s = bySlug.get(x.server);
      return { server: x.server, server_id: s?.server_id ?? null, name: s?.name ?? x.server, status: s?.status ?? 'Unregistered', risk_tier: s?.risk_tier ?? null,
        calls: n(x.calls_n), errors: n(x.errors_n), blocked: n(x.blocked_n), cost: round(n(x.cost_sum)), tools_used: n(x.tools_used), agents: n(x.agents_n), unregistered_calls: n(x.unregistered_calls) };
    });
    return {
      window_hours: q.hours, telemetry_available: telemetry().available(), items,
      totals: { calls: items.reduce((a, b) => a + b.calls, 0), blocked: items.reduce((a, b) => a + b.blocked, 0), cost: round(items.reduce((a, b) => a + b.cost, 0), 2) }
    };
  });

  // An agent's MCP servers: declared tools on registered servers, plus servers it was seen calling.
  r.route('GET', '/v1/agents/:id/mcp', 'agents:read', async (ctx) => {
    const q = ctx.query(windowQ);
    const a = await ctx.tx((db) => getAgent(db, ctx.params.id));
    assertBuAccess(ctx.p, 'agents:read', a.bu_id);
    const observed = await telemetry().query<any>(`SELECT server, tool, sum(calls) AS calls_n, sum(blocked) AS blocked_n, sum(cost) AS cost_sum
      FROM mcp_tool_hourly WHERE tenant_id = {tenant_id:UUID} AND agent_id = {agent:UUID} AND hour >= now() - toIntervalHour({hours:UInt32})
      GROUP BY server, tool ORDER BY calls_n DESC LIMIT 500`, { tenant_id: ctx.tenantId, agent: a.agent_id, hours: q.hours });
    return ctx.tx(async (db) => {
      const declared = (a.tools as string[]).map(mcpToolRef).filter((x): x is { server: string; tool: string } => !!x);
      const slugs = [...new Set([...declared.map((d) => d.server), ...observed.map((o) => o.server)])];
      const servers = await many(db, `SELECT server_id, slug, name, status, risk_tier, unlisted_tools FROM mcp_server WHERE slug = ANY($1::text[])`, [slugs]);
      const tools = await many(db, `SELECT s.slug, t.name, t.status, t.operation, t.risk FROM mcp_tool t JOIN mcp_server s ON s.server_id = t.server_id WHERE s.slug = ANY($1::text[])`, [slugs]);
      const items = slugs.map((slug) => {
        const s = servers.find((x) => x.slug === slug);
        const names = [...new Set([...declared.filter((d) => d.server === slug).map((d) => d.tool), ...observed.filter((o) => o.server === slug).map((o) => o.tool)])];
        return {
          slug, server_id: s?.server_id ?? null, name: s?.name ?? slug, status: s?.status ?? 'Unregistered', risk_tier: s?.risk_tier ?? null,
          tools: names.map((t) => {
            const cat = tools.find((x) => x.slug === slug && x.name === t);
            const o = observed.find((x) => x.server === slug && x.tool === t);
            return { tool: t, declared: declared.some((d) => d.server === slug && d.tool === t), status: cat?.status ?? (s ? 'Uncatalogued' : 'Unregistered'), operation: cat?.operation ?? null,
              risk: cat?.risk ?? null, calls: n(o?.calls_n), blocked: n(o?.blocked_n), cost: round(n(o?.cost_sum)) };
          })
        };
      });
      return { agent_id: a.agent_id, window_hours: q.hours, telemetry_available: telemetry().available(), items };
    });
  });

  // ---- Discovery ----------------------------------------------------------------------------
  r.route('GET', '/v1/mcp/sightings', 'mcp:read', async (ctx) => {
    const q = ctx.query(z.object({ status: z.enum(['open', 'registered', 'ignored', 'all']).default('open') }));
    return ctx.tx(async (db) => ({
      items: await many(db, `SELECT g.*, (SELECT coalesce(array_agg(a.name ORDER BY a.name), '{}') FROM agent a WHERE a.agent_id = ANY(g.agent_ids)) AS agent_names,
          s.slug AS server_slug, s.name AS server_name
        FROM mcp_sighting g LEFT JOIN mcp_server s ON s.server_id = g.server_id
        WHERE ($1 = 'all' OR g.status = $1) ORDER BY g.last_seen_at DESC LIMIT 500`, [q.status])
    }));
  });

  r.route('POST', '/v1/mcp/discovery/scan', 'mcp:write', async (ctx) => {
    const q = ctx.query(z.object({ hours: z.coerce.number().int().min(1).max(24 * 30).default(24 * 7) }));
    return ctx.tx(async (db) => {
      const out = await runMcpDiscovery(db, ctx.tenantId, q.hours);
      await ctx.audit(db, { action: 'mcp.discovery_scan', subjectType: 'tenant', payload: out });
      return out;
    });
  });

  // Register a discovered server: it enters the registry as Discovered with its seen tools Pending.
  r.route('POST', '/v1/mcp/sightings/:id/register', 'mcp:write', async (ctx) => {
    const b = ctx.body(serverInput.partial().extend({ name: z.string().min(2).max(200).optional() }));
    return ctx.tx(async (db) => {
      const g = await one(db, `SELECT * FROM mcp_sighting WHERE sighting_id = $1`, [ctx.params.id]);
      if (!g) throw notFound('MCP sighting');
      if (g.status === 'registered' && g.server_id) throw conflict('This server is already registered', { server_id: g.server_id });
      const existing = await one(db, `SELECT server_id FROM mcp_server WHERE slug = $1`, [b.slug ?? g.server_key]);
      if (existing) throw conflict(`An MCP server with slug ${b.slug ?? g.server_key} is already registered`, { server_id: existing.server_id });
      const s = await createServer(db, ctx.tenantId, {
        ...b, slug: b.slug ?? g.server_key, name: b.name ?? g.server_key, endpoint_url: b.endpoint_url ?? (/^https?:\/\//.test(g.endpoint ?? '') ? g.endpoint : null),
        tools: [...(b.tools ?? []), ...(g.tools as string[]).filter((t) => !(b.tools ?? []).some((x) => x.name === t)).map((name) => ({ name }))]
      }, ctx.actor, 'Discovered');
      await db.query(`UPDATE mcp_sighting SET status = 'registered', server_id = $2, resolved_by = $3, resolved_at = now() WHERE server_key = $4 AND status = 'open' OR sighting_id = $1`,
        [g.sighting_id, s.server_id, ctx.actor.id, g.server_key]);
      for (const agentId of g.agent_ids as string[]) {
        await db.query(`INSERT INTO dependency (tenant_id, from_type, from_id, to_type, to_id, relation) VALUES ($1,'agent',$2,'mcp_server',$3,'calls_mcp_server') ON CONFLICT DO NOTHING`, [ctx.tenantId, agentId, s.server_id]);
      }
      await db.query(`UPDATE finding SET status = 'resolved', resolved_at = now() WHERE type = 'shadow_mcp_server' AND dedupe_key = $1 AND status IN ('open','acknowledged')`, [`shadow_mcp_server:${g.server_key}`]);
      return serverDetail(db, s.server_id);
    });
  }, { status: 201 });

  r.route('POST', '/v1/mcp/sightings/:id/ignore', 'mcp:write', async (ctx) => {
    const b = ctx.body(z.object({ reason: z.string().min(3).max(2000) }));
    return ctx.tx(async (db) => {
      const g = await one(db, `UPDATE mcp_sighting SET status = 'ignored', resolved_by = $2, resolved_at = now() WHERE sighting_id = $1 AND status = 'open' RETURNING *`, [ctx.params.id, ctx.actor.id]);
      if (!g) throw notFound('Open MCP sighting');
      await db.query(`UPDATE finding SET status = 'dismissed', resolved_at = now() WHERE type = 'shadow_mcp_server' AND dedupe_key = $1 AND status IN ('open','acknowledged')`, [`shadow_mcp_server:${g.server_key}`]);
      await ctx.audit(db, { action: 'mcp.sighting_ignored', subjectType: 'mcp_sighting', subjectId: g.sighting_id, payload: { server_key: g.server_key, reason: b.reason } });
      return g;
    });
  });
}

/** A server with its owner, catalogue, agents, pending approval and sightings. */
export async function serverDetail(db: Db, ref: string) {
  const s = await getServer(db, ref);
  const tools = await listTools(db, s.server_id);
  const agents = await many(db, `SELECT a.agent_id, a.name, a.slug, a.platform, a.risk_tier, a.lifecycle_state, array_agg(DISTINCT d.relation) AS relations
    FROM dependency d JOIN agent a ON a.agent_id::text = d.from_id WHERE d.from_type = 'agent' AND d.to_type = 'mcp_server' AND d.to_id = $1
    GROUP BY a.agent_id ORDER BY a.name`, [s.server_id]);
  const owner = s.owner_id ? await one(db, `SELECT person_id, display_name, email, status FROM person WHERE person_id = $1`, [s.owner_id]) : null;
  const techOwner = s.tech_owner_id ? await one(db, `SELECT person_id, display_name, email, status FROM person WHERE person_id = $1`, [s.tech_owner_id]) : null;
  const bu = s.bu_id ? await one(db, `SELECT bu_id, name FROM business_unit WHERE bu_id = $1`, [s.bu_id]) : null;
  const approval = s.approval_request_id ? await one(db, `SELECT request_id, status, title, created_at, decided_at FROM approval_request WHERE request_id = $1`, [s.approval_request_id]) : null;
  const sightings = await many(db, `SELECT sighting_id, source, calls, first_seen_at, last_seen_at FROM mcp_sighting WHERE server_id = $1 ORDER BY last_seen_at DESC`, [s.server_id]);
  return { ...s, gateway_url: gatewayUrl(s.slug), owner, tech_owner: techOwner, business_unit: bu, tools, agents, approval_request: approval, sightings };
}
