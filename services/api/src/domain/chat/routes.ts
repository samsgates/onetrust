import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Router } from '../../http/app.js';
import { one, many, withTenant } from '../../db/pool.js';
import { config } from '../../config.js';
import { badRequest, notFound, unauthorized } from '../../lib/errors.js';
import { isUuid } from '../../lib/uuid.js';
import { resolveCredential } from '../integrations/credentials.js';
import { CHAT_KINDS, createLinkCode, loadApp, touchApp, type ChatKind } from './service.js';
import { handleSlackCommand, handleSlackInteraction, verifySlackSignature } from './slack.js';
import { handleTeamsActivity, isTeamsServiceHost, verifyTeamsToken } from './teams.js';
import { handleServiceNowDecision, handleServiceNowIntake, handleServiceNowStatus, verifyServiceNowSignature } from './servicenow.js';

const SECRET_REF = /^(env|file|vault|azurekv|awssm|gcpsm):\/\//;
const secretRef = z.string().regex(SECRET_REF, 'Pass a secret reference such as vault://kv/data/slack#signing_secret, never the secret itself');

const settingsSchema = z.object({
  approvals_channel: z.string().regex(/^[A-Z0-9]{6,20}$/, 'Slack channel id, e.g. C0123456789').optional(),
  aad_tenant_id: z.string().uuid().optional(),
  single_tenant: z.boolean().optional(),
  state_field: z.string().regex(/^u_[a-z0-9_]{1,60}$/).optional()
}).strict();

const appBody = z.object({
  kind: z.enum(CHAT_KINDS),
  name: z.string().trim().min(2).max(100),
  signing_secret_ref: secretRef.nullable().optional(),
  bot_token_ref: secretRef.nullable().optional(),
  external_id: z.string().trim().max(300).nullable().optional(),
  settings: settingsSchema.default({}),
  allow_intake: z.boolean().default(true),
  allow_approvals: z.boolean().default(true)
});

function validateApp(b: { kind: ChatKind; signing_secret_ref?: string | null; bot_token_ref?: string | null; external_id?: string | null }) {
  if (b.kind === 'slack') {
    if (!b.signing_secret_ref) throw badRequest('Slack needs the signing secret reference');
    if (b.external_id && !/^T[A-Z0-9]{4,20}$/.test(b.external_id)) throw badRequest('external_id for Slack is the workspace id, e.g. T0123ABCD');
  }
  if (b.kind === 'teams') {
    if (!b.external_id || !isUuid(b.external_id)) throw badRequest('Teams needs the bot Microsoft App id (a GUID) as external_id');
    if (!b.bot_token_ref) throw badRequest('Teams needs the bot app password (client secret) reference');
  }
  if (b.kind === 'servicenow') {
    if (!b.signing_secret_ref) throw badRequest('ServiceNow needs the shared HMAC secret reference');
    if (!b.external_id || !/^https:\/\/[a-z0-9.-]+(:\d+)?\/?$/i.test(b.external_id)) throw badRequest('external_id for ServiceNow is the instance URL, e.g. https://acme.service-now.com');
  }
}

/** Endpoints to paste into the Slack app, Teams bot registration and ServiceNow flow. */
export function endpointsFor(app: { tenant_id: string; app_id: string; kind: ChatKind }) {
  const base = `${config().PUBLIC_BASE_URL.replace(/\/+$/, '')}/v1/chat/hooks/${app.tenant_id}/${app.app_id}`;
  if (app.kind === 'slack') return { slash_command: `${base}/slack/commands`, interactivity: `${base}/slack/interactions` };
  if (app.kind === 'teams') return { messaging_endpoint: `${base}/teams/messages` };
  return { intake: `${base}/servicenow/intake`, decision: `${base}/servicenow/decision`, status: `${base}/servicenow/status` };
}

const view = (a: any) => ({ ...a, endpoints: endpointsFor(a) });

