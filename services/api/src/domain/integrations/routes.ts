import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { many, one } from '../../db/pool.js';
import { badRequest, forbidden, notFound } from '../../lib/errors.js';
import { assertSafeOutboundUrlSync } from '../../lib/outbound.js';
import { isUuid } from '../../lib/uuid.js';
import { hasRole } from '../../auth/rbac.js';
import { enqueue } from '../../services/jobs.js';
import { ADAPTERS, adapterFor } from './adapters/catalogue.js';
import { connectorHealth, getConnector, runConnector } from './service.js';

const credRef = z.string().regex(/^(env|file|vault|azurekv|awssm|gcpsm):\/\/.+$/, 'credential_ref must be a vault or secret reference such as vault://kv/data/servicenow#password; secrets are never stored in configuration');
const secretLike = /(secret|password|token|apikey|api_key|private_key)/i;

const URL_KEYS = new Set(['instance_url', 'base_url', 'dataverse_url', 'export_url', 'url', 'endpoint_url', 'my_domain_url',
  'workspace_url', 'account_url', 'ai_api_url', 'auth_url', 'orchestrator_url', 'identity_url']);

function assertNoSecrets(config: unknown, prefix = 'config'): void {
  if (!config || typeof config !== 'object') return;
  if (Array.isArray(config)) {
    config.forEach((v, i) => assertNoSecrets(v, `${prefix}[${i}]`));
    return;
  }
  for (const [k, v] of Object.entries(config as Record<string, unknown>)) {
    const path = `${prefix}.${k}`;
    if (secretLike.test(k) && typeof v === 'string' && v && !/^(env|file|vault|azurekv|awssm|gcpsm):\/\//.test(v)) {
      throw badRequest(`${path} looks like a secret. Store it in your vault and pass credential_ref instead.`);
    }
    if (URL_KEYS.has(k) && typeof v === 'string' && v.trim()) {
      assertSafeOutboundUrlSync(v.trim());
    }
    if (v && typeof v === 'object') assertNoSecrets(v, path);
  }
}

