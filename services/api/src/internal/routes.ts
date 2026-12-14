import { z } from 'zod';
import type { Router } from '../http/app.js';
import { getPool, many, one } from '../db/pool.js';
import { badRequest, notFound } from '../lib/errors.js';
import { isUuid } from '../lib/uuid.js';
import { ROLES } from '../auth/rbac.js';
import { canonicalJson } from '../lib/canonical.js';
import { FieldCipher } from '../lib/crypto.js';
import { finalize, requestApproval, getApproval } from '../services/approvals.js';
import { buildBundle } from '../domain/governance/bundles.js';
import { raiseFinding } from '../domain/change/findings.js';
import { transitionAgent } from '../domain/registry/service.js';
import { signer } from '../services/signing.js';
import { emit } from '../services/outbox.js';
import { recordSightings, recordToolsSeen } from '../domain/mcp/service.js';

/**
 * Service-to-service API for the gateway and the ingest service. Authenticated with the
 * internal service token (never exposed through the public ingress) plus x-tenant-id.
 */
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
function requireTenantHeader(tenantId: string): void {
  if (!isUuid(tenantId) || tenantId === NIL_UUID) throw badRequest('Valid x-tenant-id header is required');
}

export function internalRoutes(r: Router) {
  // The tenant table has no row-level security: it is the tenant registry.
  r.route('GET', '/internal/tenants', null, async () => ({
    items: (await getPool().query(`SELECT tenant_id, slug, region FROM tenant WHERE status = 'active' ORDER BY slug`)).rows
  }));

  // Latest signed bundle. The payload is the exact signed byte string; gateways verify before parsing.
  r.route('GET', '/internal/bundle', null, async (ctx) => {
    requireTenantHeader(ctx.tenantId);
    const q = ctx.query(z.object({ since: z.coerce.number().int().min(0).default(0) }));
    return ctx.tx(async (db) => {
      let b = await one(db, `SELECT revision, manifest, payload_text, sha256, signature, key_id, created_at FROM policy_bundle ORDER BY revision DESC LIMIT 1`);
      if (!b) { await buildBundle(db, ctx.tenantId); b = await one(db, `SELECT revision, manifest, payload_text, sha256, signature, key_id, created_at FROM policy_bundle ORDER BY revision DESC LIMIT 1`); }
      if (Number(b.revision) <= q.since) { ctx.reply.code(204); return undefined; }
      return { revision: Number(b.revision), sha256: b.sha256, signature: b.signature, key_id: b.key_id, built_at: b.created_at, payload: b.payload_text ?? canonicalJson(b.manifest) };
    });
  });
  r.route('GET', '/internal/signing-key', null, async () => ({ key_id: signer().keyId, public_key_pem: signer().publicKeyPem }));

  // Directory for telemetry attribution: links, key prefixes, sub-agent members, sampling, content capture, model prices.
  r.route('GET', '/internal/directory', null, async (ctx) => {
    requireTenantHeader(ctx.tenantId);
    return ctx.tx(async (db) => ({
      tenant_id: ctx.tenantId,
      agents: await many(db, `WITH links AS (
          SELECT agent_id, jsonb_agg(jsonb_build_object('platform', platform, 'platform_agent_id', platform_agent_id, 'identity_id', identity_id, 'fingerprint', endpoint_fingerprint)) AS items
          FROM platform_link GROUP BY agent_id
        ), keys AS (
          SELECT agent_id, jsonb_agg(jsonb_build_object('prefix', prefix, 'sha256', key_hash)) AS items
          FROM agent_key WHERE revoked_at IS NULL AND expires_at > now() GROUP BY agent_id
        ), members AS (
          SELECT parent_agent_id AS agent_id, jsonb_agg(member_agent_id) AS items
          FROM agent_member GROUP BY parent_agent_id
        )
        SELECT a.agent_id, a.slug, a.name, a.platform, a.lifecycle_state, a.sampling_rate, a.content_capture, a.content_retention_days, a.current_version_id,
          coalesce(l.items, '[]') AS links, coalesce(k.items, '[]') AS keys, coalesce(m.items, '[]') AS members
        FROM agent a
        LEFT JOIN links l ON l.agent_id = a.agent_id
        LEFT JOIN keys k ON k.agent_id = a.agent_id
        LEFT JOIN members m ON m.agent_id = a.agent_id
        WHERE a.lifecycle_state <> 'Retired'`),
      models: await many(db, `SELECT provider, name, input_price_per_1k, output_price_per_1k, currency FROM model`)
    }));
  });

  // Ingest reports first and last runs; a first production run moves Approved agents to Active.
  r.route('POST', '/internal/agents/seen', null, async (ctx) => {
    requireTenantHeader(ctx.tenantId);
    const b = ctx.body(z.object({ items: z.array(z.object({ agent_id: z.string().uuid(), last_run_at: z.string().datetime({ offset: true }), environment: z.string().optional() })).max(10000) }));
    if (b.items.length === 0) return { updated: 0, activated: 0 };
    return ctx.tx(async (db) => {
      // Collapse duplicate agent_ids in the batch to the latest timestamp and batch-update in one query.
      const byAgent = new Map<string, { last_run_at: string; isProd: boolean }>();
      for (const it of b.items) {
        const isProd = !it.environment || /^prod/i.test(it.environment);
        const cur = byAgent.get(it.agent_id);
        if (!cur || it.last_run_at > cur.last_run_at) byAgent.set(it.agent_id, { last_run_at: it.last_run_at, isProd: (cur?.isProd ?? false) || isProd });
        else if (isProd) cur.isProd = true;
      }
      const ids = [...byAgent.keys()];
      const times = ids.map((id) => byAgent.get(id)!.last_run_at);
      const updated = await many(db,
        `UPDATE agent a
         SET last_run_at = greatest(coalesce(a.last_run_at, v.ts), v.ts),
             first_run_at = coalesce(a.first_run_at, v.ts),
             orphaned_at = NULL
         FROM unnest($1::uuid[], $2::timestamptz[]) AS v(agent_id, ts)
         WHERE a.agent_id = v.agent_id
         RETURNING a.agent_id, a.lifecycle_state`,
        [ids, times]);
      let activated = 0;
      for (const a of updated) {
        if (a.lifecycle_state === 'Approved' && byAgent.get(a.agent_id)?.isProd) {
          await transitionAgent(db, ctx.tenantId, a.agent_id, { event: 'first_production_run', reason: 'first production run observed in telemetry', actor: { type: 'system', id: 'ingest' }, actorRoles: [] });
          activated++;
        }
      }
      return { updated: updated.length, activated };
    });
  });

  // Inline approval holds (section 7.3): the gateway holds the call and polls the decision.
  r.route('POST', '/internal/holds', null, async (ctx) => {
    requireTenantHeader(ctx.tenantId);
    const b = ctx.body(z.object({ decision_id: z.string().min(8).max(128), agent_id: z.string().uuid(), title: z.string().max(300), summary: z.string().max(4000), timeout_seconds: z.number().int().min(10).max(86400), approver_role: z.enum(ROLES).optional(), approval_channel: z.string().max(200).optional() }));
    return ctx.tx(async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(727202, hashtext($1 || ':' || $2))", [ctx.tenantId, b.decision_id]);
      const existing = await one(db, `SELECT request_id, status FROM approval_request WHERE subject_type = 'gateway_hold' AND subject_id = $1`, [b.decision_id]);
      if (existing) return existing;
      const agent = await one(db, `SELECT a.name, u.user_id AS owner_user FROM agent a LEFT JOIN app_user u ON u.person_id = a.owner_id AND u.status = 'active' WHERE a.agent_id = $1`, [b.agent_id]);
      if (!agent) throw notFound('Agent');
      const req = await requestApproval(db, ctx.tenantId, {
        subjectType: 'gateway_hold', subjectId: b.decision_id, agentId: b.agent_id, title: `${agent.name}: ${b.title}`, mode: 'parallel',
        steps: [{ role: b.approver_role ?? 'agent_owner', userId: agent.owner_user ?? undefined }], requestedBy: `agent:${b.agent_id}`,
        context: { summary: b.summary, approval_channel: b.approval_channel ?? null }, dueAt: new Date(Date.now() + b.timeout_seconds * 1000), onTimeout: 'deny'
      });
      return { request_id: req.request_id, status: req.status };
    });
  }, { status: 201 });
  r.route('GET', '/internal/holds/:id', null, async (ctx) => {
    requireTenantHeader(ctx.tenantId);
    if (!isUuid(ctx.params.id)) throw badRequest('Hold id must be a valid UUID');
    return ctx.tx(async (db) => {
      const a = await getApproval(db, ctx.params.id);
      if (a.subject_type !== 'gateway_hold') throw notFound('Approval hold');
      // Expire on read via finalize() so pending steps are skipped and approval.decided is emitted.
      if (a.status === 'pending' && a.due_at && new Date(a.due_at) < new Date()) {
        await finalize(db, ctx.tenantId, a.request_id, 'expired', { type: 'system', id: 'hold-timeout' });
        return { request_id: a.request_id, status: 'expired', decided_by: null };
      }
      return { request_id: a.request_id, status: a.status, decided_by: a.steps.find((s: any) => s.decision !== 'pending')?.decided_by ?? null };
    });
  });

  // Gateway-side events that need control-plane follow-up (cost cap routing, throttling, violations).
  r.route('POST', '/internal/gateway/events', null, async (ctx) => {
    requireTenantHeader(ctx.tenantId);
    const b = ctx.body(z.object({ events: z.array(z.object({ type: z.enum(['cost_cap_route', 'cost_cap_throttle', 'policy_violation', 'unknown_agent', 'bundle_stale']), agent_id: z.string().uuid().nullable().optional(),
      detail: z.record(z.string(), z.unknown()).default({}) })).max(1000) }));
    return ctx.tx(async (db) => {
      const agentIds = [...new Set(b.events.map((e) => e.agent_id).filter((id): id is string => !!id))];
      const names = new Map<string, string>();
      if (agentIds.length) {
        for (const row of await many(db, `SELECT agent_id, name FROM agent WHERE agent_id = ANY($1::uuid[])`, [agentIds])) names.set(row.agent_id, row.name);
      }
      const month = new Date().toISOString().slice(0, 7);
      for (const e of b.events) {
        const aid = e.agent_id ?? null;
        const name = aid ? (names.get(aid) ?? 'Agent') : 'Gateway';
        const dedupeTarget = aid ?? 'gateway';
        if (e.type === 'cost_cap_route') await raiseFinding(db, ctx.tenantId, { agent_id: aid, type: 'over_cap_80', severity: 'medium', title: `${name} reached 90 % of its cost cap; calls now route to the fallback model`, detail: `Month-to-date ${e.detail.cost_mtd ?? '?'} of ${e.detail.cap ?? '?'}.`, metrics: e.detail, dedupe: `over_cap_80:${dedupeTarget}:${month}` });
        else if (e.type === 'cost_cap_throttle') await raiseFinding(db, ctx.tenantId, { agent_id: aid, type: 'over_cap_100', severity: 'high', title: `${name} hit its cost cap; calls are throttled`, detail: `Month-to-date ${e.detail.cost_mtd ?? '?'} of ${e.detail.cap ?? '?'}.`, metrics: e.detail, dedupe: `over_cap_100:${dedupeTarget}:${month}` });
        else if (e.type === 'policy_violation') await emit(db, ctx.tenantId, 'policy.violation', aid ? `agents/${aid}` : 'gateway', { agent_id: aid, ...e.detail });
        else if (e.type === 'bundle_stale') await raiseFinding(db, ctx.tenantId, { agent_id: null, type: 'connector', severity: 'critical', title: 'A gateway is running on a stale policy bundle', detail: JSON.stringify(e.detail).slice(0, 500), dedupe: `bundle_stale:${String(e.detail.gateway ?? '')}` });
        else if (e.type === 'unknown_agent') await emit(db, ctx.tenantId, 'guardrail.blocked', 'gateway', { reason: 'unknown agent', ...e.detail });
      }
      return { accepted: b.events.length };
    });
  });

  // MCP governance: servers and tools the gateway saw in use that the registry does not know
  // (rate limited per server and tool by the gateway), and tool catalogues it relayed from tools/list.
  r.route('POST', '/internal/mcp/sightings', null, async (ctx) => {
    requireTenantHeader(ctx.tenantId);
    const b = ctx.body(z.object({ items: z.array(z.object({
      server: z.string().min(1).max(200), endpoint: z.string().max(2000).nullable().optional(), agent_id: z.string().uuid().nullable().optional(),
      tool: z.string().max(128).nullable().optional(), calls: z.number().int().min(0).max(1e9).optional()
    })).max(1000) }));
    return ctx.tx((db) => recordSightings(db, ctx.tenantId, b.items.map((x) => ({ ...x, source: 'gateway' as const }))));
  }, { status: 202 });
  r.route('POST', '/internal/mcp/tools-seen', null, async (ctx) => {
    requireTenantHeader(ctx.tenantId);
    const b = ctx.body(z.object({ server: z.string().min(1).max(63), tools: z.array(z.object({
      name: z.string().min(1).max(128), description: z.string().max(20000).optional(), input_schema: z.record(z.string(), z.unknown()).nullable().optional(),
      annotations: z.record(z.string(), z.unknown()).optional(), sha256: z.string().regex(/^[0-9a-f]{64}$/)
    })).max(1000) }));
    const out = await ctx.tx((db) => recordToolsSeen(db, ctx.tenantId, b.server, b.tools));
    if (!out) throw notFound('MCP server');
    return out;
  }, { status: 202 });

  // Guardrail block events for webhooks (sampled by the gateway to avoid floods).
  r.route('POST', '/internal/gateway/blocked', null, async (ctx) => {
    requireTenantHeader(ctx.tenantId);
    const b = ctx.body(z.object({ agent_id: z.string().uuid(), decision_id: z.string(), decision: z.string(), policy: z.string().optional(), reason: z.string().optional() }));
    if (!['deny', 'redact', 'require_approval', 'throttle'].includes(b.decision)) throw badRequest('Only blocking decisions are relayed');
    return ctx.tx(async (db) => { await emit(db, ctx.tenantId, 'guardrail.blocked', `agents/${b.agent_id}`, b); return { ok: true }; });
  }, { status: 202 });

  // Tenant-configured encrypted model API keys, decrypted over the internal cluster network for the gateway.
  r.route('GET', '/internal/provider-credentials', null, async (ctx) => {
    requireTenantHeader(ctx.tenantId);
    ctx.reply.header('cache-control', 'no-store');
    const cipher = FieldCipher.fromConfig();
    return ctx.tx(async (db) => {
      const rows = await many(db, `
        SELECT provider, upstream_name, api_key_enc, style, base_url, region, auth_header, updated_at
          FROM tenant_provider_key
         WHERE enabled = true
         ORDER BY upstream_name`);
      const items = rows.map((row) => ({
        provider: row.provider,
        upstream_name: row.upstream_name,
        api_key: cipher.decrypt(row.api_key_enc, `provider_key:${ctx.tenantId}:${row.upstream_name}`),
        style: row.style,
        base_url: row.base_url,
        region: row.region,
        auth_header: row.auth_header,
        updated_at: row.updated_at
      }));
      return { items };
    });
  });
}
