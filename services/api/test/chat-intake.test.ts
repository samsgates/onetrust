import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { SignJWT, generateKeyPair } from 'jose';
import { makeApp, makeTenant, login, client, PASSWORD } from './helpers.js';
import { closePool, many, one, withTenant } from '../src/db/pool.js';
import { createLocalUser } from '../src/auth/routes.js';
import { hmacSha256 } from '../src/lib/crypto.js';
import { requestApproval } from '../src/services/approvals.js';
import { setChatFetchForTests, decodeRef, encodeRef, parseCommand, quickRequest } from '../src/domain/chat/service.js';
import { setTeamsKeysForTests } from '../src/domain/chat/teams.js';
import { verifySlackSignature } from '../src/domain/chat/slack.js';
import { CHAT_HANDLERS } from '../src/domain/chat/jobs.js';

let app: FastifyInstance;
let T: Awaited<ReturnType<typeof makeTenant>>;
let admin: ReturnType<typeof client>;
const users: Record<string, { id: string; email: string }> = {};

process.env.CHAT_TEST_SLACK_SECRET = 'slack-signing-secret-0123456789';
process.env.CHAT_TEST_SLACK_BOT = 'xoxb-test-token';
process.env.CHAT_TEST_TEAMS_PASSWORD = 'teams-bot-password';
process.env.CHAT_TEST_SN_SECRET = 'servicenow-shared-secret-0123456789';
process.env.CHAT_TEST_SN_CRED = 'integration.user:pw';

const TEAMS_APP_ID = '7d3b8c2e-1f4a-4b6c-9d8e-0a1b2c3d4e5f';
const SERVICE_URL = 'https://smba.trafficmanager.net/emea/';

/** Records outbound calls and answers like Slack, the Bot Connector and ServiceNow would. */
const calls: { url: string; method: string; body: any }[] = [];
const slackEmails: Record<string, string> = {};
const teamsEmails: Record<string, string> = {};
async function fakeFetch(url: string, init: RequestInit): Promise<Response> {
  let body: any = init.body;
  try { body = typeof body === 'string' ? JSON.parse(body) : body; } catch { /* form */ }
  calls.push({ url, method: String(init.method ?? 'GET'), body });
  const ok = (j: unknown) => new Response(JSON.stringify(j), { status: 200, headers: { 'content-type': 'application/json' } });
  if (url === 'https://slack.com/api/users.info') {
    const email = slackEmails[body.user];
    return ok(email ? { ok: true, user: { name: body.user, profile: { email, real_name: body.user } } } : { ok: true, user: { name: body.user, profile: {} } });
  }
  if (url.startsWith('https://slack.com/api/')) return ok({ ok: true, ts: '1.2' });
  if (url.startsWith('https://hooks.slack.com/')) return new Response('ok', { status: 200 });
  if (url.startsWith('https://login.microsoftonline.com/')) return ok({ access_token: 'bot-token', expires_in: 3600 });
  if (url.startsWith(SERVICE_URL)) {
    const m = /\/members\/([^/]+)$/.exec(url);
    if (m) { const email = teamsEmails[decodeURIComponent(m[1])]; return email ? ok({ email, name: 'Teams user' }) : new Response('{}', { status: 404 }); }
    return ok({ id: 'reply-1' });
  }
  if (url.startsWith('https://acme.service-now.com/')) return ok({ result: {} });
  return new Response('not found', { status: 404 });
}
const callsTo = (prefix: string) => calls.filter((c) => c.url.startsWith(prefix));

let slackApp: any, teamsApp: any, snApp: any;
let teamsKey: CryptoKey;

