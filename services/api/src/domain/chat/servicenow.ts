import { z } from 'zod';
import type { Db } from '../../db/pool.js';
import { one } from '../../db/pool.js';
import { hmacSha256, safeEqual } from '../../lib/crypto.js';
import { badRequest, forbidden, notFound, unauthorized } from '../../lib/errors.js';
import { parse } from '../../http/context.js';
import { resolveCredential } from '../integrations/credentials.js';
import { getItem } from '../intake/service.js';
import { canDecideTask } from '../intake/decisions.js';
import { can } from '../../auth/rbac.js';
import {
  chatFetch, chatIntakeForm, consoleUrl, decideFromChat, firstSeen, findItem, itemNo, principalForEmail, statusText, submitFromChat, withSavepoint
} from './service.js';

/**
 * ServiceNow: a catalog item ("Request an AI agent") whose flow posts the request here, and an
 * approval business rule that posts decisions made in ServiceNow. Both are signed with the
 * app's shared secret: x-signature = hex HMAC-SHA256(secret, "<x-timestamp>.<raw body>"), the
 * same scheme as outbound webhooks. Status changes are written back to the record's work notes.
 */
export function verifyServiceNowSignature(secret: string, timestamp: string | undefined, signature: string | undefined, rawBody: string, now = Date.now()): void {
  const ts = Number(timestamp);
  if (!timestamp || !Number.isFinite(ts) || Math.abs(now / 1000 - ts) > 300) throw unauthorized('Stale or missing x-timestamp');
  const expected = hmacSha256(secret, `${timestamp}.${rawBody}`);
  const given = (signature ?? '').replace(/^sha256=/, '');
  if (!given || !safeEqual(expected, given)) throw unauthorized('Invalid x-signature');
}

const sysId = z.string().regex(/^[0-9a-f]{32}$/i, 'sys_id must be a 32 character hex id');
const table = z.string().regex(/^[a-z][a-z0-9_]{1,79}$/).default('sc_req_item');

export const snIntakeBody = chatIntakeForm.extend({
  sys_id: sysId,
  number: z.string().max(40).optional(),
  table,
  requested_by_email: z.string().email(),
  answers: z.record(z.string(), z.unknown()).default({})
});

export const snDecisionBody = z.object({
  item: z.string().max(60).optional(),
  sys_id: sysId.optional(),
  approver_email: z.string().email(),
  decision: z.enum(['approved', 'rejected']),
  review_kind: z.string().regex(/^[a-z_]{2,20}$/).optional(),
  comment: z.string().max(2000).optional(),
  approval_sys_id: z.string().max(40).optional()
});

export const snStatusBody = z.object({ item: z.string().max(60).optional(), sys_id: sysId.optional() });

async function itemFor(db: Db, b: { item?: string; sys_id?: string }): Promise<any> {
  if (b.item) return findItem(db, b.item);
  if (b.sys_id) {
    const r = await one(db, `SELECT item_id FROM intake_item WHERE source_app = 'servicenow' AND source_ref = $1 ORDER BY created_at DESC LIMIT 1`, [`servicenow:${b.sys_id.toLowerCase()}`]);
    if (r) return getItem(db, r.item_id);
  }
  throw notFound('Intake item');
}

export function snView(item: any) {
  return {
    item_id: item.item_id, number: itemNo(item), title: item.title, status: item.status, stage: item.stage, lane: item.lane, tier: item.proposed_tier,
    completeness: Number(item.completeness), decision_reason: item.decision_reason ?? null,
    open_reviews: (item.tasks ?? []).filter((t: any) => t.status === 'open').map((t: any) => ({ kind: t.review_kind, due_at: t.due_at })),
    summary: statusText(item), link: consoleUrl(`/intake?item=${item.item_id}`)
  };
}

