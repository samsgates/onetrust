import { z } from 'zod';
import type { Router } from '../../http/app.js';
import type { Db } from '../../db/pool.js';
import { many, one } from '../../db/pool.js';
import { ROLES } from '../../auth/rbac.js';
import { Problem } from '../../lib/errors.js';
import { config } from '../../config.js';

/**
 * SCIM 2.0 provisioning (RFC 7643/7644, FR-ADM-01). Users map to console users and directory
 * persons (deactivation feeds orphan detection). Groups are the nine platform roles: adding a
 * member to group "governance_lead" grants that role.
 */
const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const ERR = 'urn:ietf:params:scim:api:messages:2.0:Error';

const scimError = (status: number, detail: string, scimType?: string) => new Problem(status, 'urn:ietf:params:scim:api:messages:2.0:Error', 'SCIM error', detail, { schemas: [ERR], scimType });

function toScimUser(u: any, base: string) {
  return {
    schemas: [USER], id: u.user_id, externalId: u.external_id ?? undefined, userName: u.email, active: u.status === 'active',
    name: { formatted: u.display_name }, displayName: u.display_name, emails: [{ value: u.email, primary: true, type: 'work' }],
    meta: { resourceType: 'User', created: u.created_at, lastModified: u.updated_at, location: `${base}/Users/${u.user_id}` }
  };
}

const userSchema = z.object({
  userName: z.string().min(3), externalId: z.string().optional(), active: z.boolean().default(true), displayName: z.string().optional(),
  name: z.object({ formatted: z.string().optional(), givenName: z.string().optional(), familyName: z.string().optional() }).optional(),
  emails: z.array(z.object({ value: z.string(), primary: z.boolean().optional() })).optional(),
  'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User': z.object({ department: z.string().optional(), manager: z.object({ value: z.string().optional() }).optional() }).optional()
}).passthrough();

async function upsertPerson(db: Db, tenantId: string, email: string, name: string, active: boolean, dept?: string) {
  const bu = dept ? await one(db, `SELECT bu_id FROM business_unit WHERE key = $1 OR name = $1`, [dept]) : null;
  return one(db, `INSERT INTO person (tenant_id, directory_id, email, display_name, status, bu_id) VALUES ($1,$2,$2,$3,$4,$5)
    ON CONFLICT (tenant_id, directory_id) DO UPDATE SET display_name = EXCLUDED.display_name, status = EXCLUDED.status, bu_id = coalesce(EXCLUDED.bu_id, person.bu_id),
      left_at = CASE WHEN EXCLUDED.status <> 'active' THEN coalesce(person.left_at, now()) ELSE NULL END RETURNING person_id`, [tenantId, email.toLowerCase(), name, active ? 'active' : 'inactive', bu?.bu_id ?? null]);
}

function displayNameOf(b: z.infer<typeof userSchema>) {
  return b.displayName ?? b.name?.formatted ?? ([b.name?.givenName, b.name?.familyName].filter(Boolean).join(' ') || b.userName);
}

function parseFilter(filter?: string): { attr: string; value: string } | null {
  if (!filter) return null;
  const m = /^\s*(userName|externalId|displayName|emails\.value)\s+eq\s+"([^"]*)"\s*$/i.exec(filter);
  if (!m) throw scimError(400, 'Only "eq" filters on userName, externalId, displayName or emails.value are supported', 'invalidFilter');
  return { attr: m[1], value: m[2] };
}