export function integrationRoutes(r: Router) {
  r.route('GET', '/v1/connectors/catalogue', 'connectors:read', async () => ({
    items: ADAPTERS.map((a) => ({ kind: a.kind, title: a.title, vendor: a.vendor, category: a.category, maturity: a.maturity, functions: a.functions, scopes: a.scopes, config_fields: a.configFields }))
  }));

  r.route('GET', '/v1/connectors', 'connectors:read', async (ctx) => ctx.tx(async (db) => {
    const items = await connectorHealth(db);
    return { items: items.map((c) => ({ ...c, title: adapterFor(c.kind)?.title, functions: adapterFor(c.kind)?.functions ?? [], maturity: adapterFor(c.kind)?.maturity })) };
  }));

  r.route('POST', '/v1/connectors', 'connectors:write', async (ctx) => {
    const b = ctx.body(z.object({ kind: z.string(), name: z.string().min(2).max(100), config: z.record(z.string(), z.unknown()).default({}), credential_ref: credRef.optional(),
      schedule_seconds: z.number().int().min(300).max(7 * 86400).default(21600), pinned_version: z.string().optional() }));
    const a = adapterFor(b.kind);
    if (!a) throw badRequest(`Unknown connector kind ${b.kind}`);
    assertNoSecrets(b.config);
    const missing = a.configFields.filter((f) => f.required && !b.config[f.key]).map((f) => f.key);
    if (missing.length) throw badRequest(`Missing config: ${missing.join(', ')}`);
    return ctx.tx(async (db) => {
      const c = await one(db, `INSERT INTO connector (tenant_id, kind, name, config, credential_ref, scopes, schedule_seconds, pinned_version, status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'not_connected') RETURNING *`, [ctx.tenantId, b.kind, b.name, b.config, b.credential_ref ?? null, a.scopes.read, b.schedule_seconds, b.pinned_version ?? null]);
      await ctx.audit(db, { action: 'connector.created', subjectType: 'connector', subjectId: c.connector_id, payload: { kind: b.kind, name: b.name } });
      return c;
    });
  }, { status: 201 });

  r.route('GET', '/v1/connectors/:id', 'connectors:read', async (ctx) => ctx.tx(async (db) => {
    const c = await getConnector(db, ctx.params.id);
    const runs = await many(db, `SELECT * FROM connector_run WHERE connector_id = $1 ORDER BY started_at DESC LIMIT 50`, [c.connector_id]);
    const mappings = await many(db, `SELECT * FROM field_mapping WHERE connector_id = $1`, [c.connector_id]);
    return { ...c, adapter: adapterFor(c.kind) && { title: adapterFor(c.kind)!.title, functions: adapterFor(c.kind)!.functions, scopes: adapterFor(c.kind)!.scopes }, runs, mappings };
  }));

  r.route('PATCH', '/v1/connectors/:id', 'connectors:write', async (ctx) => {
    if (!isUuid(ctx.params.id)) throw badRequest('Connector id must be a valid UUID');
    const b = ctx.body(z.object({ config: z.record(z.string(), z.unknown()).optional(), credential_ref: credRef.optional(), enabled: z.boolean().optional(), schedule_seconds: z.number().int().min(300).optional(), pinned_version: z.string().nullable().optional() }));
    if (b.config) assertNoSecrets(b.config);
    return ctx.tx(async (db) => {
      const existing = await getConnector(db, ctx.params.id);
      if (b.config) {
        const a = adapterFor(existing.kind);
        const missing = (a?.configFields ?? []).filter((f) => f.required && !b.config![f.key]).map((f) => f.key);
        if (missing.length) throw badRequest(`Missing config: ${missing.join(', ')}`);
      }
      return one(db, `UPDATE connector SET config = coalesce($2, config), credential_ref = coalesce($3, credential_ref), enabled = coalesce($4, enabled),
          schedule_seconds = coalesce($5, schedule_seconds), pinned_version = CASE WHEN $6::boolean THEN $7 ELSE pinned_version END,
          status = CASE WHEN $4 = false THEN 'disabled' WHEN $4 = true AND status = 'disabled' THEN 'not_connected' ELSE status END
        WHERE connector_id = $1 RETURNING *`, [ctx.params.id, b.config ?? null, b.credential_ref ?? null, b.enabled ?? null, b.schedule_seconds ?? null, b.pinned_version !== undefined, b.pinned_version ?? null]);
    });
  });

  // Act scope is opt-in and needs a tenant admin (section 11).
  r.route('POST', '/v1/connectors/:id/act-scope', 'connectors:act_scope', async (ctx) => {
    if (!isUuid(ctx.params.id)) throw badRequest('Connector id must be a valid UUID');
    const b = ctx.body(z.object({ enabled: z.boolean(), reason: z.string().min(5) }));
    if (!hasRole(ctx.p, 'tenant_admin')) throw forbidden('Only a tenant admin can change the act scope');
    return ctx.tx(async (db) => {
      const c = await one(db, `UPDATE connector SET act_enabled = $2, act_approved_by = $3 WHERE connector_id = $1 RETURNING *`, [ctx.params.id, b.enabled, b.enabled ? ctx.p.id : null]);
      if (!c) throw notFound('Connector');
      await ctx.audit(db, { action: b.enabled ? 'connector.act_enabled' : 'connector.act_disabled', subjectType: 'connector', subjectId: ctx.params.id, payload: { reason: b.reason } });
      return c;
    });
  });

  r.route('POST', '/v1/connectors/:id/test', 'connectors:write', async (ctx) => ctx.tx((db) => runConnector(db, ctx.tenantId, ctx.params.id, 'test')));
  r.route('POST', '/v1/connectors/:id/run', 'connectors:write', async (ctx) => {
    const b = ctx.body(z.object({ function: z.enum(['discover', 'cost', 'evidence', 'evaluations']), objects: z.array(z.string()).optional() }));
    return ctx.tx(async (db) => {
      await getConnector(db, ctx.params.id);
      const id = await enqueue(db, ctx.tenantId, 'connector.run', { connector_id: ctx.params.id, function: b.function, objects: b.objects }, { dedupeKey: `conn:${ctx.params.id}:${b.function}` });
      ctx.reply.code(202);
      return { job_id: id };
    });
  });
  r.route('DELETE', '/v1/connectors/:id', 'connectors:write', async (ctx) => ctx.tx(async (db) => {
    const r = await db.query(`UPDATE connector SET enabled = false, status = 'disabled' WHERE connector_id = $1`, [ctx.params.id]);
    if (!r.rowCount) throw notFound('Connector');
    await ctx.audit(db, { action: 'connector.disabled', subjectType: 'connector', subjectId: ctx.params.id });
  }));

  // No-code field mappings (FR-INT-04).
  r.route('PUT', '/v1/connectors/:id/mappings/:object', 'connectors:write', async (ctx) => {
    const b = ctx.body(z.object({ mappings: z.record(z.string(), z.union([z.string().min(1), z.object({ const: z.unknown() })])) }));
    for (const k of ['record_id', 'ts', 'event_type']) if (!(k in b.mappings)) throw badRequest(`Mapping must define ${k}`);
    return ctx.tx(async (db) => {
      await getConnector(db, ctx.params.id);
      return one(db, `INSERT INTO field_mapping (tenant_id, connector_id, object, mappings) VALUES ($1,$2,$3,$4)
        ON CONFLICT (connector_id, object) DO UPDATE SET mappings = EXCLUDED.mappings, updated_at = now() RETURNING *`, [ctx.tenantId, ctx.params.id, ctx.params.object, b.mappings]);
    });
  });
}
