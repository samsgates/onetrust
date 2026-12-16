import type { Db } from '../../db/pool.js';
import { hmacSha256, safeEqual } from '../../lib/crypto.js';
import { Problem, unauthorized } from '../../lib/errors.js';
import { resolveCredential } from '../integrations/credentials.js';
import {
  AUTONOMY_OPTIONS, CATEGORY_OPTIONS, DATA_CLASS_OPTIONS, POPULATION_OPTIONS, assertCanSubscribe, chatFetch, decideFromChat, decodeRef, describeRef,
  encodeRef, findItem, firstSeen, helpText, identityPrincipal, itemNo, linkByCode, linkByEmail, notLinkedText, parseCommand, parseIntakeForm,
  pendingFor, quickRequest, statusText, submitFromChat, type DecisionRef, type Described
} from './service.js';
import type { Principal } from '../../auth/rbac.js';

/**
 * Slack app: a slash command (request, status, approvals, link), a request modal, and approve or
 * reject buttons on approval cards. Requests are verified with the app's signing secret
 * (https://api.slack.com/authentication/verifying-requests-from-slack).
 */
const SLACK_HOSTS = (h: string) => h === 'slack.com' || h === 'hooks.slack.com';

export function verifySlackSignature(secret: string, timestamp: string | undefined, signature: string | undefined, rawBody: string, now = Date.now()): void {
  const ts = Number(timestamp);
  if (!timestamp || !Number.isFinite(ts) || Math.abs(now / 1000 - ts) > 300) throw unauthorized('Stale or missing Slack request timestamp');
  const expected = `v0=${hmacSha256(secret, `v0:${timestamp}:${rawBody}`)}`;
  if (!signature || !safeEqual(expected, signature)) throw unauthorized('Invalid Slack signature');
}

export async function slackApi(app: any, tenantId: string, method: string, body: Record<string, unknown>): Promise<any> {
  if (!app.bot_token_ref) return null;
  const token = await resolveCredential(app.bot_token_ref, tenantId);
  const res = await chatFetch(`https://slack.com/api/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` }, body: JSON.stringify(body)
  }, SLACK_HOSTS);
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || j.ok === false) throw new Error(`Slack ${method} failed: ${j.error ?? res.status}`);
  return j;
}

async function respond(responseUrl: string | undefined, body: Record<string, unknown>): Promise<void> {
  if (!responseUrl) return;
  const res = await chatFetch(responseUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, (h) => h === 'hooks.slack.com');
  await res.body?.cancel().catch(() => undefined);
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const plain = (text: string) => ({ type: 'plain_text', text: text.slice(0, 150), emoji: true });
const opts = (list: { value: string; label: string }[]) => list.map((o) => ({ text: plain(o.label), value: o.value }));

export function approvalBlocks(d: Described, ref: DecisionRef): any[] {
  return [
    { type: 'section', text: { type: 'mrkdwn', text: `*${esc(d.title)}*\n${d.lines.map(esc).join('\n')}` } },
    { type: 'actions', block_id: 'decision', elements: [
      { type: 'button', action_id: 'decide_approve', style: 'primary', text: plain('Approve'), value: encodeRef(ref) },
      { type: 'button', action_id: 'decide_reject', style: 'danger', text: plain('Reject'), value: encodeRef(ref) },
      { type: 'button', action_id: 'open_console', text: plain('Open'), url: d.link }
    ] }
  ];
}

export const resultBlocks = (d: Described, outcome: string) => [
  { type: 'section', text: { type: 'mrkdwn', text: `*${esc(d.title)}*\n${d.lines.map(esc).join('\n')}` } },
  { type: 'context', elements: [{ type: 'mrkdwn', text: esc(outcome) }] }
];

function intakeModal(meta: Record<string, unknown>): any {
  const input = (block_id: string, label: string, element: any, optional = false) => ({ type: 'input', block_id, optional, label: plain(label), element: { ...element, action_id: 'v' } });
  return {
    type: 'modal', callback_id: 'intake_request', private_metadata: JSON.stringify(meta).slice(0, 3000),
    title: plain('Request an AI agent'), submit: plain('Submit'), close: plain('Cancel'),
    blocks: [
      input('title', 'Name', { type: 'plain_text_input', max_length: 200, placeholder: plain('e.g. Invoice matching assistant') }),
      input('description', 'What should it do, and for whom?', { type: 'plain_text_input', multiline: true, max_length: 3000 }, true),
      input('category', 'Type of agent', { type: 'static_select', options: opts(CATEGORY_OPTIONS), initial_option: opts(CATEGORY_OPTIONS).find((o) => o.value === 'TASK') }),
      input('data_classes', 'Data it will use', { type: 'multi_static_select', options: opts(DATA_CLASS_OPTIONS) }, true),
      input('autonomy_level', 'How independently will it act?', { type: 'static_select', options: opts(AUTONOMY_OPTIONS) }, true),
      input('external_actions', 'Will it change records or act in other systems?', { type: 'radio_buttons', options: opts([{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }]) }, true),
      input('user_population', 'Who will use it?', { type: 'static_select', options: opts(POPULATION_OPTIONS) }, true)
    ]
  };
}

function rejectModal(ref: DecisionRef, responseUrl: string | undefined, title: string): any {
  return {
    type: 'modal', callback_id: 'reject_reason', private_metadata: JSON.stringify({ ref: encodeRef(ref), response_url: responseUrl }),
    title: plain('Reject'), submit: plain('Reject'), close: plain('Cancel'),
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `*${esc(title)}*` } },
      { type: 'input', block_id: 'reason', label: plain('Reason'), element: { type: 'plain_text_input', action_id: 'v', multiline: true, min_length: 3, max_length: 2000 } }
    ]
  };
}

