import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { many, one } from '../../db/pool.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { ROLES, type Role, hasRole } from '../../auth/rbac.js';
import { createLocalUser, loadTenantSso } from '../../auth/routes.js';
import { randomToken, sha256, FieldCipher } from '../../lib/crypto.js';
import { escapeLike } from '../../lib/csv.js';
import { assertSafeOutboundUrlSync } from '../../lib/outbound.js';
import { verifyChain } from '../../services/audit.js';
import { EVENT_TYPES } from '../../services/outbox.js';
import { NOTIFICATION_KINDS } from '../../services/notifications.js';
import { enqueue } from '../../services/jobs.js';
import { onApprovalDecided } from '../../services/approvals.js';
import { tenantConfigRoutes } from './tenant-config.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

onApprovalDecided('elevation', async (db, _tenantId, req, actor) => {
  const approvedBy = actor.id && UUID_RE.test(actor.id) ? actor.id : null;
  const approved = req.status === 'approved';
  await db.query(
    `UPDATE elevation
       SET status = $2,
           approved_by = $3,
           expires_at = CASE WHEN $2 = 'active' THEN now() + GREATEST(expires_at - requested_at, interval '1 minute') ELSE expires_at END
     WHERE elevation_id = $1 AND status = 'pending'`,
    [req.subject_id, approved ? 'active' : 'rejected', approvedBy]
  );
});

const roleGrant = z.object({ role: z.enum(ROLES), bu_ids: z.array(z.string().uuid()).nullable().default(null) });

