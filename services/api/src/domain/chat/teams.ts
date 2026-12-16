import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Db } from '../../db/pool.js';
import { Problem, unauthorized } from '../../lib/errors.js';
import { resolveCredential } from '../integrations/credentials.js';
import type { Principal } from '../../auth/rbac.js';
import {
  AUTONOMY_OPTIONS, CATEGORY_OPTIONS, DATA_CLASS_OPTIONS, POPULATION_OPTIONS, assertCanSubscribe, chatFetch, decideFromChat, decodeRef, describeRef,
  encodeRef, findItem, firstSeen, helpText, identityPrincipal, itemNo, linkByCode, linkByEmail, notLinkedText, parseCommand, parseIntakeForm,
  pendingFor, quickRequest, statusText, submitFromChat, type DecisionRef, type Described
} from './service.js';

/**
 * Microsoft Teams bot (Bot Framework). Inbound activities carry a Bot Framework JWT; replies and
 * proactive approval cards go to the conversation's serviceUrl with a bot token. Approve and
 * reject use Adaptive Card Universal Actions (Action.Execute), answered synchronously with the
 * updated card, so the card in the channel always shows the outcome.
 */
const BF_ISSUER = 'https://api.botframework.com';
const BF_JWKS = 'https://login.botframework.com/v1/.well-known/keys';
let keyResolver: JWTVerifyGetKey | null = null;
export function setTeamsKeysForTests(k: JWTVerifyGetKey | null): void { keyResolver = k; }
const keys = (): JWTVerifyGetKey => (keyResolver ??= createRemoteJWKSet(new URL(BF_JWKS)));

/** Bot Connector endpoints Teams uses (the serviceUrl of each activity). */
export const isTeamsServiceHost = (h: string) =>
  h === 'smba.trafficmanager.net' || h.endsWith('.botframework.com') || h.endsWith('.teams.microsoft.com') || h === 'smba.infra.gcc.teams.microsoft.com';

export async function verifyTeamsToken(authorization: string | undefined, appId: string, serviceUrl: string | undefined): Promise<void> {
  const token = authorization?.replace(/^bearer\s+/i, '').trim();
  if (!token) throw unauthorized('Missing Bot Framework token');
  let payload: any;
  try {
    ({ payload } = await jwtVerify(token, keys(), { issuer: BF_ISSUER, audience: appId, clockTolerance: 300 }));
  } catch {
    throw unauthorized('Invalid Bot Framework token');
  }
  if (serviceUrl && payload.serviceurl && String(payload.serviceurl).replace(/\/+$/, '') !== serviceUrl.replace(/\/+$/, '')) throw unauthorized('Token serviceUrl does not match the activity');
}

const botTokens = new Map<string, { token: string; exp: number }>();
async function botToken(app: any, tenantId: string): Promise<string> {
  const password = await resolveCredential(app.bot_token_ref, tenantId);
  const authority = app.settings?.aad_tenant_id && app.settings?.single_tenant ? app.settings.aad_tenant_id : 'botframework.com';
  const key = `${app.app_id}|${authority}`;
  const hit = botTokens.get(key);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const res = await chatFetch(`https://login.microsoftonline.com/${encodeURIComponent(authority)}/oauth2/v2.0/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: app.external_id, client_secret: password, scope: 'https://api.botframework.com/.default' }).toString()
  }, (h) => h === 'login.microsoftonline.com');
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error(`Bot token request failed (${res.status})`);
  botTokens.set(key, { token: j.access_token, exp: Date.now() + Number(j.expires_in ?? 3600) * 1000 });
  return j.access_token;
}

export interface ConversationRef { service_url: string; conversation_id: string; tenant_id?: string | null }
export const conversationOf = (a: any): ConversationRef => ({ service_url: a.serviceUrl, conversation_id: a.conversation?.id, tenant_id: a.channelData?.tenant?.id ?? a.conversation?.tenantId ?? null });

async function connector(app: any, tenantId: string, method: 'GET' | 'POST', ref: ConversationRef, path: string, body?: unknown): Promise<any> {
  const base = ref.service_url.replace(/\/+$/, '');
  const res = await chatFetch(`${base}/v3/conversations/${encodeURIComponent(ref.conversation_id)}${path}`, {
    method, headers: { 'content-type': 'application/json', authorization: `Bearer ${await botToken(app, tenantId)}` }, ...(body ? { body: JSON.stringify(body) } : {})
  }, isTeamsServiceHost);
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Teams connector ${method} ${path || '/'} failed (${res.status})`);
  return j;
}

export async function teamsSend(app: any, tenantId: string, ref: ConversationRef, activity: Record<string, unknown>, replyToId?: string): Promise<void> {
  await connector(app, tenantId, 'POST', ref, replyToId ? `/activities/${encodeURIComponent(replyToId)}` : '/activities', { type: 'message', ...activity });
}