/** Read Slack view state into a plain form object. */
export function viewValues(view: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [block, actions] of Object.entries<any>(view?.state?.values ?? {})) {
    const a = actions?.v;
    if (!a) continue;
    if (a.type === 'plain_text_input') { if (a.value != null) out[block] = a.value; }
    else if (a.type === 'static_select' || a.type === 'radio_buttons') { if (a.selected_option) out[block] = a.selected_option.value; }
    else if (a.type === 'multi_static_select') out[block] = (a.selected_options ?? []).map((o: any) => o.value);
  }
  return out;
}

async function slackUser(db: Db, tenantId: string, app: any, userId: string): Promise<Principal | null> {
  const p = await identityPrincipal(db, tenantId, app, userId);
  if (p) return p;
  // First contact: match the Slack profile email to a console user (needs users:read.email).
  const info = await slackApi(app, tenantId, 'users.info', { user: userId }).catch(() => null);
  const profile = info?.user?.profile;
  return linkByEmail(db, tenantId, app, userId, profile?.email, profile?.real_name ?? info?.user?.name);
}

const ephemeral = (text: string, blocks?: any[]) => ({ response_type: 'ephemeral', text, ...(blocks ? { blocks } : {}) });
const errText = (e: unknown) => (e instanceof Problem ? e.detail ?? e.title : 'Something went wrong. Try again or use the console.');

/** Slash command. Returns the immediate (ephemeral) reply. */
export async function handleSlackCommand(db: Db, tenantId: string, app: any, f: URLSearchParams): Promise<any> {
  if (app.external_id && f.get('team_id') !== app.external_id) throw unauthorized('Unknown Slack workspace');
  const userId = f.get('user_id') ?? '';
  const prefix = `${f.get('command') ?? '/agents'} `;
  const { cmd, arg } = parseCommand(f.get('text'));
  try {
    if (cmd === 'help') return ephemeral(helpText(prefix));
    if (cmd === 'link') {
      const p = await linkByCode(db, tenantId, app, userId, arg, f.get('user_name'));
      return ephemeral(`Connected. You are ${p.name} in the console.`);
    }
    const p = await slackUser(db, tenantId, app, userId);
    if (!p) return ephemeral(notLinkedText('Slack'));
    if (cmd === 'status') return ephemeral(statusText(await findItem(db, arg)));
    if (cmd === 'subscribe') {
      assertCanSubscribe(p);
      await db.query(`UPDATE chat_app SET settings = settings || jsonb_build_object('approvals_channel', $2::text) WHERE app_id = $1`, [app.app_id, f.get('channel_id')]);
      return ephemeral('Approval requests will be posted in this channel. Invite the app here if it is not a member yet.');
    }
    if (cmd === 'approvals') {
      const refs = await pendingFor(db, p, 5);
      if (!refs.length) return ephemeral('Nothing is waiting for you.');
      const blocks: any[] = [];
      for (const r of refs) blocks.push(...approvalBlocks(await describeRef(db, r), r), { type: 'divider' });
      return ephemeral(`${refs.length} waiting for you`, blocks);
    }
    // request
    const quick = quickRequest(arg);
    if (!quick) {
      if (app.bot_token_ref && f.get('trigger_id')) {
        await slackApi(app, tenantId, 'views.open', { trigger_id: f.get('trigger_id'), view: intakeModal({ channel_id: f.get('channel_id') }) });
        return undefined;
      }
      return ephemeral(`Describe the agent: ${prefix}request <name> | <what it does>`);
    }
    const parsed = parseIntakeForm(quick);
    if (!parsed.form) return ephemeral(Object.values(parsed.errors!).join('. '));
    const item = await submitFromChat(db, tenantId, app, p, parsed.form, { channel_id: f.get('channel_id'), user_id: userId });
    return ephemeral(`Request ${itemNo(item)} submitted. ${statusText(item)} I will post updates here.`);
  } catch (e) {
    if (e instanceof Problem && e.status < 500) return ephemeral(errText(e));
    throw e;
  }
}

