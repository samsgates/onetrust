import { z } from 'zod';
import type { Router } from '../http/app.js';
import { getPool, many, one } from '../db/pool.js';
import { badRequest, notFound } from '../lib/errors.js';
import { canonicalJson } from '../lib/canonical.js';
import { requestApproval, getApproval } from '../services/approvals.js';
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
export function internalRoutes(r: Router) {
  // The tenant table has no row-level security: it is the tenant registry.
  r.route('GET', '/internal/tenants', null, async () => ({
    items: (await getPool().query(`SELECT tenant_id, slug, region FROM tenant WHERE status = 'active' ORDER BY slug`)).rows
  }));

  // Latest signed bundle. The payload is the exact signed byte string; gateways verify before parsing.
  r.route('GET', '/internal/bundle', null, async (ctx) => {
    const q = ctx.query(z.object({ since: z.coerce.number().int().min(0).default(0) }));
    return ctx.tx(async (db) => {
      let b = await one(db, `SELECT revision, manifest, sha256, signature, key_id, created_at FROM policy_bundle ORDER BY revision DESC LIMIT 1`);
      if (!b) { await buildBundle(db, ctx.tenantId); b = await one(db, `SELECT revision, manifest, sha256, signature, key_id, created_at FROM policy_bundle ORDER BY revision DESC LIMIT 1`); }
      if (Number(b.revision) <= q.since) { ctx.reply.code(204); return undefined; }
      return { revision: Number(b.revision), sha256: b.sha256, signature: b.signature, key_id: b.key_id, built_at: b.created_at, payload: canonicalJson(b.manifest) };
    });
  });
  r.route('GET', '/internal/signing-key', null, async () => ({ key_id: signer().keyId, public_key_pem: signer().publicKeyPem }));

  // Directory for telemetry attribution: links, key prefixes, sub-agent members, sampling, content capture, model prices.
  r.route('GET', '/internal/directory', null, async (ctx) => ctx.tx(async (db) => ({
    tenant_id: ctx.tenantId,
    agents: await many(db, `SELECT a.agent_id, a.slug, a.name, a.platform, a.lifecycle_state, a.sampling_rate, a.content_capture, a.content_retention_days, a.current_version_id,
        coalesce((SELECT jsonb_agg(jsonb_build_object('platform', pl.platform, 'platform_agent_id', pl.platform_agent_id, 'identity_id', pl.identity_id, 'fingerprint', pl.endpoint_fingerprint)) FROM platform_link pl WHERE pl.agent_id = a.agent_id), '[]') AS links,
        coalesce((SELECT jsonb_agg(jsonb_build_object('prefix', k.prefix, 'sha256', k.key_hash)) FROM agent_key k WHERE k.agent_id = a.agent_id AND k.revoked_at IS NULL AND k.expires_at > now()), '[]') AS keys,
        coalesce((SELECT jsonb_agg(m.member_agent_id) FROM agent_member m WHERE m.parent_agent_id = a.agent_id), '[]') AS members
      FROM agent a WHERE a.lifecycle_state <> 'Retired'`),
    models: await many(db, `SELECT provider, name, input_price_per_1k, output_price_per_1k, currency FROM model`)
  })));

  // Ingest reports first and last runs; a first production run moves Approved agents to Active.
  r.route('POST', '/internal/agents/seen', null, async (ctx) => {
    const b = ctx.body(z.object({ items: z.array(z.object({ agent_id: z.string().uuid(), last_run_at: z.string().datetime({ offset: true }), environment: z.string().optional() })).max(10000) }));
    return ctx.tx(async (db) => {
      let activated = 0;
      for (const it of b.items) {
        const a = await one(db, `UPDATE agent SET last_run_at = greatest(coalesce(last_run_at, $2::timestamptz), $2::timestamptz), first_run_at = coalesce(first_run_at, $2::timestamptz), orphaned_at = NULL
          WHERE agent_id = $1 RETURNING lifecycle_state`, [it.agent_id, it.last_run_at]);
        if (a?.lifecycle_state === 'Approved' && (!it.environment || /^prod/i.test(it.environment))) {
          await transitionAgent(db, ctx.tenantId, it.agent_id, { event: 'first_production_run', reason: 'first production run observed in telemetry', actor: { type: 'system', id: 'ingest' }, actorRoles: [] });
          activated++;
        }
      }
      return { updated: b.items.length, activated };
    });
  });

  // Inline approval holds (section 7.3): the gateway holds the call and polls the decision.
  r.route('POST', '/internal/holds', null, async (ctx) => {
    const b = ctx.body(z.object({ decision_id: z.string().min(8), agent_id: z.string().uuid(), title: z.string().max(300), summary: z.string().max(4000), timeout_seconds: z.number().int().min(10).max(86400), approver_role: z.string().optional(), approval_channel: z.string().optional() }));
    return ctx.tx(async (db) => {
      const existing = await one(db, `SELECT request_id, status FROM approval_request WHERE subject_type = 'gateway_hold' AND subject_id = $1`, [b.decision_id]);
      if (existing) return existing;
      const agent = await one(db, `SELECT a.name, u.user_id AS owner_user FROM agent a LEFT JOIN app_user u ON u.person_id = a.owner_id WHERE a.agent_id = $1`, [b.agent_id]);
      if (!agent) throw notFound('Agent');
      const req = await requestApproval(db, ctx.tenantId, {
        subjectType: 'gateway_hold', subjectId: b.decision_id, agentId: b.agent_id, title: `${agent.name}: ${b.title}`, mode: 'parallel',
        steps: [{ role: b.approver_role ?? 'agent_owner', userId: agent.owner_user ?? undefined }], requestedBy: `agent:${b.agent_id}`,
        context: { summary: b.summary, approval_channel: b.approval_channel ?? null }, dueAt: new Date(Date.now() + b.timeout_seconds * 1000), onTimeout: 'deny'
      });
      return { request_id: req.request_id, status: req.status };
    });
  }, { status: 201 });
  r.route('GET', '/internal/holds/:id', null, async (ctx) => ctx.tx(async (db) => {
    const a = await getApproval(db, ctx.params.id);
    // Expire on read as well as in the worker so a hold never outlives its timeout.
    if (a.status === 'pending' && a.due_at && new Date(a.due_at) < new Date()) {
      await db.query(`UPDATE approval_request SET status = 'expired', decided_at = now() WHERE request_id = $1 AND status = 'pending'`, [a.request_id]);
      return { request_id: a.request_id, status: 'expired' };
    }
    return { request_id: a.request_id, status: a.status, decided_by: a.steps.find((s: any) => s.decision !== 'pending')?.decided_by ?? null };
  }));

  // Gateway-side events that need control-plane follow-up (cost cap routing, throttling, violations).
  r.route('POST', '/internal/gateway/events', null, async (ctx) => {
    const b = ctx.body(z.object({ events: z.array(z.object({ type: z.enum(['cost_cap_route', 'cost_cap_throttle', 'policy_violation', 'unknown_agent', 'bundle_stale']), agent_id: z.string().uuid().nullable().optional(),
      detail: z.record(z.string(), z.unknown()).default({}) })).max(1000) }));
    return ctx.tx(async (db) => {
      for (const e of b.events) {
        const name = e.agent_id ? (await one(db, `SELECT name FROM agent WHERE agent_id = $1`, [e.agent_id]))?.name ?? 'Agent' : 'Gateway';
        const month = new Date().toISOString().slice(0, 7);
        if (e.type === 'cost_cap_route') await raiseFinding(db, ctx.tenantId, { agent_id: e.agent_id ?? null, type: 'over_cap_80', severity: 'medium', title: `${name} reached 90 % of its cost cap; calls now route to the fallback model`, detail: `Month-to-date ${e.detail.cost_mtd ?? '?'} of ${e.detail.cap ?? '?'}.`, metrics: e.detail, dedupe: `over_cap_80:${e.agent_id}:${month}` });
        else if (e.type === 'cost_cap_throttle') await raiseFinding(db, ctx.tenantId, { agent_id: e.agent_id ?? null, type: 'over_cap_100', severity: 'high', title: `${name} hit its cost cap; calls are throttled`, detail: `Month-to-date ${e.detail.cost_mtd ?? '?'} of ${e.detail.cap ?? '?'}.`, metrics: e.detail, dedupe: `over_cap_100:${e.agent_id}:${month}` });
        else if (e.type === 'policy_violation') await emit(db, ctx.tenantId, 'policy.violation', `agents/${e.agent_id}`, { agent_id: e.agent_id, ...e.detail });
        else if (e.type === 'bundle_stale') await raiseFinding(db, ctx.tenantId, { agent_id: null, type: 'connector', severity: 'critical', title: 'A gateway is running on a stale policy bundle', detail: JSON.stringify(e.detail).slice(0, 500), dedupe: `bundle_stale:${String(e.detail.gateway ?? '')}` });
        else if (e.type === 'unknown_agent') await emit(db, ctx.tenantId, 'guardrail.blocked', 'gateway', { reason: 'unknown agent', ...e.detail });
      }
      return { accepted: b.events.length };
    });
  });

  // MCP governance: servers and tools the gateway saw in use that the registry does not know
  // (rate limited per server and tool by the gateway), and tool catalogues it relayed from tools/list.
  r.route('POST', '/internal/mcp/sightings', null, async (ctx) => {
    const b = ctx.body(z.object({ items: z.array(z.object({
      server: z.string().min(1).max(200), endpoint: z.string().max(2000).nullable().optional(), agent_id: z.string().uuid().nullable().optional(),
      tool: z.string().max(128).nullable().optional(), calls: z.number().int().min(0).max(1e9).optional()
    })).max(1000) }));
    return ctx.tx((db) => recordSightings(db, ctx.tenantId, b.items.map((x) => ({ ...x, source: 'gateway' as const }))));
  }, { status: 202 });
  r.route('POST', '/internal/mcp/tools-seen', null, async (ctx) => {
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
    const b = ctx.body(z.object({ agent_id: z.string().uuid(), decision_id: z.string(), decision: z.string(), policy: z.string().optional(), reason: z.string().optional() }));
    if (!['deny', 'redact', 'require_approval', 'throttle'].includes(b.decision)) throw badRequest('Only blocking decisions are relayed');
    return ctx.tx(async (db) => { await emit(db, ctx.tenantId, 'guardrail.blocked', `agents/${b.agent_id}`, b); return { ok: true }; });
  }, { status: 202 });
}