export function chatRoutes(r: Router) {
  // --- Administration --------------------------------------------------------------------------
  r.route('GET', '/v1/admin/chat-apps', 'admin:tenant', async (ctx) => ctx.tx(async (db) => ({
    items: (await many(db, `SELECT a.*, (SELECT count(*)::int FROM chat_identity i WHERE i.app_id = a.app_id) AS linked_users,
        (SELECT count(*)::int FROM intake_item x WHERE x.source_meta->>'app_id' = a.app_id::text) AS requests
      FROM chat_app a ORDER BY a.active DESC, a.created_at`)).map(view)
  })));

  r.route('POST', '/v1/admin/chat-apps', 'admin:tenant', async (ctx) => {
    const b = ctx.body(appBody);
    validateApp(b);
    return ctx.tx(async (db) => {
      const a = await one(db, `INSERT INTO chat_app (tenant_id, kind, name, signing_secret_ref, bot_token_ref, external_id, settings, allow_intake, allow_approvals, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [ctx.tenantId, b.kind, b.name, b.signing_secret_ref ?? null, b.bot_token_ref ?? null,
        b.external_id?.replace(/\/+$/, '') || null, b.settings, b.allow_intake, b.allow_approvals, ctx.p.id]);
      await ctx.audit(db, { action: 'chat_app.created', subjectType: 'chat_app', subjectId: a.app_id, payload: { kind: b.kind, name: b.name } });
      return view(a);
    });
  }, { status: 201 });

  r.route('PATCH', '/v1/admin/chat-apps/:id', 'admin:tenant', async (ctx) => {
    const b = ctx.body(appBody.omit({ kind: true }).partial().extend({ settings: settingsSchema.optional() }));
    return ctx.tx(async (db) => {
      const cur = await one(db, `SELECT * FROM chat_app WHERE app_id = $1 AND active`, [ctx.params.id]);
      if (!cur) throw notFound('Chat app');
      const next = { ...cur, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)), settings: { ...cur.settings, ...(b.settings ?? {}) } };
      validateApp(next);
      const a = await one(db, `UPDATE chat_app SET name = $2, signing_secret_ref = $3, bot_token_ref = $4, external_id = $5, settings = $6, allow_intake = $7, allow_approvals = $8
        WHERE app_id = $1 RETURNING *`, [cur.app_id, next.name, next.signing_secret_ref, next.bot_token_ref, next.external_id?.replace(/\/+$/, '') || null, next.settings, next.allow_intake, next.allow_approvals]);
      await ctx.audit(db, { action: 'chat_app.updated', subjectType: 'chat_app', subjectId: cur.app_id, payload: { fields: Object.keys(b) } });
      return view(a);
    });
  });

  r.route('DELETE', '/v1/admin/chat-apps/:id', 'admin:tenant', async (ctx) => ctx.tx(async (db) => {
    const res = await db.query(`UPDATE chat_app SET active = false WHERE app_id = $1 AND active`, [ctx.params.id]);
    if (!res.rowCount) throw notFound('Chat app');
    await ctx.audit(db, { action: 'chat_app.disabled', subjectType: 'chat_app', subjectId: ctx.params.id });
  }));

  r.route('GET', '/v1/admin/chat-apps/:id/identities', 'admin:tenant', async (ctx) => ctx.tx(async (db) => ({
    items: await many(db, `SELECT i.external_user_id, i.display_name, i.linked_via, i.linked_at, u.user_id, u.email, u.display_name AS user_name
      FROM chat_identity i JOIN app_user u ON u.user_id = i.user_id WHERE i.app_id = $1 ORDER BY i.linked_at DESC`, [ctx.params.id])
  })));

  r.route('DELETE', '/v1/admin/chat-apps/:id/identities/:externalId', 'admin:tenant', async (ctx) => ctx.tx(async (db) => {
    const res = await db.query(`DELETE FROM chat_identity WHERE app_id = $1 AND external_user_id = $2`, [ctx.params.id, ctx.params.externalId]);
    if (!res.rowCount) throw notFound('Linked account');
    await ctx.audit(db, { action: 'chat.identity_unlinked', subjectType: 'chat_app', subjectId: ctx.params.id, payload: { external_user_id: ctx.params.externalId } });
  }));

  // --- Signed-in user: connect a Slack or Teams account ----------------------------------------
  r.route('GET', '/v1/me/chat-identities', 'notifications:read', async (ctx) => ctx.tx(async (db) => ({
    apps: await many(db, `SELECT app_id, kind, name, allow_intake, allow_approvals FROM chat_app WHERE active AND kind IN ('slack','teams') ORDER BY name`),
    items: await many(db, `SELECT i.app_id, a.kind, a.name AS app_name, i.external_user_id, i.display_name, i.linked_via, i.linked_at
      FROM chat_identity i JOIN chat_app a ON a.app_id = i.app_id WHERE i.user_id = $1 ORDER BY i.linked_at DESC`, [ctx.p.id])
  })));
  r.route('POST', '/v1/me/chat-link-code', 'notifications:read', async (ctx) => {
    if (ctx.p.kind !== 'user') throw badRequest('Only console users can link chat accounts');
    return ctx.tx((db) => createLinkCode(db, ctx.tenantId, ctx.p.id));
  }, { status: 201 });
  r.route('DELETE', '/v1/me/chat-identities/:appId', 'notifications:read', async (ctx) => ctx.tx(async (db) => {
    const res = await db.query(`DELETE FROM chat_identity WHERE app_id = $1 AND user_id = $2`, [ctx.params.appId, ctx.p.id]);
    if (!res.rowCount) throw notFound('Linked account');
    await ctx.audit(db, { action: 'chat.identity_unlinked', subjectType: 'chat_app', subjectId: ctx.params.appId });
  }));

  // --- Inbound hooks from Slack, Teams and ServiceNow --------------------------------------------
  r.app.register(chatHooks);
}

type Params = { tenantId: string; appId: string };

/** The tenant comes from the path; the app's own secret or token is what authenticates the call. */
async function withApp<T>(req: FastifyRequest, kind: ChatKind, fn: (db: any, app: any, tenantId: string) => Promise<T>): Promise<T> {
  const { tenantId, appId } = req.params as Params;
  if (!isUuid(tenantId) || !isUuid(appId)) throw notFound('Chat app');
  return withTenant(tenantId, async (db) => fn(db, await loadApp(db, appId, kind), tenantId));
}

async function secretOf(app: any, tenantId: string): Promise<string> {
  if (!app.signing_secret_ref) throw unauthorized('This app has no signing secret configured');
  return resolveCredential(app.signing_secret_ref, tenantId);
}

const header = (req: FastifyRequest, name: string) => {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
};

async function chatHooks(app: FastifyInstance) {
  // Signatures cover the exact bytes received, so these routes keep the raw body.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body));
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body));
  const pub = { config: { public: true } };
  const raw = (req: FastifyRequest) => (typeof req.body === 'string' ? req.body : '');
  const json = (s: string) => { try { return JSON.parse(s); } catch { throw badRequest('Body is not valid JSON'); } };
  const send = (reply: FastifyReply, out: unknown) => (out === undefined ? reply.code(200).send() : reply.code(200).send(out));

  app.post('/v1/chat/hooks/:tenantId/:appId/slack/commands', pub, async (req, reply) => withApp(req, 'slack', async (db, a, t) => {
    verifySlackSignature(await secretOf(a, t), header(req, 'x-slack-request-timestamp'), header(req, 'x-slack-signature'), raw(req));
    await touchApp(db, a.app_id);
    return send(reply, await handleSlackCommand(db, t, a, new URLSearchParams(raw(req))));
  }));

  app.post('/v1/chat/hooks/:tenantId/:appId/slack/interactions', pub, async (req, reply) => withApp(req, 'slack', async (db, a, t) => {
    verifySlackSignature(await secretOf(a, t), header(req, 'x-slack-request-timestamp'), header(req, 'x-slack-signature'), raw(req));
    const payload = json(new URLSearchParams(raw(req)).get('payload') ?? '');
    const out = await handleSlackInteraction(db, t, a, payload);
    return send(reply, out && Object.keys(out).length ? out : undefined);
  }));

  app.post('/v1/chat/hooks/:tenantId/:appId/teams/messages', pub, async (req, reply) => withApp(req, 'teams', async (db, a, t) => {
    const activity = json(raw(req));
    let serviceHost = '';
    try { serviceHost = new URL(activity.serviceUrl).hostname.toLowerCase(); } catch { /* checked below */ }
    if (!isTeamsServiceHost(serviceHost)) throw unauthorized('Unexpected serviceUrl');
    await verifyTeamsToken(header(req, 'authorization'), a.external_id, activity.serviceUrl);
    await touchApp(db, a.app_id);
    return send(reply, await handleTeamsActivity(db, t, a, activity));
  }));

  const sn = (path: string, handler: (db: any, t: string, a: any, body: unknown) => Promise<unknown>) =>
    app.post(`/v1/chat/hooks/:tenantId/:appId/servicenow/${path}`, pub, async (req, reply) => withApp(req, 'servicenow', async (db, a, t) => {
      verifyServiceNowSignature(await secretOf(a, t), header(req, 'x-timestamp'), header(req, 'x-signature'), raw(req));
      await touchApp(db, a.app_id);
      return send(reply, await handler(db, t, a, json(raw(req))));
    }));
  sn('intake', handleServiceNowIntake);
  sn('decision', handleServiceNowDecision);
  sn('status', handleServiceNowStatus);
}