export function scimRoutes(r: Router) {
  const base = (ctx: any) => {
    const pub = config().PUBLIC_BASE_URL?.replace(/\/$/, '');
    return pub ? `${pub}/scim/v2` : `${ctx.req.protocol}://${ctx.req.hostname}/scim/v2`;
  };
  const scimRes = <T>(ctx: any, body: T): T => {
    ctx.reply.header('content-type', 'application/scim+json');
    return body;
  };
  async function assertActiveAdminRemains(db: Db) {
    const admins = await one(db, `SELECT count(*)::int AS n FROM user_role ur JOIN app_user u ON u.user_id = ur.user_id WHERE ur.role = 'tenant_admin' AND u.status = 'active'`);
    if (!admins?.n) throw scimError(409, 'At least one active tenant admin is required');
  }
  r.app.addContentTypeParser('application/scim+json', { parseAs: 'string' }, (_req, body, done) => { try { done(null, JSON.parse(String(body))); } catch (e) { done(e as Error); } });

  r.route('GET', '/scim/v2/ServiceProviderConfig', 'scim:provision', async (ctx) => scimRes(ctx, {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'], patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: 200 }, changePassword: { supported: false }, sort: { supported: false }, etag: { supported: false },
    authenticationSchemes: [{ type: 'oauthbearertoken', name: 'Bearer token', description: 'API key with the scim scope' }]
  }));
  r.route('GET', '/scim/v2/ResourceTypes', 'scim:provision', async (ctx) => scimRes(ctx, { schemas: [LIST], totalResults: 2, Resources: [
    { schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'User', name: 'User', endpoint: '/Users', schema: USER },
    { schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'Group', name: 'Group', endpoint: '/Groups', schema: GROUP }] }));

  r.route('GET', '/scim/v2/Users', 'scim:provision', async (ctx) => {
    const q = ctx.query(z.object({ filter: z.string().optional(), startIndex: z.coerce.number().int().min(1).default(1), count: z.coerce.number().int().min(0).max(200).default(100) }));
    const f = parseFilter(q.filter);
    const col = f ? ({ username: 'lower(email)', externalid: 'external_id', displayname: 'display_name', 'emails.value': 'lower(email)' } as Record<string, string>)[f.attr.toLowerCase()] : null;
    return ctx.tx(async (db) => {
      const params: unknown[] = [];
      const where = col ? `${col} = $${params.push(col.startsWith('lower') ? f!.value.toLowerCase() : f!.value)}` : 'true';
      const total = await one(db, `SELECT count(*)::int AS n FROM app_user WHERE ${where}`, params);
      const rows = await many(db, `SELECT * FROM app_user WHERE ${where} ORDER BY created_at OFFSET ${q.startIndex - 1} LIMIT ${q.count}`, params);
      return scimRes(ctx, { schemas: [LIST], totalResults: total.n, startIndex: q.startIndex, itemsPerPage: rows.length, Resources: rows.map((u) => toScimUser(u, base(ctx))) });
    });
  });
  r.route('GET', '/scim/v2/Users/:id', 'scim:provision', async (ctx) => ctx.tx(async (db) => {
    const u = await one(db, `SELECT * FROM app_user WHERE user_id::text = $1`, [ctx.params.id]);
    if (!u) throw scimError(404, 'User not found');
    return scimRes(ctx, toScimUser(u, base(ctx)));
  }));
  r.route('POST', '/scim/v2/Users', 'scim:provision', async (ctx) => {
    const b = ctx.body(userSchema);
    return ctx.tx(async (db) => {
      const email = (b.emails?.find((e) => e.primary)?.value ?? b.emails?.[0]?.value ?? b.userName).toLowerCase();
      if (await one(db, `SELECT 1 FROM app_user WHERE lower(email) = $1`, [email])) throw scimError(409, 'User already exists', 'uniqueness');
      const name = displayNameOf(b);
      const person = await upsertPerson(db, ctx.tenantId, email, name, b.active, b['urn:ietf:params:scim:schemas:extension:enterprise:2.0:User']?.department);
      const u = await one(db, `INSERT INTO app_user (tenant_id, person_id, email, display_name, auth_provider, external_id, status) VALUES ($1,$2,$3,$4,'scim',$5,$6) RETURNING *`,
        [ctx.tenantId, person.person_id, email, name, b.externalId ?? null, b.active ? 'active' : 'disabled']);
      const def = (await one(db, `SELECT settings->>'oidc_default_role' AS r FROM tenant WHERE tenant_id = $1`, [ctx.tenantId]))?.r ?? 'viewer';
      await db.query(`INSERT INTO user_role (tenant_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [ctx.tenantId, u.user_id, def]);
      await ctx.audit(db, { action: 'scim.user_created', subjectType: 'user', subjectId: u.user_id, payload: { email } });
      return scimRes(ctx, toScimUser(u, base(ctx)));
    });
  }, { status: 201 });

  async function applyActive(db: Db, _tenantId: string, userId: string, active: boolean) {
    const u = await one(db, `UPDATE app_user SET status = $2 WHERE user_id = $1 RETURNING *`, [userId, active ? 'active' : 'disabled']);
    if (!u) throw scimError(404, 'User not found');
    if (!active) await assertActiveAdminRemains(db);
    if (u.person_id) await db.query(`UPDATE person SET status = $2, left_at = CASE WHEN $2 = 'active' THEN NULL ELSE coalesce(left_at, now()) END WHERE person_id = $1`, [u.person_id, active ? 'active' : 'inactive']);
    if (!active) await db.query(`UPDATE refresh_token SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
    return u;
  }

  r.route('PUT', '/scim/v2/Users/:id', 'scim:provision', async (ctx) => {
    const b = ctx.body(userSchema);
    return ctx.tx(async (db) => {
      const name = displayNameOf(b);
      const u0 = await one(db, `UPDATE app_user SET display_name = $2, external_id = coalesce($3, external_id) WHERE user_id::text = $1 RETURNING *`, [ctx.params.id, name, b.externalId ?? null]);
      if (!u0) throw scimError(404, 'User not found');
      if (u0.person_id) await db.query(`UPDATE person SET display_name = $2 WHERE person_id = $1`, [u0.person_id, name]);
      const u = await applyActive(db, ctx.tenantId, u0.user_id, b.active);
      return scimRes(ctx, toScimUser(u, base(ctx)));
    });
  });
  r.route('PATCH', '/scim/v2/Users/:id', 'scim:provision', async (ctx) => {
    const b = ctx.body(z.object({ schemas: z.array(z.string()).optional(), Operations: z.array(z.object({ op: z.string(), path: z.string().optional(), value: z.unknown() })) }));
    return ctx.tx(async (db) => {
      let u = await one(db, `SELECT * FROM app_user WHERE user_id::text = $1`, [ctx.params.id]);
      if (!u) throw scimError(404, 'User not found');
      for (const op of b.Operations) {
        const kind = op.op.toLowerCase();
        if (kind !== 'replace' && kind !== 'add') continue;
        const values: Record<string, unknown> = op.path ? { [op.path]: op.value } : (op.value && typeof op.value === 'object' ? (op.value as Record<string, unknown>) : {});
        for (const [k, v] of Object.entries(values)) {
          if (k === 'active') u = await applyActive(db, ctx.tenantId, u.user_id, v === true || v === 'true' || v === 'True');
          else if (k === 'displayName' || k === 'name.formatted') {
            u = await one(db, `UPDATE app_user SET display_name = $2 WHERE user_id = $1 RETURNING *`, [u.user_id, String(v)]);
            if (u.person_id) await db.query(`UPDATE person SET display_name = $2 WHERE person_id = $1`, [u.person_id, String(v)]);
          }
          else if (k === 'externalId') { u = await one(db, `UPDATE app_user SET external_id = $2 WHERE user_id = $1 RETURNING *`, [u.user_id, String(v)]); }
        }
      }
      return scimRes(ctx, toScimUser(u, base(ctx)));
    });
  });
  r.route('DELETE', '/scim/v2/Users/:id', 'scim:provision', async (ctx) => ctx.tx(async (db) => {
    // Users are deactivated, never deleted, so audit history keeps its actors.
    const u = await one(db, `SELECT user_id FROM app_user WHERE user_id::text = $1`, [ctx.params.id]);
    if (!u) throw scimError(404, 'User not found');
    await applyActive(db, ctx.tenantId, u.user_id, false);
    await db.query(`DELETE FROM user_role WHERE user_id = $1`, [u.user_id]);
    await assertActiveAdminRemains(db);
  }));

  async function groupOf(db: Db, role: string, ctx: any) {
    const members = await many(db, `SELECT u.user_id, u.display_name FROM user_role r JOIN app_user u ON u.user_id = r.user_id WHERE r.role = $1`, [role]);
    return { schemas: [GROUP], id: role, displayName: role, members: members.map((m) => ({ value: m.user_id, display: m.display_name })), meta: { resourceType: 'Group', location: `${base(ctx)}/Groups/${role}` } };
  }
  r.route('GET', '/scim/v2/Groups', 'scim:provision', async (ctx) => {
    const q = ctx.query(z.object({ filter: z.string().optional(), excludedAttributes: z.string().optional() }));
    const f = parseFilter(q.filter);
    const roles = f ? ROLES.filter((x) => x === f.value) : [...ROLES];
    return ctx.tx(async (db) => {
      const strip = q.excludedAttributes?.includes('members');
      const rows = strip || !roles.length ? [] : await many(db, `SELECT r.role, u.user_id, u.display_name FROM user_role r JOIN app_user u ON u.user_id = r.user_id WHERE r.role = ANY($1::text[])`, [roles]);
      const byRole = new Map<string, { value: string; display: string }[]>();
      for (const row of rows) {
        const list = byRole.get(row.role) ?? [];
        list.push({ value: row.user_id, display: row.display_name });
        byRole.set(row.role, list);
      }
      const groups = roles.map((role) => ({
        schemas: [GROUP], id: role, displayName: role,
        ...(strip ? {} : { members: byRole.get(role) ?? [] }),
        meta: { resourceType: 'Group', location: `${base(ctx)}/Groups/${role}` }
      }));
      return scimRes(ctx, { schemas: [LIST], totalResults: groups.length, startIndex: 1, itemsPerPage: groups.length, Resources: groups });
    });
  });
  r.route('GET', '/scim/v2/Groups/:id', 'scim:provision', async (ctx) => {
    if (!ROLES.includes(ctx.params.id as any)) throw scimError(404, 'Group not found');
    return ctx.tx(async (db) => scimRes(ctx, await groupOf(db, ctx.params.id, ctx)));
  });
  r.route('PATCH', '/scim/v2/Groups/:id', 'scim:provision', async (ctx) => {
    const role = ctx.params.id;
    if (!ROLES.includes(role as any)) throw scimError(404, 'Group not found');
    const b = ctx.body(z.object({ Operations: z.array(z.object({ op: z.string(), path: z.string().optional(), value: z.unknown() })) }));
    return ctx.tx(async (db) => {
      for (const op of b.Operations) {
        const kind = op.op.toLowerCase();
        const ids = Array.isArray(op.value)
          ? (op.value as any[]).filter((v) => v && typeof v === 'object' && typeof v.value === 'string').map((v) => v.value as string)
          : [];
        const pathId = /members\[value eq "([^"]+)"\]/.exec(op.path ?? '')?.[1];
        if (kind === 'add') for (const id of ids) await db.query(`INSERT INTO user_role (tenant_id, user_id, role) SELECT $1, user_id, $3 FROM app_user WHERE user_id::text = $2 ON CONFLICT DO NOTHING`, [ctx.tenantId, id, role]);
        if (kind === 'remove') for (const id of pathId ? [pathId] : ids) await db.query(`DELETE FROM user_role WHERE user_id::text = $1 AND role = $2`, [id, role]);
        if (kind === 'replace' && op.path === 'members') {
          await db.query(`DELETE FROM user_role WHERE role = $1`, [role]);
          for (const id of ids) await db.query(`INSERT INTO user_role (tenant_id, user_id, role) SELECT $1, user_id, $3 FROM app_user WHERE user_id::text = $2 ON CONFLICT DO NOTHING`, [ctx.tenantId, id, role]);
        }
      }
      if (role === 'tenant_admin') await assertActiveAdminRemains(db);
      await ctx.audit(db, { action: 'scim.group_patched', subjectType: 'role', subjectId: role, payload: { operations: b.Operations.length } });
      return scimRes(ctx, await groupOf(db, role, ctx));
    });
  });
}