/** Interactivity: modal submissions and button clicks. */
export async function handleSlackInteraction(db: Db, tenantId: string, app: any, payload: any): Promise<any> {
  if (app.external_id && (payload.team?.id ?? payload.user?.team_id) !== app.external_id) throw unauthorized('Unknown Slack workspace');
  const userId = payload.user?.id ?? '';
  const key = payload.type === 'view_submission' ? `view:${payload.view?.id}:${payload.view?.hash}` : `act:${payload.trigger_id ?? payload.action_ts ?? payload.actions?.[0]?.action_ts}`;
  if (!(await firstSeen(db, tenantId, app.app_id, key))) return {};
  const p = await slackUser(db, tenantId, app, userId);

  if (payload.type === 'view_submission') {
    const meta = (() => { try { return JSON.parse(payload.view?.private_metadata || '{}'); } catch { return {}; } })();
    if (!p) return { response_action: 'errors', errors: { [payload.view?.callback_id === 'reject_reason' ? 'reason' : 'title']: notLinkedText('Slack') } };
    if (payload.view?.callback_id === 'intake_request') {
      const parsed = parseIntakeForm(viewValues(payload.view));
      if (!parsed.form) return { response_action: 'errors', errors: parsed.errors };
      try {
        const channel = typeof meta.channel_id === 'string' && meta.channel_id ? meta.channel_id : userId;
        const item = await submitFromChat(db, tenantId, app, p, parsed.form, { channel_id: channel, user_id: userId });
        await slackApi(app, tenantId, 'chat.postEphemeral', { channel, user: userId, text: `Request ${itemNo(item)} submitted. ${statusText(item)}` })
          .catch(() => slackApi(app, tenantId, 'chat.postMessage', { channel: userId, text: `Request ${itemNo(item)} submitted. ${statusText(item)}` }).catch(() => undefined));
        return { response_action: 'clear' };
      } catch (e) {
        if (e instanceof Problem && e.status < 500) return { response_action: 'errors', errors: { title: errText(e) } };
        throw e;
      }
    }
    if (payload.view?.callback_id === 'reject_reason') {
      const reason = String(viewValues(payload.view).reason ?? '').trim();
      if (reason.length < 3) return { response_action: 'errors', errors: { reason: 'Give a reason of at least 3 characters' } };
      const ref = decodeRef(meta.ref);
      try {
        const outcome = await decideFromChat(db, tenantId, app, p, ref, 'rejected', reason);
        await respond(meta.response_url, { replace_original: true, text: outcome, blocks: resultBlocks(await describeRef(db, ref), outcome) }).catch(() => undefined);
        return { response_action: 'clear' };
      } catch (e) {
        if (e instanceof Problem && e.status < 500) return { response_action: 'errors', errors: { reason: errText(e) } };
        throw e;
      }
    }
    return {};
  }

  if (payload.type === 'block_actions') {
    const action = payload.actions?.[0];
    if (!action || !['decide_approve', 'decide_reject'].includes(action.action_id)) return {};
    const responseUrl: string | undefined = payload.response_url;
    if (!p) { await respond(responseUrl, { response_type: 'ephemeral', replace_original: false, text: notLinkedText('Slack') }); return {}; }
    const ref = decodeRef(action.value);
    const d = await describeRef(db, ref);
    if (!d.open) {
      await respond(responseUrl, { replace_original: true, text: `Already decided (${d.status})`, blocks: resultBlocks(d, `Already decided: ${d.status}`) });
      return {};
    }
    if (action.action_id === 'decide_reject' && app.bot_token_ref && payload.trigger_id) {
      await slackApi(app, tenantId, 'views.open', { trigger_id: payload.trigger_id, view: rejectModal(ref, responseUrl, d.title) });
      return {};
    }
    try {
      const outcome = await decideFromChat(db, tenantId, app, p, ref, action.action_id === 'decide_approve' ? 'approved' : 'rejected');
      await respond(responseUrl, { replace_original: true, text: outcome, blocks: resultBlocks(await describeRef(db, ref), outcome) });
    } catch (e) {
      if (!(e instanceof Problem) || e.status >= 500) throw e;
      await respond(responseUrl, { response_type: 'ephemeral', replace_original: false, text: errText(e) });
    }
    return {};
  }
  return {};
}

/** Post a message (worker side). Returns false when the app has no bot token. */
export async function slackPost(app: any, tenantId: string, body: Record<string, unknown>): Promise<boolean> {
  if (!app.bot_token_ref) return false;
  await slackApi(app, tenantId, 'chat.postMessage', body);
  return true;
}