/** Tenant settings with validation; unknown keys are rejected so typos do not silently pass. */
export const tenantSettingsSchema = z.object({
  default_theme: z.enum(['light', 'dark', 'system']).optional(),
  audit_retention_years: z.number().int().min(7).max(30).optional(),
  telemetry_retention_days: z.number().int().min(30).max(400).optional(),
  content_capture_allowed: z.boolean().optional(),
  content_retention_days_max: z.number().int().min(1).max(30).optional(),
  two_person_policy_enforce: z.boolean().optional(),
  platform_cost_monthly: z.number().min(0).optional(),
  confidence: z.object({
    direct: z.number().min(0).max(1),
    holdout: z.number().min(0).max(1),
    baseline: z.number().min(0).max(1),
    declared: z.number().min(0).max(1),
    modelled: z.number().min(0).max(1)
  }).partial().optional(),
  trace_link_templates: z.record(z.string(), z.string().url().regex(/^https?:\/\//, 'must start with http:// or https://')).optional(),
  gateway_hold_timeout_minutes: z.number().int().min(1).max(1440).optional(),
  bundle_staleness_hours: z.number().int().min(1).max(168).optional(),
  // Let agents send their own provider key (x-provider-authorization) when the gateway holds none.
  // Off by default: with it off, agents never hold provider credentials. The gateway must also
  // allow it (PROVIDER_PASSTHROUGH=true).
  gateway_provider_passthrough: z.boolean().optional(),
  // MCP governance at the gateway: enforce (only approved servers and tools; the default), monitor
  // (allow, record and discover), off (registry not consulted).
  mcp_enforcement: z.enum(['enforce', 'monitor', 'off']).optional(),
  // Output shield: built-in gateway checks on agent output, applied before it is released.
  // harmful: harmful content and jailbreaks (hosted moderation model; default enforce).
  // attack_code: XSS and SQL injection (libinjection; default monitor). fail_mode: when the
  // moderation model is unreachable. exempt_agents: ids or slugs of agents that write code or
  // queries by design (attack-code checks skip them).
  output_shield: z.object({
    harmful: z.enum(['enforce', 'monitor', 'off']),
    attack_code: z.enum(['enforce', 'monitor', 'off']),
    fail_mode: z.enum(['open', 'closed']),
    exempt_agents: z.array(z.string().min(1).max(200)).max(500)
  }).partial().optional(),
  recertification_days: z.object({
    tier1: z.number().int().min(1).max(3650),
    tier2: z.number().int().min(1).max(3650),
    tier3: z.number().int().min(1).max(3650),
    tier4: z.number().int().min(1).max(3650)
  }).partial().optional(),
  oidc_default_role: z.enum(ROLES).optional()
}).strict();

export function adminRoutes(r: Router) {
  // Users and roles (FR-ADM-02).
  r.route('GET', '/v1/admin/users', 'admin:users', async (ctx) => {
    const q = ctx.query(z.object({ q: z.string().optional(), role: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(200) }));
    const params: unknown[] = [];
    const where = ['true'];
    if (q.q) where.push(`(u.email ILIKE $${params.push(`%${escapeLike(q.q)}%`)} ESCAPE '\\' OR u.display_name ILIKE $${params.length} ESCAPE '\\')`);
    if (q.role) where.push(`EXISTS (SELECT 1 FROM user_role x WHERE x.user_id = u.user_id AND x.role = $${params.push(q.role)})`);
    return ctx.tx(async (db) => ({ items: await many(db, `SELECT u.user_id, u.email, u.display_name, u.auth_provider, u.status, u.theme, u.is_break_glass, u.last_login_at, u.created_at,
        coalesce(jsonb_agg(jsonb_build_object('role', r.role, 'bu_ids', r.bu_ids)) FILTER (WHERE r.role IS NOT NULL), '[]') AS roles
      FROM app_user u LEFT JOIN user_role r ON r.user_id = u.user_id WHERE ${where.join(' AND ')} GROUP BY u.user_id ORDER BY u.display_name LIMIT ${q.limit}`, params) }));
  });
  r.route('GET', '/v1/admin/roles', 'admin:users', async (ctx) => ctx.tx(async (db) => {
    const counts = await many(db, `SELECT role, count(*)::int AS users, count(*) FILTER (WHERE bu_ids IS NOT NULL)::int AS scoped FROM user_role GROUP BY role`);
    const { ROLE_PERMISSIONS } = await import('../../auth/rbac.js');
    return { items: ROLES.map((role) => ({ role, users: counts.find((c) => c.role === role)?.users ?? 0, scoped: counts.find((c) => c.role === role)?.scoped ?? 0, permissions: ROLE_PERMISSIONS[role] })) };
  }));
  r.route('POST', '/v1/admin/users', 'admin:users', async (ctx) => {
    const b = ctx.body(z.object({ email: z.string().email(), display_name: z.string().min(1), roles: z.array(roleGrant).min(1), password: z.string().min(14).optional(), break_glass: z.boolean().default(false) }));
    return ctx.tx(async (db) => {
      if (b.password) {
        const ssoCfg = await loadTenantSso(db, ctx.tenantId);
        if (!ssoCfg.local_auth_enabled) throw badRequest('Local passwords are disabled for this tenant; users sign in with SSO');
      }
      const u = b.password ? await createLocalUser(db, ctx.tenantId, b.email, b.display_name, b.password, [], b.break_glass)
        : await one(db, `INSERT INTO app_user (tenant_id, email, display_name, auth_provider) VALUES ($1,$2,$3,'oidc') RETURNING *`, [ctx.tenantId, b.email.toLowerCase(), b.display_name]);
      const grantedBy = ctx.p.kind === 'user' ? ctx.p.id : null;
      for (const g of b.roles) await db.query(`INSERT INTO user_role (tenant_id, user_id, role, bu_ids, granted_by) VALUES ($1,$2,$3,$4,$5)`, [ctx.tenantId, u.user_id, g.role, g.bu_ids, grantedBy]);
      await db.query(`INSERT INTO person (tenant_id, email, display_name, directory_id) VALUES ($1,$2,$3,$2) ON CONFLICT (tenant_id, directory_id) DO NOTHING`, [ctx.tenantId, b.email.toLowerCase(), b.display_name]);
      await db.query(`UPDATE app_user SET person_id = (SELECT person_id FROM person WHERE directory_id = $2) WHERE user_id = $1`, [u.user_id, b.email.toLowerCase()]);
      await ctx.audit(db, { action: 'user.created', subjectType: 'user', subjectId: u.user_id, payload: { email: b.email, roles: b.roles } });
      return { user_id: u.user_id, email: u.email, display_name: u.display_name };
    });
  }, { status: 201 });
  r.route('PUT', '/v1/admin/users/:id/roles', 'admin:users', async (ctx) => {
    const b = ctx.body(z.object({ roles: z.array(roleGrant) }));
    if (ctx.params.id === ctx.p.id && !b.roles.some((g) => g.role === 'tenant_admin')) throw conflict('You cannot remove your own tenant admin role');
    return ctx.tx(async (db) => {
      const target = await one(db, `SELECT user_id FROM app_user WHERE user_id = $1`, [ctx.params.id]);
      if (!target) throw notFound('User');
      const before = await many(db, `SELECT role, bu_ids FROM user_role WHERE user_id = $1`, [ctx.params.id]);
      await db.query(`DELETE FROM user_role WHERE user_id = $1`, [ctx.params.id]);
      const grantedBy = ctx.p.kind === 'user' ? ctx.p.id : null;
      for (const g of b.roles) await db.query(`INSERT INTO user_role (tenant_id, user_id, role, bu_ids, granted_by) VALUES ($1,$2,$3,$4,$5)`, [ctx.tenantId, ctx.params.id, g.role, g.bu_ids, grantedBy]);
      const admins = await one(db, `SELECT count(*)::int AS n FROM user_role ur JOIN app_user u ON u.user_id = ur.user_id WHERE ur.role = 'tenant_admin' AND u.status = 'active'`);
      if (!admins.n) throw conflict('At least one active tenant admin is required');
      await ctx.audit(db, { action: 'user.roles_changed', subjectType: 'user', subjectId: ctx.params.id, payload: { before, after: b.roles } });
      return { user_id: ctx.params.id, roles: b.roles };
    });
  });
  r.route('POST', '/v1/admin/users/:id/status', 'admin:users', async (ctx) => {
    const b = ctx.body(z.object({ status: z.enum(['active', 'disabled']) }));
    if (ctx.params.id === ctx.p.id) throw conflict('You cannot change your own status');
    return ctx.tx(async (db) => {
      const u = await one(db, `UPDATE app_user SET status = $2, failed_logins = 0, locked_until = NULL WHERE user_id = $1 RETURNING user_id, status`, [ctx.params.id, b.status]);
      if (!u) throw notFound('User');
      if (b.status === 'disabled') {
        const admins = await one(db, `SELECT count(*)::int AS n FROM user_role ur JOIN app_user u ON u.user_id = ur.user_id WHERE ur.role = 'tenant_admin' AND u.status = 'active'`);
        if (!admins?.n) throw conflict('At least one active tenant admin is required');
        await db.query(`UPDATE refresh_token SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [ctx.params.id]);
      }
      await ctx.audit(db, { action: 'user.status_changed', subjectType: 'user', subjectId: ctx.params.id, payload: { status: b.status } });
      return u;
    });
  });

  // Business units.
  r.route('POST', '/v1/admin/business-units', 'admin:tenant', async (ctx) => {
    const b = ctx.body(z.object({ key: z.string().regex(/^[a-z0-9-]{2,40}$/), name: z.string().min(2), cost_centre: z.string().optional(), parent_bu_id: z.string().uuid().optional(), budget_monthly: z.number().min(0).optional() }));
    return ctx.tx((db) => one(db, `INSERT INTO business_unit (tenant_id, key, name, cost_centre, parent_bu_id, budget_monthly) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [ctx.tenantId, b.key, b.name, b.cost_centre ?? null, b.parent_bu_id ?? null, b.budget_monthly ?? null]));
  }, { status: 201 });
  r.route('PATCH', '/v1/admin/business-units/:id', 'admin:tenant', async (ctx) => {
    const b = ctx.body(z.object({ name: z.string().min(2).optional(), cost_centre: z.string().nullable().optional(), parent_bu_id: z.string().uuid().nullable().optional(), budget_monthly: z.number().min(0).nullable().optional() }));
    return ctx.tx(async (db) => {
      if (b.parent_bu_id && b.parent_bu_id === ctx.params.id) throw badRequest('A business unit cannot be its own parent');
      const sets: string[] = [];
      const params: unknown[] = [ctx.params.id];
      for (const [k, v] of Object.entries(b)) {
        if (v === undefined) continue;
        params.push(v);
        sets.push(`${k} = $${params.length}`);
      }
      if (!sets.length) {
        const cur = await one(db, `SELECT * FROM business_unit WHERE bu_id = $1`, [ctx.params.id]);
        if (!cur) throw notFound('Business unit');
        return cur;
      }
      const bu = await one(db, `UPDATE business_unit SET ${sets.join(', ')} WHERE bu_id = $1 RETURNING *`, params);
      if (!bu) throw notFound('Business unit');
      await ctx.audit(db, { action: 'business_unit.updated', subjectType: 'business_unit', subjectId: bu.bu_id, payload: b });
      return bu;
    });
  });

  // Tenant settings (S17).
  r.route('GET', '/v1/admin/tenant', 'admin:tenant', async (ctx) => ctx.tx((db) => one(db, `SELECT tenant_id, slug, name, region, deployment_mode, kms_key_ref, reporting_currency, oidc_issuer, settings, status FROM tenant WHERE tenant_id = $1`, [ctx.tenantId])));
  r.route('PATCH', '/v1/admin/tenant', 'admin:tenant', async (ctx) => {
    const b = ctx.body(z.object({ name: z.string().min(2).optional(), reporting_currency: z.string().length(3).optional(), kms_key_ref: z.string().optional(), settings: tenantSettingsSchema.optional() }));
    return ctx.tx(async (db) => {
      const before = await one(db, `SELECT settings FROM tenant WHERE tenant_id = $1`, [ctx.tenantId]);
      const curSettings = (before?.settings ?? {}) as Record<string, any>;
      const merged: Record<string, any> = { ...curSettings, ...(b.settings ?? {}) };
      for (const nested of ['confidence', 'recertification_days', 'trace_link_templates', 'output_shield'] as const) {
        if (b.settings?.[nested]) merged[nested] = { ...(curSettings[nested] ?? {}), ...b.settings[nested] };
      }
      const t = await one(db, `UPDATE tenant SET name = coalesce($2, name), reporting_currency = coalesce($3, reporting_currency), kms_key_ref = coalesce($4, kms_key_ref), settings = $5::jsonb WHERE tenant_id = $1
        RETURNING tenant_id, slug, name, reporting_currency, settings`, [ctx.tenantId, b.name ?? null, b.reporting_currency?.toUpperCase() ?? null, b.kms_key_ref ?? null, JSON.stringify(merged)]);
      await ctx.audit(db, { action: 'tenant.settings_changed', subjectType: 'tenant', subjectId: ctx.tenantId, payload: { before: before?.settings, changes: b } });
      // Gateway-facing settings travel in the signed bundle.
      if (b.settings && ['bundle_staleness_hours', 'gateway_hold_timeout_minutes', 'gateway_provider_passthrough', 'mcp_enforcement', 'output_shield'].some((k) => k in b.settings!)) {
        await enqueue(db, ctx.tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${ctx.tenantId}` });
      }
      return t;
    });
  });

  // API clients (client credentials and static keys).
  r.route('GET', '/v1/admin/api-clients', 'admin:clients', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT client_id, name, roles, scopes, bu_ids, last_used_at, expires_at, revoked_at, created_at FROM api_client ORDER BY created_at DESC`) })));
  r.route('POST', '/v1/admin/api-clients', 'admin:clients', async (ctx) => {
    const b = ctx.body(z.object({ name: z.string().min(2), roles: z.array(z.enum(ROLES)).min(1), scopes: z.array(z.enum(['scim', 'api'])).min(1).default(['api']), bu_ids: z.array(z.string().uuid()).nullable().default(null), expires_in_days: z.number().int().min(1).max(730).default(365) }));
    if (b.roles.includes('tenant_admin') && b.scopes.includes('api')) throw badRequest('API clients with api scope cannot hold tenant admin; use a dedicated scim-only client for SCIM provisioning');
    return ctx.tx(async (db) => {
      const clientId = `${ctx.tenantId}.${randomToken(9)}`;
      const secret = randomToken(32);
      await db.query(`INSERT INTO api_client (tenant_id, client_id, name, secret_hash, roles, scopes, bu_ids, created_by, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + make_interval(days => $9))`,
        [ctx.tenantId, clientId, b.name, sha256(secret), b.roles, b.scopes, b.bu_ids, ctx.p.kind === 'user' ? ctx.p.id : null, b.expires_in_days]);
      await ctx.audit(db, { action: 'api_client.created', subjectType: 'api_client', subjectId: clientId, payload: { roles: b.roles, scopes: b.scopes } });
      // The secret is shown once.
      return { client_id: clientId, client_secret: secret, api_key: `sk.${clientId}.${secret}`, note: 'Store the secret now; it cannot be shown again.' };
    });
  }, { status: 201 });
  r.route('DELETE', '/v1/admin/api-clients/:id', 'admin:clients', async (ctx) => ctx.tx(async (db) => {
    const res = await db.query(`UPDATE api_client SET revoked_at = now() WHERE client_id = $1 AND revoked_at IS NULL`, [ctx.params.id]);
    if (!res.rowCount) throw notFound('API client');
    await ctx.audit(db, { action: 'api_client.revoked', subjectType: 'api_client', subjectId: ctx.params.id });
  }));

  // Webhooks (section 9.6): HMAC-SHA256 over timestamp + body, retries for 24 hours, delivery log.
  r.route('GET', '/v1/admin/webhooks', 'admin:webhooks', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT s.sub_id, s.name, s.url, s.event_types, s.active, s.created_at,
      (SELECT count(*) FILTER (WHERE status = 'delivered') FROM webhook_delivery d WHERE d.sub_id = s.sub_id AND d.created_at > now() - interval '24 hours')::int AS delivered_24h,
      (SELECT count(*) FILTER (WHERE status IN ('failed','abandoned')) FROM webhook_delivery d WHERE d.sub_id = s.sub_id AND d.created_at > now() - interval '24 hours')::int AS failed_24h
    FROM webhook_subscription s ORDER BY s.created_at`) })));
  r.route('POST', '/v1/admin/webhooks', 'admin:webhooks', async (ctx) => {
    const b = ctx.body(z.object({ name: z.string().min(2), url: z.string().url().startsWith('https://'), event_types: z.array(z.enum(EVENT_TYPES)).min(1) }));
    assertSafeOutboundUrlSync(b.url, { requireHttps: true });
    return ctx.tx(async (db) => {
      const secret = `whsec_${randomToken(24)}`;
      const s = await one(db, `INSERT INTO webhook_subscription (tenant_id, name, url, secret_encrypted, event_types, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING sub_id, name, url, event_types`,
        [ctx.tenantId, b.name, b.url, FieldCipher.fromConfig().encrypt(secret), b.event_types, ctx.p.kind === 'user' ? ctx.p.id : null]);
      return { ...s, signing_secret: secret, note: 'Verify the X-Signature header: hex HMAC-SHA256 of "<X-Timestamp>.<body>". The secret is shown once.' };
    });
  }, { status: 201 });
  r.route('DELETE', '/v1/admin/webhooks/:id', 'admin:webhooks', async (ctx) => ctx.tx(async (db) => {
    const res = await db.query(`UPDATE webhook_subscription SET active = false WHERE sub_id = $1 AND active = true`, [ctx.params.id]);
    if (!res.rowCount) throw notFound('Webhook subscription');
    await ctx.audit(db, { action: 'webhook.disabled', subjectType: 'webhook_subscription', subjectId: ctx.params.id });
  }));
  r.route('GET', '/v1/admin/webhooks/:id/deliveries', 'admin:webhooks', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT * FROM webhook_delivery WHERE sub_id = $1 ORDER BY created_at DESC LIMIT 200`, [ctx.params.id]) })));
  r.route('POST', '/v1/admin/webhooks/:id/test', 'admin:webhooks', async (ctx) => ctx.tx(async (db) => {
    const sub = await one(db, `SELECT sub_id FROM webhook_subscription WHERE sub_id = $1 AND active = true`, [ctx.params.id]);
    if (!sub) throw notFound('Active webhook subscription');
    const ev = await one(db, `INSERT INTO outbox_event (tenant_id, type, subject, data) VALUES ($1,'agent.updated','webhooks/test',$2) RETURNING event_id`, [ctx.tenantId, { test: true }]);
    await db.query(`INSERT INTO webhook_delivery (tenant_id, sub_id, event_id, event_type) VALUES ($1,$2,$3,'agent.updated')`, [ctx.tenantId, sub.sub_id, ev.event_id]);
    await db.query(`UPDATE outbox_event SET dispatched_at = now() WHERE event_id = $1`, [ev.event_id]);
    return { event_id: ev.event_id };
  }), { status: 202 });

  // Notification channels: Teams and Slack incoming webhooks (secret refs), email.
  r.route('GET', '/v1/admin/channels', 'admin:tenant', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT * FROM notification_channel ORDER BY name`) })));
  r.route('POST', '/v1/admin/channels', 'admin:tenant', async (ctx) => {
    const b = ctx.body(z.object({ kind: z.enum(['teams', 'slack', 'email']), name: z.string().min(2), target_ref: z.string().min(3), event_kinds: z.array(z.enum(NOTIFICATION_KINDS)).min(1).default(['approval', 'breach', 'finding']) }));
    if (b.kind !== 'email' && !/^(env|file|vault|azurekv|awssm|gcpsm):\/\//.test(b.target_ref)) throw badRequest('Teams and Slack webhook URLs are secrets; pass a secret reference such as vault://kv/data/teams#url');
    if (b.kind === 'email' && !z.string().email().safeParse(b.target_ref).success) throw badRequest('target_ref must be an email address');
    return ctx.tx((db) => one(db, `INSERT INTO notification_channel (tenant_id, kind, name, target_ref, event_kinds) VALUES ($1,$2,$3,$4,$5) RETURNING *`, [ctx.tenantId, b.kind, b.name, b.target_ref, b.event_kinds]));
  }, { status: 201 });
  r.route('DELETE', '/v1/admin/channels/:id', 'admin:tenant', async (ctx) => ctx.tx(async (db) => {
    const res = await db.query(`UPDATE notification_channel SET active = false WHERE channel_id = $1 AND active = true`, [ctx.params.id]);
    if (!res.rowCount) throw notFound('Notification channel');
    await ctx.audit(db, { action: 'channel.disabled', subjectType: 'notification_channel', subjectId: ctx.params.id });
  }));

  // Audit log (FR-ADM-03): query, verify the hash chain, export.
  r.route('GET', '/v1/audit', 'audit:read', async (ctx) => {
    const q = ctx.query(z.object({ actor: z.string().optional(), action: z.string().optional(), subject_type: z.string().optional(), subject_id: z.string().optional(),
      from: z.string().datetime({ offset: true }).optional(), to: z.string().datetime({ offset: true }).optional(), before_seq: z.coerce.number().int().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }));
    const params: unknown[] = [];
    const where = ['true'];
    if (q.actor) where.push(`(actor_id = $${params.push(q.actor)} OR actor_name ILIKE $${params.push(`%${escapeLike(q.actor)}%`)} ESCAPE '\\')`);
    if (q.action) where.push(`action LIKE $${params.push(`${escapeLike(q.action)}%`)} ESCAPE '\\'`);
    if (q.subject_type) where.push(`subject_type = $${params.push(q.subject_type)}`);
    if (q.subject_id) where.push(`subject_id = $${params.push(q.subject_id)}`);
    if (q.from) where.push(`at >= $${params.push(q.from)}`);
    if (q.to) where.push(`at < $${params.push(q.to)}`);
    if (q.before_seq) where.push(`seq < $${params.push(q.before_seq)}`);
    return ctx.tx(async (db) => {
      const rows = await many(db, `SELECT seq, at, actor_type, actor_id, actor_name, action, subject_type, subject_id, payload, ip, trace_id, hash FROM audit_event WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ${q.limit + 1}`, params);
      const hasMore = rows.length > q.limit;
      const items = hasMore ? rows.slice(0, q.limit) : rows;
      return { items, next_before_seq: hasMore ? items[items.length - 1].seq : null };
    });
  });
  r.route('POST', '/v1/audit/verify', 'audit:read', async (ctx) => {
    const b = ctx.body(z.object({ from_seq: z.number().int().min(1).default(1), to_seq: z.number().int().optional() }));
    return ctx.tx(async (db) => {
      const r = await verifyChain(db, ctx.tenantId, b.from_seq, b.to_seq);
      const anchor = await one(db, `SELECT * FROM audit_anchor ORDER BY seq DESC LIMIT 1`);
      return { ...r, latest_anchor: anchor ?? null };
    });
  });
  r.route('GET', '/v1/audit/export', 'audit:read', async (ctx) => {
    const q = ctx.query(z.object({ from_seq: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100000).default(10000) }));
    const rows = await ctx.tx((db) => many(db, `SELECT * FROM audit_event WHERE seq >= $1 ORDER BY seq LIMIT $2`, [q.from_seq, q.limit]));
    ctx.reply.header('content-type', 'application/x-ndjson').header('content-disposition', `attachment; filename="audit-${q.from_seq}.ndjson"`);
    return rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  });

  // Just-in-time elevation for break-glass style privileges, approved by another admin.
  r.route('POST', '/v1/admin/elevations', null, async (ctx) => {
    const b = ctx.body(z.object({ privilege: z.enum(ROLES), reason: z.string().min(10), hours: z.number().int().min(1).max(8).default(2) }));
    if (ctx.p.kind !== 'user') throw forbidden('Only users can request elevation');
    return ctx.tx(async (db) => {
      const e = await one(db, `INSERT INTO elevation (tenant_id, user_id, privilege, reason, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(hours => $5)) RETURNING *`, [ctx.tenantId, ctx.p.id, b.privilege, b.reason, b.hours]);
      const { requestApproval } = await import('../../services/approvals.js');
      await requestApproval(db, ctx.tenantId, { subjectType: 'elevation', subjectId: e.elevation_id, title: `Elevation to ${b.privilege} for ${ctx.p.name}`, steps: [{ role: 'tenant_admin' }], requestedBy: ctx.p.id, context: { summary: b.reason } });
      return e;
    });
  }, { status: 201 });

  tenantConfigRoutes(r);
}

export function isAdmin(p: any) { return hasRole(p, 'tenant_admin'); }
export type { Role };
