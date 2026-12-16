import type { Db } from '../../db/pool.js';
import { one, many } from '../../db/pool.js';
import { getItem } from '../intake/service.js';
import { describeRef, itemNo, statusText, type DecisionRef } from './service.js';
import { approvalBlocks, slackPost } from './slack.js';
import { approvalAttachment, teamsSend } from './teams.js';
import { serviceNowWorkNote } from './servicenow.js';
import type { ApprovalCardRef, IntakeUpdateEvent } from './queue.js';

/** Worker jobs: post approval cards, and send status updates back to where a request was made. */

async function postApprovalCard(db: Db, t: string, ref: ApprovalCardRef) {
  const dref: DecisionRef = ref.type === 'approval' ? { type: 'approval', request_id: ref.request_id } : { type: 'intake_task', item_id: ref.item_id, kind: ref.kind };
  const d = await describeRef(db, dref).catch(() => null);
  if (!d || !d.open) return { skipped: 'not open' };
  const apps = await many(db, `SELECT * FROM chat_app WHERE active AND allow_approvals AND kind IN ('slack','teams') ORDER BY created_at`);
  const results: any[] = [];
  for (const app of apps) {
    try {
      if (app.kind === 'slack') {
        const channel = app.settings?.approvals_channel;
        if (!channel) { results.push({ app: app.name, skipped: 'no approvals channel' }); continue; }
        const sent = await slackPost(app, t, { channel, text: d.title, blocks: approvalBlocks(d, dref), unfurl_links: false });
        results.push({ app: app.name, sent });
      } else {
        const conv = app.settings?.approvals_conversation;
        if (!conv?.service_url || !conv?.conversation_id) { results.push({ app: app.name, skipped: 'no approvals conversation' }); continue; }
        await teamsSend(app, t, conv, { summary: d.title, ...approvalAttachment(d, dref) });
        results.push({ app: app.name, sent: true });
      }
    } catch (e: any) {
      results.push({ app: app.name, error: String(e?.message ?? e).slice(0, 300) });
    }
  }
  if (results.length && results.every((r) => r.error)) throw new Error(`Approval card delivery failed: ${JSON.stringify(results).slice(0, 500)}`);
  return results;
}

const EVENT_TEXT: Record<IntakeUpdateEvent, string> = {
  reviews_opened: 'is now with reviewers',
  approved: 'was approved',
  rejected: 'was rejected',
  withdrawn: 'was withdrawn',
  onboarded: 'is onboarded and monitored'
};

async function sendIntakeUpdate(db: Db, t: string, p: { item_id: string; event: IntakeUpdateEvent }) {
  const item = await getItem(db, p.item_id);
  const meta = item.source_meta ?? {};
  const app = meta.app_id ? await one(db, `SELECT * FROM chat_app WHERE app_id = $1 AND active`, [meta.app_id]) : null;
  if (!app) return { skipped: 'no active app' };
  const text = `${itemNo(item)} "${item.title}" ${EVENT_TEXT[p.event] ?? p.event}. ${statusText(item)}`;
  if (app.kind === 'slack') {
    const channel = meta.channel_id || meta.user_id;
    if (!channel) return { skipped: 'no channel' };
    const mention = meta.user_id ? `<@${meta.user_id}> ` : '';
    return { sent: await slackPost(app, t, { channel, text: `${mention}${text}`, ...(meta.thread_ts ? { thread_ts: meta.thread_ts } : {}) }) };
  }
  if (app.kind === 'teams') {
    if (!meta.conversation?.service_url) return { skipped: 'no conversation' };
    await teamsSend(app, t, meta.conversation, { text }, meta.reply_to);
    return { sent: true };
  }
  // ServiceNow: work note, plus the platform state in a field the flow can read.
  const field = typeof app.settings?.state_field === 'string' && /^u_[a-z0-9_]{1,60}$/.test(app.settings.state_field) ? app.settings.state_field : null;
  return { sent: await serviceNowWorkNote(app, t, meta, text, field ? { [field]: item.status === 'open' ? item.stage : item.status } : {}) };
}

export const CHAT_HANDLERS = {
  'chat.approval_post': async (db: Db, t: string, p: ApprovalCardRef) => postApprovalCard(db, t, p),
  'chat.intake_update': async (db: Db, t: string, p: { item_id: string; event: IntakeUpdateEvent }) => sendIntakeUpdate(db, t, p)
};