const cardAttachment = (content: any) => ({ attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content }] });
const card = (body: any[], actions: any[] = []) => ({ $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4', body, actions });
const choices = (list: { value: string; label: string }[]) => list.map((o) => ({ title: o.label, value: o.value }));

export function intakeFormCard(): any {
  return card([
    { type: 'TextBlock', text: 'Request an AI agent', weight: 'Bolder', size: 'Medium' },
    { type: 'Input.Text', id: 'title', label: 'Name', isRequired: true, maxLength: 200, placeholder: 'e.g. Invoice matching assistant' },
    { type: 'Input.Text', id: 'description', label: 'What should it do, and for whom?', isMultiline: true, maxLength: 3000 },
    { type: 'Input.ChoiceSet', id: 'category', label: 'Type of agent', value: 'TASK', choices: choices(CATEGORY_OPTIONS) },
    { type: 'Input.ChoiceSet', id: 'data_classes', label: 'Data it will use', isMultiSelect: true, choices: choices(DATA_CLASS_OPTIONS) },
    { type: 'Input.ChoiceSet', id: 'autonomy_level', label: 'How independently will it act?', choices: choices(AUTONOMY_OPTIONS) },
    { type: 'Input.Toggle', id: 'external_actions', title: 'It will change records or act in other systems', valueOn: 'true', valueOff: 'false', value: 'false' },
    { type: 'Input.ChoiceSet', id: 'user_population', label: 'Who will use it?', choices: choices(POPULATION_OPTIONS) }
  ], [{ type: 'Action.Submit', title: 'Submit request', data: { action: 'intake_submit' } }]);
}

export function approvalCard(d: Described, ref: DecisionRef): any {
  return card([
    { type: 'TextBlock', text: d.title, weight: 'Bolder', wrap: true },
    ...d.lines.map((l) => ({ type: 'TextBlock', text: l, wrap: true, spacing: 'Small', isSubtle: true })),
    { type: 'Input.Text', id: 'comment', placeholder: 'Comment (required to reject)', isMultiline: true, maxLength: 2000 }
  ], [
    { type: 'Action.Execute', title: 'Approve', verb: 'approve', style: 'positive', data: { ref: encodeRef(ref) } },
    { type: 'Action.Execute', title: 'Reject', verb: 'reject', style: 'destructive', data: { ref: encodeRef(ref) } },
    { type: 'Action.OpenUrl', title: 'Open', url: d.link }
  ]);
}

export const resultCard = (d: Described, outcome: string) => card([
  { type: 'TextBlock', text: d.title, weight: 'Bolder', wrap: true },
  ...d.lines.map((l) => ({ type: 'TextBlock', text: l, wrap: true, spacing: 'Small', isSubtle: true })),
  { type: 'TextBlock', text: outcome, wrap: true, color: /^Rejected/.test(outcome) ? 'Attention' : 'Good' }
], [{ type: 'Action.OpenUrl', title: 'Open', url: d.link }]);

export const approvalAttachment = (d: Described, ref: DecisionRef) => cardAttachment(approvalCard(d, ref));

async function teamsUser(db: Db, tenantId: string, app: any, a: any): Promise<Principal | null> {
  const userId = a.from?.aadObjectId ?? a.from?.id;
  if (!userId) return null;
  const p = await identityPrincipal(db, tenantId, app, userId);
  if (p) return p;
  // First contact: read the member's email from the conversation roster.
  const member = await connector(app, tenantId, 'GET', conversationOf(a), `/members/${encodeURIComponent(a.from.id)}`).catch(() => null);
  return linkByEmail(db, tenantId, app, userId, member?.email ?? member?.userPrincipalName, member?.name ?? a.from?.name);
}

const invokeCard = (content: any) => ({ statusCode: 200, type: 'application/vnd.microsoft.card.adaptive', value: content });
const invokeMessage = (text: string) => ({ statusCode: 200, type: 'application/vnd.microsoft.activity.message', value: text });
const errText = (e: unknown) => (e instanceof Problem ? e.detail ?? e.title : 'Something went wrong. Try again or use the console.');

/**
 * Handle one activity. Returns the HTTP body for invoke activities; message replies are sent
 * through the connector.
 */
export async function handleTeamsActivity(db: Db, tenantId: string, app: any, a: any): Promise<any> {
  const aadTenant = a.channelData?.tenant?.id ?? a.conversation?.tenantId;
  if (app.settings?.aad_tenant_id && aadTenant && aadTenant !== app.settings.aad_tenant_id) throw unauthorized('Unknown Microsoft Entra tenant');
  if (a.id && !(await firstSeen(db, tenantId, app.app_id, `act:${a.conversation?.id}:${a.id}`))) return a.type === 'invoke' ? invokeMessage('Already handled') : undefined;
  const conv = conversationOf(a);

  if (a.type === 'conversationUpdate') {
    // When the bot is added to a team channel and no approvals channel is set yet, use it.
    const added = (a.membersAdded ?? []).some((m: any) => m.id === a.recipient?.id);
    if (added && a.conversation?.conversationType === 'channel' && !app.settings?.approvals_conversation) {
      await db.query(`UPDATE chat_app SET settings = settings || jsonb_build_object('approvals_conversation', $2::jsonb) WHERE app_id = $1`, [app.app_id, JSON.stringify(conv)]);
    }
    return undefined;
  }

  if (a.type === 'invoke' && a.name === 'adaptiveCard/action') {
    const action = a.value?.action ?? {};
    if (!['approve', 'reject'].includes(action.verb)) return invokeMessage('Unknown action');
    const p = await teamsUser(db, tenantId, app, a);
    if (!p) return invokeMessage(notLinkedText('Teams'));
    let ref: DecisionRef;
    try { ref = decodeRef(action.data?.ref); } catch { return invokeMessage('This card is no longer valid'); }
    const comment = typeof action.data?.comment === 'string' ? action.data.comment.trim() : '';
    if (action.verb === 'reject' && comment.length < 3) return invokeMessage('Write a reason in the comment box, then choose Reject.');
    const d = await describeRef(db, ref);
    if (!d.open) return invokeCard(resultCard(d, `Already decided: ${d.status}`));
    try {
      const outcome = await decideFromChat(db, tenantId, app, p, ref, action.verb === 'approve' ? 'approved' : 'rejected', comment || null);
      return invokeCard(resultCard(await describeRef(db, ref), outcome));
    } catch (e) {
      if (e instanceof Problem && e.status < 500) return invokeMessage(errText(e));
      throw e;
    }
  }

  if (a.type !== 'message') return undefined;
  const reply = (activity: Record<string, unknown>) => teamsSend(app, tenantId, conv, activity, a.id);
  const userId = a.from?.aadObjectId ?? a.from?.id;
  try {
    // Submitted request form.
    if (a.value?.action === 'intake_submit') {
      const p = await teamsUser(db, tenantId, app, a);
      if (!p) return void (await reply({ text: notLinkedText('Teams') }));
      const v = a.value;
      const parsed = parseIntakeForm({ ...v, data_classes: typeof v.data_classes === 'string' && v.data_classes ? v.data_classes.split(',') : undefined,
        autonomy_level: v.autonomy_level === '' ? undefined : v.autonomy_level, user_population: v.user_population || undefined });
      if (!parsed.form) return void (await reply({ text: `Please fix: ${Object.values(parsed.errors!).join('. ')}` }));
      const item = await submitFromChat(db, tenantId, app, p, parsed.form, { conversation: conv, user_id: userId, reply_to: a.replyToId ?? a.id });
      return void (await reply({ text: `Request ${itemNo(item)} submitted. ${statusText(item)} I will post updates here.` }));
    }
    const { cmd, arg } = parseCommand(a.text);
    if (cmd === 'help') return void (await reply({ text: helpText('').replace(/\*/g, '**'), textFormat: 'markdown' }));
    if (cmd === 'link') {
      const p = await linkByCode(db, tenantId, app, userId, arg, a.from?.name);
      return void (await reply({ text: `Connected. You are ${p.name} in the console.` }));
    }
    const p = await teamsUser(db, tenantId, app, a);
    if (!p) return void (await reply({ text: notLinkedText('Teams') }));
    if (cmd === 'status') return void (await reply({ text: statusText(await findItem(db, arg)) }));
    if (cmd === 'subscribe') {
      assertCanSubscribe(p);
      await db.query(`UPDATE chat_app SET settings = settings || jsonb_build_object('approvals_conversation', $2::jsonb) WHERE app_id = $1`, [app.app_id, JSON.stringify(conv)]);
      return void (await reply({ text: 'Approval requests will be posted in this conversation.' }));
    }
    if (cmd === 'approvals') {
      const refs = await pendingFor(db, p, 5);
      if (!refs.length) return void (await reply({ text: 'Nothing is waiting for you.' }));
      const attachments = [];
      for (const r of refs) attachments.push(...approvalAttachment(await describeRef(db, r), r).attachments);
      return void (await reply({ text: `${refs.length} waiting for you`, attachmentLayout: 'list', attachments }));
    }
    const quick = quickRequest(arg);
    if (!quick) return void (await reply(cardAttachment(intakeFormCard())));
    const parsed = parseIntakeForm(quick);
    if (!parsed.form) return void (await reply({ text: Object.values(parsed.errors!).join('. ') }));
    const item = await submitFromChat(db, tenantId, app, p, parsed.form, { conversation: conv, user_id: userId, reply_to: a.id });
    return void (await reply({ text: `Request ${itemNo(item)} submitted. ${statusText(item)} I will post updates here.` }));
  } catch (e) {
    if (e instanceof Problem && e.status < 500) { await reply({ text: errText(e) }); return undefined; }
    throw e;
  }
}