function slackSign(body: string, ts = Math.floor(Date.now() / 1000)) {
  return { 'x-slack-request-timestamp': String(ts), 'x-slack-signature': `v0=${hmacSha256(process.env.CHAT_TEST_SLACK_SECRET!, `v0:${ts}:${body}`)}`, 'content-type': 'application/x-www-form-urlencoded' };
}
async function slackCommand(user: string, text: string, extra: Record<string, string> = {}) {
  const body = new URLSearchParams({ command: '/agents', text, user_id: user, team_id: 'T0TEST01', channel_id: 'C0REQUESTS', ...extra }).toString();
  return app.inject({ method: 'POST', url: `/v1/chat/hooks/${T.tenantId}/${slackApp.app_id}/slack/commands`, payload: body, headers: slackSign(body) });
}
let triggerSeq = 0;
async function slackInteract(payload: any) {
  const body = new URLSearchParams({ payload: JSON.stringify({ team: { id: 'T0TEST01' }, trigger_id: `trig-${++triggerSeq}`, ...payload }) }).toString();
  return app.inject({ method: 'POST', url: `/v1/chat/hooks/${T.tenantId}/${slackApp.app_id}/slack/interactions`, payload: body, headers: slackSign(body) });
}
async function teamsActivity(activity: any, token?: string) {
  const a = { serviceUrl: SERVICE_URL, channelId: 'msteams', recipient: { id: '28:bot' }, conversation: { id: 'a:conv-1', conversationType: 'personal' }, id: `act-${++triggerSeq}`, ...activity };
  const jwt = token ?? await new SignJWT({ serviceurl: SERVICE_URL }).setProtectedHeader({ alg: 'RS256' }).setIssuer('https://api.botframework.com')
    .setAudience(TEAMS_APP_ID).setIssuedAt().setExpirationTime('5m').sign(teamsKey);
  return app.inject({ method: 'POST', url: `/v1/chat/hooks/${T.tenantId}/${teamsApp.app_id}/teams/messages`, payload: a, headers: { authorization: `Bearer ${jwt}` } });
}
async function serviceNow(path: string, payload: unknown, secret = process.env.CHAT_TEST_SN_SECRET!) {
  const body = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  return app.inject({ method: 'POST', url: `/v1/chat/hooks/${T.tenantId}/${snApp.app_id}/servicenow/${path}`, payload: body,
    headers: { 'content-type': 'application/json', 'x-timestamp': ts, 'x-signature': hmacSha256(secret, `${ts}.${body}`) } });
}
async function runJobs(kind: string) {
  const jobs = await withTenant(T.tenantId, (db) => many(db, `UPDATE job SET status = 'succeeded' WHERE tenant_id = $1 AND kind = $2 AND status = 'queued' RETURNING payload`, [T.tenantId, kind]));
  const out = [];
  for (const j of jobs) out.push(await withTenant(T.tenantId, (db) => (CHAT_HANDLERS as any)[kind](db, T.tenantId, j.payload)));
  return out;
}
/** Bring a request to the Approval stage so review tasks open (the console path). */
async function toApproval(itemId: string) {
  await withTenant(T.tenantId, (db) => db.query(`UPDATE intake_item SET stage = 'Design review' WHERE item_id = $1`, [itemId]));
  const r = await admin.post(`/v1/intake/items/${itemId}/advance`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
}

beforeAll(async () => {
  setChatFetchForTests(fakeFetch);
  const kp = await generateKeyPair('RS256');
  teamsKey = kp.privateKey as CryptoKey;
  setTeamsKeysForTests(async () => kp.publicKey);
  app = await makeApp();
  T = await makeTenant();
  admin = client(app, await login(app, T.slug, T.email));
  await withTenant(T.tenantId, async (db) => {
    for (const [k, roles] of [['gov', ['governance_lead']], ['req', ['business_owner']], ['owner', ['business_owner']]] as const) {
      const email = `${k}@${T.slug}.example.com`;
      const u = await createLocalUser(db, T.tenantId, email, `User ${k}`, PASSWORD, [...roles]);
      users[k] = { id: u.user_id, email };
    }
  });
  Object.assign(slackEmails, { U0REQ: users.req.email, U0GOV: users.gov.email, U0NOBODY: 'stranger@example.org' });
  Object.assign(teamsEmails, { '29:req': users.req.email, '29:owner': users.owner.email });
});
afterAll(async () => { setChatFetchForTests(null); setTeamsKeysForTests(null); await app.close(); await closePool(); });

describe('chat command parsing', () => {
  it('parses commands, quick requests and decision references', () => {
    expect(parseCommand('request Invoice bot | matches invoices')).toEqual({ cmd: 'request', arg: 'Invoice bot | matches invoices' });
    expect(parseCommand('<at>Agents</at> status INT-4')).toEqual({ cmd: 'status', arg: 'INT-4' });
    expect(parseCommand('what is this').cmd).toBe('help');
    expect(quickRequest('Name | does | things')).toEqual({ title: 'Name', description: 'does | things' });
    const ref = { type: 'intake_task' as const, item_id: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b', kind: 'governance' };
    expect(decodeRef(encodeRef(ref))).toEqual(ref);
    expect(() => decodeRef('it|not-a-uuid|governance')).toThrow();
  });
  it('rejects stale or forged Slack signatures', () => {
    const now = Date.now();
    const ts = String(Math.floor(now / 1000));
    const sig = `v0=${hmacSha256('s3cret', `v0:${ts}:a=b`)}`;
    expect(() => verifySlackSignature('s3cret', ts, sig, 'a=b', now)).not.toThrow();
    expect(() => verifySlackSignature('s3cret', ts, sig, 'a=c', now)).toThrow();
    expect(() => verifySlackSignature('s3cret', ts, sig, 'a=b', now + 600_000)).toThrow();
  });
});

describe('chat apps administration', () => {
  it('stores secret references only and returns the endpoints to configure', async () => {
    const raw = await admin.post('/v1/admin/chat-apps', { kind: 'slack', name: 'Slack', signing_secret_ref: 'abc123' });
    expect(raw.status).toBe(422);
    const s = await admin.post('/v1/admin/chat-apps', { kind: 'slack', name: 'Acme Slack', signing_secret_ref: 'env://CHAT_TEST_SLACK_SECRET', bot_token_ref: 'env://CHAT_TEST_SLACK_BOT', external_id: 'T0TEST01' });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    expect(s.body.endpoints.slash_command).toMatch(new RegExp(`/v1/chat/hooks/${T.tenantId}/${s.body.app_id}/slack/commands$`));
    slackApp = s.body;
    expect((await admin.post('/v1/admin/chat-apps', { kind: 'teams', name: 'Teams', external_id: 'not-a-guid', bot_token_ref: 'env://X' })).status).toBe(400);
    const t = await admin.post('/v1/admin/chat-apps', { kind: 'teams', name: 'Acme Teams', external_id: TEAMS_APP_ID, bot_token_ref: 'env://CHAT_TEST_TEAMS_PASSWORD' });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    teamsApp = t.body;
    const n = await admin.post('/v1/admin/chat-apps', { kind: 'servicenow', name: 'Acme ServiceNow', external_id: 'https://acme.service-now.com', signing_secret_ref: 'env://CHAT_TEST_SN_SECRET', bot_token_ref: 'env://CHAT_TEST_SN_CRED', settings: { state_field: 'u_agent_state' } });
    expect(n.status, JSON.stringify(n.body)).toBe(201);
    snApp = n.body;
    expect((await admin.get('/v1/admin/chat-apps')).body.items).toHaveLength(3);
  });
});

describe('Slack', () => {
  let itemId: string;

  it('refuses unsigned calls and answers help', async () => {
    const body = new URLSearchParams({ command: '/agents', text: 'help', user_id: 'U0REQ', team_id: 'T0TEST01' }).toString();
    const bad = await app.inject({ method: 'POST', url: `/v1/chat/hooks/${T.tenantId}/${slackApp.app_id}/slack/commands`, payload: body, headers: { ...slackSign(body), 'x-slack-signature': 'v0=deadbeef' } });
    expect(bad.statusCode).toBe(401);
    const other = await slackCommand('U0REQ', 'help', { team_id: 'T0OTHER' });
    expect(other.statusCode).toBe(401);
    const help = await slackCommand('U0REQ', 'help');
    expect(help.statusCode).toBe(200);
    expect(help.json().text).toMatch(/request/);
  });

  it('tells unknown people how to connect, and links with a one-time code', async () => {
    const r = await slackCommand('U0NOBODY', 'approvals');
    expect(r.json().text).toMatch(/not connected/);
    const code = await admin.post('/v1/me/chat-link-code');
    expect(code.status).toBe(201);
    const linked = await slackCommand('U0ADMIN', `link ${code.body.code}`);
    expect(linked.json().text).toMatch(/Connected/);
    // A code works once.
    expect((await slackCommand('U0OTHER', `link ${code.body.code}`)).json().text).toMatch(/not valid/);
    const mine = await admin.get('/v1/me/chat-identities');
    expect(mine.body.items.map((i: any) => i.external_user_id)).toContain('U0ADMIN');
  });

  it('lets an admin pick the approvals channel', async () => {
    const r = await slackCommand('U0ADMIN', 'subscribe', { channel_id: 'C0APPROVALS' });
    expect(r.json().text).toMatch(/posted in this channel/);
    const denied = await slackCommand('U0REQ', 'subscribe', { channel_id: 'C0OTHER' });
    expect(denied.json().text).toMatch(/Only a tenant admin/);
  });

  it('opens the request form and files a request into the intake queue', async () => {
    calls.length = 0;
    const open = await slackCommand('U0REQ', 'request', { trigger_id: 'trig-open' });
    expect(open.statusCode).toBe(200);
    const views = callsTo('https://slack.com/api/views.open');
    expect(views).toHaveLength(1);
    expect(views[0].body.view.callback_id).toBe('intake_request');

    const values = {
      title: { v: { type: 'plain_text_input', value: 'Supplier onboarding assistant' } },
      description: { v: { type: 'plain_text_input', value: 'Checks supplier documents and drafts onboarding records' } },
      category: { v: { type: 'static_select', selected_option: { value: 'TASK' } } },
      data_classes: { v: { type: 'multi_static_select', selected_options: [{ value: 'personal' }] } },
      autonomy_level: { v: { type: 'static_select', selected_option: { value: '2' } } },
      external_actions: { v: { type: 'radio_buttons', selected_option: { value: 'no' } } },
      user_population: { v: { type: 'static_select', selected_option: { value: 'enterprise' } } }
    };
    const short = await slackInteract({ type: 'view_submission', user: { id: 'U0REQ' }, view: { id: 'V1', hash: 'h0', callback_id: 'intake_request', private_metadata: '{}', state: { values: { ...values, title: { v: { type: 'plain_text_input', value: 'x' } } } } } });
    expect(short.json().response_action).toBe('errors');
    const sub = await slackInteract({ type: 'view_submission', user: { id: 'U0REQ' }, view: { id: 'V1', hash: 'h1', callback_id: 'intake_request', private_metadata: JSON.stringify({ channel_id: 'C0REQUESTS' }), state: { values } } });
    expect(sub.statusCode).toBe(200);
    expect(sub.json()).toEqual({ response_action: 'clear' });

    const list = await admin.get('/v1/intake/items?source_app=slack');
    expect(list.body.items).toHaveLength(1);
    const item = list.body.items[0];
    itemId = item.item_id;
    expect(item.title).toBe('Supplier onboarding assistant');
    expect(item.lane).toBe('standard');
    const full = (await admin.get(`/v1/intake/items/${itemId}`)).body;
    expect(full.requester_id).toBe(users.req.id);
    expect(full.answers.data_classes).toEqual(['personal']);
    expect(full.source_meta).toMatchObject({ app_id: slackApp.app_id, channel_id: 'C0REQUESTS', user_id: 'U0REQ' });
    // The Slack user was linked by profile email on first contact.
    expect((await admin.get(`/v1/admin/chat-apps/${slackApp.app_id}/identities`)).body.items.some((i: any) => i.external_user_id === 'U0REQ' && i.linked_via === 'email')).toBe(true);
  });

  it('posts approve and reject cards to the approvals channel when reviews open', async () => {
    await toApproval(itemId);
    calls.length = 0;
    const res = await runJobs('chat.approval_post');
    expect(res.length).toBeGreaterThanOrEqual(2); // governance, owner (and finance for tier 2)
    const posts = callsTo('https://slack.com/api/chat.postMessage');
    expect(posts.length).toBe(res.length);
    expect(new Set(posts.map((p) => p.body.channel))).toEqual(new Set(['C0APPROVALS']));
    const buttons = posts[0].body.blocks.find((b: any) => b.type === 'actions').elements;
    expect(buttons.map((b: any) => b.action_id)).toEqual(['decide_approve', 'decide_reject', 'open_console']);
    // The requester hears the request is with reviewers.
    await runJobs('chat.intake_update');
    expect(callsTo('https://slack.com/api/chat.postMessage').some((c) => c.body.channel === 'C0REQUESTS' && /with reviewers/.test(c.body.text))).toBe(true);
  });

  it('applies separation of duties and role checks to button decisions', async () => {
    calls.length = 0;
    const gov = encodeRef({ type: 'intake_task', item_id: itemId, kind: 'governance' });
    const own = await slackInteract({ type: 'block_actions', user: { id: 'U0REQ' }, response_url: 'https://hooks.slack.com/actions/1', actions: [{ action_id: 'decide_approve', value: gov }] });
    expect(own.statusCode).toBe(200);
    expect(callsTo('https://hooks.slack.com/')[0].body.text).toMatch(/Separation of duties/);

    calls.length = 0;
    const ok = await slackInteract({ type: 'block_actions', user: { id: 'U0GOV' }, response_url: 'https://hooks.slack.com/actions/2', actions: [{ action_id: 'decide_approve', value: gov }] });
    expect(ok.statusCode).toBe(200);
    const upd = callsTo('https://hooks.slack.com/')[0].body;
    expect(upd.replace_original).toBe(true);
    expect(upd.text).toMatch(/^Approved by User gov/);
    const item = (await admin.get(`/v1/intake/items/${itemId}`)).body;
    expect(item.tasks.find((t: any) => t.review_kind === 'governance').status).toBe('approved');

    // The governance lead cannot take the owner review.
    calls.length = 0;
    await slackInteract({ type: 'block_actions', user: { id: 'U0GOV' }, response_url: 'https://hooks.slack.com/actions/3', actions: [{ action_id: 'decide_approve', value: encodeRef({ type: 'intake_task', item_id: itemId, kind: 'owner' }) }] });
    expect(callsTo('https://hooks.slack.com/')[0].body.text).toMatch(/business owner role/);

    // Reject opens a reason dialog when the app has a bot token.
    calls.length = 0;
    await slackInteract({ type: 'block_actions', user: { id: 'U0ADMIN' }, response_url: 'https://hooks.slack.com/actions/4', actions: [{ action_id: 'decide_reject', value: encodeRef({ type: 'intake_task', item_id: itemId, kind: 'owner' }) }] });
    expect(callsTo('https://slack.com/api/views.open')[0].body.view.callback_id).toBe('reject_reason');
  });

  it('decides generic approval requests too', async () => {
    const req = await withTenant(T.tenantId, (db) => requestApproval(db, T.tenantId, { subjectType: 'agent_transition', subjectId: 'a-1', title: 'Move agent to production',
      steps: [{ role: 'governance_lead' }], requestedBy: users.req.id }));
    calls.length = 0;
    const r = await slackCommand('U0GOV', 'approvals');
    const values = r.json().blocks.filter((b: any) => b.type === 'actions').map((b: any) => b.elements[0].value);
    const ref = encodeRef({ type: 'approval', request_id: req.request_id });
    expect(values).toContain(ref);
    const dr = await slackInteract({ type: 'block_actions', user: { id: 'U0GOV' }, response_url: 'https://hooks.slack.com/actions/5', actions: [{ action_id: 'decide_approve', value: ref }] });
    expect(dr.statusCode).toBe(200);
    const status = await withTenant(T.tenantId, (db) => one(db, `SELECT status FROM approval_request WHERE request_id = $1`, [req.request_id]));
    expect(status.status).toBe('approved');
  });

  it('ignores a retried interaction', async () => {
    const body = new URLSearchParams({ payload: JSON.stringify({ type: 'block_actions', team: { id: 'T0TEST01' }, trigger_id: 'same-trigger', user: { id: 'U0GOV' }, actions: [{ action_id: 'noop' }] }) }).toString();
    const a = await app.inject({ method: 'POST', url: `/v1/chat/hooks/${T.tenantId}/${slackApp.app_id}/slack/interactions`, payload: body, headers: slackSign(body) });
    const b = await app.inject({ method: 'POST', url: `/v1/chat/hooks/${T.tenantId}/${slackApp.app_id}/slack/interactions`, payload: body, headers: slackSign(body) });
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    const n = await withTenant(T.tenantId, (db) => one(db, `SELECT count(*)::int AS n FROM chat_event WHERE event_key = 'act:same-trigger'`));
    expect(n.n).toBe(1);
  });
});

describe('Microsoft Teams', () => {
  let itemId: string;

  it('refuses activities without a valid Bot Framework token', async () => {
    const r = await teamsActivity({ type: 'message', text: 'help', from: { id: '29:req', aadObjectId: 'aad-req' } }, 'not-a-jwt');
    expect(r.statusCode).toBe(401);
    const wrongHost = await app.inject({ method: 'POST', url: `/v1/chat/hooks/${T.tenantId}/${teamsApp.app_id}/teams/messages`, payload: { type: 'message', serviceUrl: 'https://evil.example.com/' } });
    expect(wrongHost.statusCode).toBe(401);
  });

  it('remembers the channel it is added to for approval cards', async () => {
    const r = await teamsActivity({ type: 'conversationUpdate', membersAdded: [{ id: '28:bot' }], conversation: { id: '19:approvals@thread.tacv2', conversationType: 'channel' } });
    expect(r.statusCode).toBe(200);
    const a = await withTenant(T.tenantId, (db) => one(db, `SELECT settings FROM chat_app WHERE app_id = $1`, [teamsApp.app_id]));
    expect(a.settings.approvals_conversation).toMatchObject({ conversation_id: '19:approvals@thread.tacv2', service_url: SERVICE_URL });
  });

  it('sends the request form and files the submitted request', async () => {
    calls.length = 0;
    await teamsActivity({ type: 'message', text: 'request', from: { id: '29:req', aadObjectId: 'aad-req', name: 'Req' } });
    const sent = callsTo(`${SERVICE_URL}v3/conversations/`).filter((c) => c.method === 'POST');
    expect(sent).toHaveLength(1);
    expect(sent[0].body.attachments[0].content.actions[0].data.action).toBe('intake_submit');
    expect(callsTo('https://login.microsoftonline.com/botframework.com/')).toHaveLength(1);

    calls.length = 0;
    const r = await teamsActivity({ type: 'message', from: { id: '29:req', aadObjectId: 'aad-req' }, value: { action: 'intake_submit', title: 'Contract clause checker', description: 'Flags risky clauses in supplier contracts',
      category: 'TASK', data_classes: 'confidential,personal', autonomy_level: '1', external_actions: 'false', user_population: 'enterprise' } });
    expect(r.statusCode).toBe(200);
    const reply = callsTo(`${SERVICE_URL}v3/conversations/`).find((c) => c.method === 'POST');
    expect(reply!.body.text).toMatch(/^Request INT-\d+ submitted/);
    const list = await admin.get('/v1/intake/items?source_app=teams');
    expect(list.body.items).toHaveLength(1);
    itemId = list.body.items[0].item_id;
    const item = (await admin.get(`/v1/intake/items/${itemId}`)).body;
    expect(item.answers.data_classes).toEqual(['confidential', 'personal']);
    expect(item.source_meta.conversation.conversation_id).toBe('a:conv-1');
  });

  it('approves from the card and updates it in place', async () => {
    await toApproval(itemId);
    calls.length = 0;
    await runJobs('chat.approval_post');
    const cards = callsTo(`${SERVICE_URL}v3/conversations/${encodeURIComponent('19:approvals@thread.tacv2')}`);
    expect(cards.length).toBeGreaterThanOrEqual(2);
    const verbs = cards[0].body.attachments[0].content.actions.map((a: any) => a.verb ?? a.type);
    expect(verbs).toEqual(['approve', 'reject', 'Action.OpenUrl']);

    // Reject needs a reason.
    const ownerRef = encodeRef({ type: 'intake_task', item_id: itemId, kind: 'owner' });
    const noReason = await teamsActivity({ type: 'invoke', name: 'adaptiveCard/action', from: { id: '29:owner', aadObjectId: 'aad-owner' }, value: { action: { type: 'Action.Execute', verb: 'reject', data: { ref: ownerRef } } } });
    expect(noReason.json().type).toBe('application/vnd.microsoft.activity.message');
    const ok = await teamsActivity({ type: 'invoke', name: 'adaptiveCard/action', from: { id: '29:owner', aadObjectId: 'aad-owner' }, value: { action: { type: 'Action.Execute', verb: 'approve', data: { ref: ownerRef, comment: 'Fits the procurement plan' } } } });
    expect(ok.statusCode).toBe(200);
    const body = ok.json();
    expect(body.type).toBe('application/vnd.microsoft.card.adaptive');
    expect(JSON.stringify(body.value)).toMatch(/Approved by User owner/);
    const item = (await admin.get(`/v1/intake/items/${itemId}`)).body;
    expect(item.tasks.find((t: any) => t.review_kind === 'owner')).toMatchObject({ status: 'approved', comment: 'Fits the procurement plan' });
  });
});

describe('ServiceNow', () => {
  const sysId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  let itemId: string;

  it('verifies the signature and files catalog requests once', async () => {
    const payload = { sys_id: sysId, number: 'RITM0010042', requested_by_email: users.req.email, title: 'HR policy assistant', description: 'Answers HR policy questions for employees',
      category: 'CONV', data_classes: ['internal', 'personal'], autonomy_level: 0, user_population: 'enterprise' };
    expect((await serviceNow('intake', payload, 'wrong-secret')).statusCode).toBe(401);
    const r = await serviceNow('intake', payload);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ number: expect.stringMatching(/^INT-\d+$/), status: 'open', stage: 'Triage' });
    itemId = r.json().item_id;
    const again = await serviceNow('intake', payload);
    expect(again.json().item_id).toBe(itemId);
    const item = (await admin.get(`/v1/intake/items/${itemId}`)).body;
    expect(item.source_app).toBe('servicenow');
    expect(item.requester_id).toBe(users.req.id);
  });

  it('takes decisions made in ServiceNow and writes the outcome back', async () => {
    await toApproval(itemId);
    const unknown = await serviceNow('decision', { sys_id: sysId, approver_email: 'nobody@example.org', decision: 'approved' });
    expect(unknown.statusCode).toBe(403);
    const gov = await serviceNow('decision', { sys_id: sysId, approver_email: users.gov.email, decision: 'approved', approval_sys_id: 'appr-1' });
    expect(gov.statusCode, gov.body).toBe(200);
    expect(gov.json().open_reviews.map((t: any) => t.kind)).toEqual(['owner']);
    const dup = await serviceNow('decision', { sys_id: sysId, approver_email: users.gov.email, decision: 'approved', approval_sys_id: 'appr-1' });
    expect(dup.json().duplicate).toBe(true);
    const rej = await serviceNow('decision', { item: (gov.json().number), approver_email: users.owner.email, decision: 'rejected', review_kind: 'owner', comment: 'Duplicate of the HR chatbot' });
    expect(rej.statusCode, rej.body).toBe(200);
    expect(rej.json().status).toBe('rejected');

    calls.length = 0;
    await runJobs('chat.intake_update');
    const notes = callsTo(`https://acme.service-now.com/api/now/table/sc_req_item/${sysId}`);
    expect(notes.length).toBeGreaterThanOrEqual(1);
    const last = notes.at(-1)!;
    expect(last.method).toBe('PATCH');
    expect(last.body.work_notes).toMatch(/was rejected/);
    expect(last.body.u_agent_state).toBe('rejected');
    const status = await serviceNow('status', { sys_id: sysId });
    expect(status.json().decision_reason).toMatch(/Duplicate of the HR chatbot/);
  });

  it('keeps tenants apart', async () => {
    const other = await makeTenant();
    const body = JSON.stringify({ sys_id: sysId });
    const ts = String(Math.floor(Date.now() / 1000));
    const r = await app.inject({ method: 'POST', url: `/v1/chat/hooks/${other.tenantId}/${snApp.app_id}/servicenow/status`, payload: body,
      headers: { 'content-type': 'application/json', 'x-timestamp': ts, 'x-signature': hmacSha256(process.env.CHAT_TEST_SN_SECRET!, `${ts}.${body}`) } });
    expect(r.statusCode).toBe(404);
  });
});