export async function handleServiceNowIntake(db: Db, tenantId: string, app: any, body: unknown): Promise<any> {
  const b = parse(snIntakeBody, body, 'request body');
  const requester = await principalForEmail(db, tenantId, b.requested_by_email);
  // A requester without intake rights in the console still gets the request recorded; the app
  // (the ServiceNow catalog) is the channel that made it.
  const p = requester && can(requester, 'intake:submit') ? requester : null;
  const item = await submitFromChat(db, tenantId, app, p, b, {
    sys_id: b.sys_id.toLowerCase(), number: b.number ?? null, table: b.table, requester_email: b.requested_by_email
  }, { sourceRef: `servicenow:${b.sys_id.toLowerCase()}`, answers: b.answers });
  return snView(item);
}

/**
 * A decision made in ServiceNow. With review_kind, that review task is decided. Without it, every
 * open review the approver is entitled to decide is decided, and an item already in Approval
 * with no open reviews is approved or rejected as a whole.
 */
export async function handleServiceNowDecision(db: Db, tenantId: string, app: any, body: unknown): Promise<any> {
  const b = parse(snDecisionBody, body, 'request body');
  if (b.approval_sys_id && !(await firstSeen(db, tenantId, app.app_id, `approval:${b.approval_sys_id}:${b.decision}`))) {
    return { ...snView(await itemFor(db, b)), duplicate: true };
  }
  const p = await principalForEmail(db, tenantId, b.approver_email);
  if (!p) throw forbidden(`No active console user has the email ${b.approver_email}`);
  const item = await itemFor(db, b);
  if (item.status !== 'open') throw badRequest(`${itemNo(item)} is already ${item.status}`);
  const outcomes: string[] = [];
  await withSavepoint(db, async () => {
    if (b.review_kind) {
      outcomes.push(await decideFromChat(db, tenantId, app, p, { type: 'intake_task', item_id: item.item_id, kind: b.review_kind }, b.decision, b.comment));
      return;
    }
    const mine = item.tasks.filter((t: any) => t.status === 'open' && canDecideTask(p, t.review_kind, t));
    if (mine.length) {
      for (const t of mine) {
        const cur = await getItem(db, item.item_id);
        if (cur.status !== 'open') break;
        outcomes.push(await decideFromChat(db, tenantId, app, p, { type: 'intake_task', item_id: item.item_id, kind: t.review_kind }, b.decision, b.comment));
      }
      return;
    }
    if (item.stage === 'Approval' && !item.tasks.some((t: any) => t.status === 'open')) {
      outcomes.push(await decideFromChat(db, tenantId, app, p, { type: 'intake', item_id: item.item_id }, b.decision, b.comment));
      return;
    }
    throw forbidden(`${p.name} has no open review on ${itemNo(item)}`);
  });
  return { ...snView(await getItem(db, item.item_id)), outcomes };
}

export async function handleServiceNowStatus(db: Db, _tenantId: string, _app: any, body: unknown): Promise<any> {
  return snView(await itemFor(db, parse(snStatusBody, body, 'request body')));
}

/** Write a status note back to the ServiceNow record (worker side). */
export async function serviceNowWorkNote(app: any, tenantId: string, meta: any, text: string, extra: Record<string, unknown> = {}): Promise<boolean> {
  if (!app.bot_token_ref || !app.external_id || !meta?.sys_id) return false;
  const instance = new URL(app.external_id);
  const cred = await resolveCredential(app.bot_token_ref, tenantId);
  const auth = cred.includes(':') ? `Basic ${Buffer.from(cred).toString('base64')}` : `Bearer ${cred}`;
  const tbl = /^[a-z][a-z0-9_]{1,79}$/.test(meta.table ?? '') ? meta.table : 'sc_req_item';
  const res = await chatFetch(`${instance.origin}/api/now/table/${tbl}/${encodeURIComponent(meta.sys_id)}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: auth },
    body: JSON.stringify({ work_notes: text, ...extra })
  }, (h) => h === instance.hostname.toLowerCase());
  await res.body?.cancel().catch(() => undefined);
  if (!res.ok) throw new Error(`ServiceNow update failed (${res.status})`);
  return true;
}
