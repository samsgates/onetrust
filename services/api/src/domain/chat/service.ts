import { z } from 'zod';
import type { Db } from '../../db/pool.js';
import { one, many } from '../../db/pool.js';
import { config } from '../../config.js';
import { brand } from '../../brand.js';
import { buScope, hasRole, requirePerm, type Principal } from '../../auth/rbac.js';
import { rolesOf } from '../../auth/routes.js';
import { badRequest, forbidden, notFound } from '../../lib/errors.js';
import { randomBytes } from 'node:crypto';
import { sha256 } from '../../lib/crypto.js';
import { isUuid } from '../../lib/uuid.js';
import { assertSafeOutboundUrl } from '../../lib/outbound.js';
import { audit, type Actor } from '../../services/audit.js';
import { canDecideStep, decide, getApproval } from '../../services/approvals.js';
import { CATEGORIES } from '../registry/service.js';
import { getItem, submitIntake } from '../intake/service.js';
import { INTAKE_TEMPLATES } from '../intake/templates.js';
import { actorOf, approveIntakeAs, canDecideTask, decideIntakeTaskAs, rejectIntakeAs } from '../intake/decisions.js';

export type ChatKind = 'teams' | 'slack' | 'servicenow';
export const CHAT_KINDS = ['teams', 'slack', 'servicenow'] as const;
export const VIA: Record<ChatKind, string> = { slack: 'Slack', teams: 'Microsoft Teams', servicenow: 'ServiceNow' };

// ---------------------------------------------------------------------------------------------
// Outbound HTTP. Every call to Slack, Teams or ServiceNow goes through chatFetch, which only
// reaches the hosts each platform uses. Tests swap the transport.
// ---------------------------------------------------------------------------------------------
type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
const realFetch: FetchLike = (url, init) => fetch(url, init);
let transport: FetchLike = realFetch;
export function setChatFetchForTests(f: FetchLike | null): void { transport = f ?? realFetch; }

export async function chatFetch(url: string, init: RequestInit, allowedHost: (host: string) => boolean): Promise<Response> {
  let u: URL;
  try { u = new URL(url); } catch { throw badRequest('Invalid outbound URL'); }
  if (u.protocol !== 'https:' || !allowedHost(u.hostname.toLowerCase())) throw badRequest(`Outbound host ${u.hostname} is not allowed for this integration`);
  if (transport === realFetch) await assertSafeOutboundUrl(url, { resolveDns: true });
  return transport(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000), ...init });
}

// ---------------------------------------------------------------------------------------------
// Apps, identities and link codes
// ---------------------------------------------------------------------------------------------
export async function loadApp(db: Db, appId: string, kind: ChatKind): Promise<any> {
  if (!isUuid(appId)) throw notFound('Chat app');
  const app = await one(db, `SELECT * FROM chat_app WHERE app_id = $1 AND kind = $2 AND active`, [appId, kind]);
  if (!app) throw notFound('Chat app');
  return app;
}

export async function touchApp(db: Db, appId: string): Promise<void> {
  await db.query(`UPDATE chat_app SET last_event_at = now() WHERE app_id = $1 AND (last_event_at IS NULL OR last_event_at < now() - interval '1 minute')`, [appId]);
}

/** A console user as a principal, with the same roles a signed-in session would carry. */
export async function principalForUser(db: Db, tenantId: string, userId: string): Promise<Principal | null> {
  const u = await one(db, `SELECT user_id, email, display_name, person_id, status FROM app_user WHERE user_id = $1`, [userId]);
  if (!u || u.status !== 'active') return null;
  return { kind: 'user', id: u.user_id, name: u.display_name, email: u.email, tenantId, roles: await rolesOf(db, u.user_id), personId: u.person_id };
}

export async function principalForEmail(db: Db, tenantId: string, email: string | null | undefined): Promise<Principal | null> {
  if (!email) return null;
  const u = await one(db, `SELECT user_id FROM app_user WHERE lower(email) = lower($1) AND status = 'active'`, [email.trim()]);
  return u ? principalForUser(db, tenantId, u.user_id) : null;
}

export async function identityPrincipal(db: Db, tenantId: string, app: any, externalUserId: string): Promise<Principal | null> {
  const id = await one(db, `SELECT user_id FROM chat_identity WHERE app_id = $1 AND external_user_id = $2`, [app.app_id, externalUserId]);
  return id ? principalForUser(db, tenantId, id.user_id) : null;
}

async function saveIdentity(db: Db, tenantId: string, app: any, externalUserId: string, userId: string, via: 'email' | 'code', displayName?: string | null): Promise<void> {
  await db.query(`INSERT INTO chat_identity (tenant_id, app_id, external_user_id, user_id, display_name, linked_via) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (app_id, external_user_id) DO UPDATE SET user_id = EXCLUDED.user_id, display_name = EXCLUDED.display_name, linked_via = EXCLUDED.linked_via, linked_at = now()`,
  [tenantId, app.app_id, externalUserId, userId, displayName ?? null, via]);
  await audit(db, tenantId, { type: 'user', id: userId }, { action: 'chat.identity_linked', subjectType: 'chat_app', subjectId: app.app_id, payload: { kind: app.kind, external_user_id: externalUserId, via } });
}

/** Link by the email address the platform reports for the user (Slack profile, Teams roster). */
export async function linkByEmail(db: Db, tenantId: string, app: any, externalUserId: string, email: string | null | undefined, displayName?: string | null): Promise<Principal | null> {
  const p = await principalForEmail(db, tenantId, email);
  if (!p) return null;
  await saveIdentity(db, tenantId, app, externalUserId, p.id, 'email', displayName);
  return p;
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export async function createLinkCode(db: Db, tenantId: string, userId: string): Promise<{ code: string; expires_at: string }> {
  const bytes = randomBytes(8);
  const code = Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  const expires = new Date(Date.now() + 15 * 60_000);
  await db.query(`DELETE FROM chat_link_code WHERE user_id = $1`, [userId]);
  await db.query(`INSERT INTO chat_link_code (tenant_id, code_hash, user_id, expires_at) VALUES ($1,$2,$3,$4)`, [tenantId, sha256(code), userId, expires]);
  return { code, expires_at: expires.toISOString() };
}

/** Link with a one-time code generated in the console ("link ABCD2345"). */
export async function linkByCode(db: Db, tenantId: string, app: any, externalUserId: string, code: string, displayName?: string | null): Promise<Principal> {
  const norm = code.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const row = norm.length === 8
    ? await one(db, `UPDATE chat_link_code SET used_at = now() WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`, [sha256(norm)])
    : null;
  if (!row) throw badRequest('That link code is not valid or has expired. Create a new one in the console under Intake, Connect chat account.');
  const p = await principalForUser(db, tenantId, row.user_id);
  if (!p) throw forbidden('The console account for this code is disabled');
  await saveIdentity(db, tenantId, app, externalUserId, p.id, 'code', displayName);
  return p;
}

/** Each inbound event is handled once; returns false for a retry or replay. */
export async function firstSeen(db: Db, tenantId: string, appId: string, key: string): Promise<boolean> {
  const r = await db.query(`INSERT INTO chat_event (tenant_id, app_id, event_key) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [tenantId, appId, key.slice(0, 300)]);
  return (r.rowCount ?? 0) === 1;
}

/**
 * Run fn in a savepoint. Chat handlers turn rule failures into a reply instead of an HTTP error,
 * so a failure half way through a decision must not leave partial writes to be committed.
 */
export async function withSavepoint<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  await db.query('SAVEPOINT chat_action');
  try {
    const out = await fn();
    await db.query('RELEASE SAVEPOINT chat_action');
    return out;
  } catch (e) {
    await db.query('ROLLBACK TO SAVEPOINT chat_action');
    throw e;
  }
}

export const consoleUrl = (path: string) => `${config().PUBLIC_BASE_URL.replace(/\/+$/, '')}${path}`;
export const notLinkedText = (via: string) =>
  `Your ${via} account is not connected to ${brand.productName} yet. In the console open Intake, choose "Connect chat account", then send the command "link" followed by the code here.`;

// ---------------------------------------------------------------------------------------------
// Intake requests
// ---------------------------------------------------------------------------------------------
export const DATA_CLASS_OPTIONS = [
  { value: 'public', label: 'Public' }, { value: 'internal', label: 'Internal' }, { value: 'confidential', label: 'Confidential' },
  { value: 'personal', label: 'Personal data' }, { value: 'financial', label: 'Financial' }, { value: 'health', label: 'Health or special category' }
];
export const AUTONOMY_OPTIONS = [
  { value: '0', label: '0: suggests only' }, { value: '1', label: '1: drafts, a person sends' }, { value: '2', label: '2: acts with approval' },
  { value: '3', label: '3: acts, a person can stop it' }, { value: '4', label: '4: fully autonomous' }
];
export const POPULATION_OPTIONS = [{ value: 'team', label: 'One team' }, { value: 'enterprise', label: 'Whole company' }, { value: 'external', label: 'Customers or public' }];
export const CATEGORY_OPTIONS = INTAKE_TEMPLATES.map((t) => ({ value: t.category, label: t.label }));

const truthy = z.union([z.boolean(), z.string()]).transform((v) => v === true || v === 'true' || v === 'yes');
export const chatIntakeForm = z.object({
  title: z.string().trim().min(3, 'Give the request a name of at least 3 characters').max(200),
  description: z.string().trim().max(5000).default(''),
  category: z.enum(CATEGORIES).default('TASK'),
  platform: z.string().trim().max(60).optional(),
  data_classes: z.array(z.string().max(40)).max(10).optional(),
  autonomy_level: z.coerce.number().int().min(0).max(4).optional(),
  external_actions: truthy.optional(),
  user_population: z.enum(['team', 'enterprise', 'external']).optional()
});
export type ChatIntakeForm = z.infer<typeof chatIntakeForm>;

/** Parse a form; returns field errors keyed by field name instead of throwing. */
export function parseIntakeForm(input: unknown): { form?: ChatIntakeForm; errors?: Record<string, string> } {
  const r = chatIntakeForm.safeParse(input);
  if (r.success) return { form: r.data };
  const errors: Record<string, string> = {};
  for (const i of r.error.issues) errors[String(i.path[0] ?? 'title')] ??= i.message;
  return { errors };
}

export function answersOf(f: ChatIntakeForm): Record<string, unknown> {
  return {
    ...(f.data_classes?.length ? { data_classes: f.data_classes } : {}),
    ...(f.autonomy_level !== undefined ? { autonomy_level: f.autonomy_level } : {}),
    ...(f.external_actions !== undefined ? { external_actions: f.external_actions } : {}),
    ...(f.user_population ? { user_population: f.user_population } : {})
  };
}

/**
 * A new use case request made in Teams, Slack or ServiceNow. It lands in the same intake queue,
 * with the same triage, lanes and reviews, as one made in the console. A requester without a
 * console account (ServiceNow only) is recorded by email and the request is made by the app.
 */
export async function submitFromChat(db: Db, tenantId: string, app: any, p: Principal | null, form: ChatIntakeForm,
  sourceMeta: Record<string, unknown>, opts: { sourceRef?: string; answers?: Record<string, unknown> } = {}): Promise<any> {
  if (!app.allow_intake) throw forbidden(`Intake requests from ${VIA[app.kind as ChatKind]} are turned off`);
  if (p) requirePerm(p, 'intake:submit');
  const actor: Actor = p ? actorOf(p) : { type: 'system', id: `${app.kind}:${app.app_id}`, name: app.name };
  const item = await withSavepoint(db, () => submitIntake(db, tenantId, {
    channel: 'use_case_request', kind: 'new_build', title: form.title, description: form.description, category: form.category,
    platform: form.platform, owner_id: p?.personId ?? null, answers: { ...(opts.answers ?? {}), ...answersOf(form) },
    source_ref: opts.sourceRef, source_app: app.kind, source_meta: { ...sourceMeta, app_id: app.app_id }
  }, actor, p?.id ?? null));
  await touchApp(db, app.app_id);
  return item;
}

// ---------------------------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------------------------
export type DecisionRef =
  | { type: 'intake_task'; item_id: string; kind: string }
  | { type: 'intake'; item_id: string }
  | { type: 'approval'; request_id: string };

/** Compact, signed-by-the-platform-payload encoding used as the button value. */
export function encodeRef(r: DecisionRef): string {
  if (r.type === 'intake_task') return `it|${r.item_id}|${r.kind}`;
  if (r.type === 'intake') return `ii|${r.item_id}`;
  return `ap|${r.request_id}`;
}

export function decodeRef(s: unknown): DecisionRef {
  const parts = typeof s === 'string' ? s.split('|') : [];
  if (parts[0] === 'it' && isUuid(parts[1]) && /^[a-z_]{2,20}$/.test(parts[2] ?? '')) return { type: 'intake_task', item_id: parts[1], kind: parts[2] };
  if (parts[0] === 'ii' && isUuid(parts[1])) return { type: 'intake', item_id: parts[1] };
  if (parts[0] === 'ap' && isUuid(parts[1])) return { type: 'approval', request_id: parts[1] };
  throw badRequest('Unknown decision reference');
}

export interface Described { title: string; lines: string[]; link: string; open: boolean; status: string }

export const itemNo = (item: any) => `INT-${item.ref_no}`;
const kindLabel = (k: string) => k.replace('_', ' ');

export async function describeRef(db: Db, ref: DecisionRef): Promise<Described> {
  if (ref.type === 'approval') {
    const r = await getApproval(db, ref.request_id);
    const summary = typeof r.context?.summary === 'string' ? r.context.summary : null;
    return {
      title: r.title, status: r.status, open: r.status === 'pending', link: consoleUrl('/inbox'),
      lines: [`Approval for ${kindLabel(r.subject_type)}`, ...(summary ? [summary] : []), ...(r.due_at ? [`Due ${new Date(r.due_at).toISOString().slice(0, 16).replace('T', ' ')} UTC`] : [])]
    };
  }
  const item = await getItem(db, ref.item_id);
  const requester = item.requester_id ? (await one(db, `SELECT display_name FROM app_user WHERE user_id = $1`, [item.requester_id]))?.display_name : item.source_meta?.requester_email;
  const lines = [
    `${itemNo(item)} · ${item.category} · ${item.lane} lane · tier ${item.proposed_tier ?? '?'}`,
    ...(item.description ? [item.description.length > 300 ? `${item.description.slice(0, 297)}...` : item.description] : []),
    ...(requester ? [`Requested by ${requester}`] : [])
  ];
  if (ref.type === 'intake_task') {
    const task = item.tasks.find((t: any) => t.review_kind === ref.kind);
    return { title: `${kindLabel(ref.kind)} review: ${item.title}`, lines, link: consoleUrl(`/intake?item=${item.item_id}`), open: item.status === 'open' && task?.status === 'open', status: task?.status ?? item.status };
  }
  return { title: `Approve: ${item.title}`, lines, link: consoleUrl(`/intake?item=${item.item_id}`), open: item.status === 'open' && item.stage === 'Approval', status: item.status };
}

/**
 * Decide from chat, as the linked console user, through the same checks as the console:
 * permissions, business unit scope, separation of duties and review-kind roles.
 */
export async function decideFromChat(db: Db, tenantId: string, app: any, p: Principal, ref: DecisionRef, decision: 'approved' | 'rejected', comment?: string | null): Promise<string> {
  if (!app.allow_approvals) throw forbidden(`Approvals from ${VIA[app.kind as ChatKind]} are turned off`);
  const via = VIA[app.kind as ChatKind];
  const note = comment?.trim() || (decision === 'approved' ? `Approved in ${via} by ${p.name}` : `Rejected in ${via} by ${p.name}`);
  const label = await withSavepoint(db, async () => {
    if (ref.type === 'intake_task') {
      const item = await decideIntakeTaskAs(db, tenantId, p, ref.item_id, ref.kind, decision, note);
      return `${kindLabel(ref.kind)} review of ${itemNo(item)} ${item.title}`;
    }
    if (ref.type === 'intake') {
      const item = decision === 'approved' ? await approveIntakeAs(db, tenantId, p, ref.item_id, note) : await rejectIntakeAs(db, tenantId, p, ref.item_id, note);
      return `${itemNo(item)} ${item.title}`;
    }
    requirePerm(p, 'approvals:decide');
    return (await decide(db, tenantId, ref.request_id, p, decision, note)).title as string;
  });
  await audit(db, tenantId, actorOf(p), { action: `chat.decision_${decision}`, subjectType: ref.type === 'approval' ? 'approval_request' : 'intake_item',
    subjectId: ref.type === 'approval' ? ref.request_id : ref.item_id, payload: { via: app.kind, app_id: app.app_id, ref: encodeRef(ref) } });
  await touchApp(db, app.app_id);
  return `${decision === 'approved' ? 'Approved' : 'Rejected'} by ${p.name}: ${label}`;
}

/** Open decisions this user can make, newest first (the "approvals" command). */
export async function pendingFor(db: Db, p: Principal, limit = 10): Promise<DecisionRef[]> {
  const out: DecisionRef[] = [];
  const scope = buScope(p, 'intake:review');
  const tasks = await many(db, `SELECT t.item_id, t.review_kind, t.delegated_to, i.bu_id, i.requester_id FROM intake_review_task t JOIN intake_item i ON i.item_id = t.item_id
    WHERE t.status = 'open' AND i.status = 'open' ORDER BY t.due_at, t.created_at LIMIT 200`);
  for (const t of tasks) {
    if (scope !== null && t.bu_id && !scope.includes(t.bu_id)) continue;
    if (scope !== null && scope.length === 0) continue;
    if (t.requester_id && String(t.requester_id) === p.id && !hasRole(p, 'tenant_admin')) continue;
    if (canDecideTask(p, t.review_kind, t)) out.push({ type: 'intake_task', item_id: t.item_id, kind: t.review_kind });
  }
  const steps = await many(db, `SELECT s.*, r.request_id, r.requested_by, a.bu_id AS agent_bu_id FROM approval_step s JOIN approval_request r ON r.request_id = s.request_id
    LEFT JOIN agent a ON a.agent_id = r.agent_id
    WHERE r.status = 'pending' AND s.decision = 'pending'
      AND s.step_order = (SELECT min(step_order) FROM approval_step x WHERE x.request_id = s.request_id AND x.decision = 'pending')
    ORDER BY r.created_at DESC LIMIT 200`);
  const seen = new Set<string>();
  for (const s of steps) {
    if (seen.has(s.request_id) || s.requested_by === p.id) continue;
    if (canDecideStep(s, p, s.agent_bu_id)) { seen.add(s.request_id); out.push({ type: 'approval', request_id: s.request_id }); }
  }
  return out.slice(0, limit);
}

export function statusText(item: any): string {
  const open = (item.tasks ?? []).filter((t: any) => t.status === 'open').map((t: any) => kindLabel(t.review_kind));
  const head = `${itemNo(item)} "${item.title}"`;
  if (item.status === 'open') return `${head} is in ${item.stage} (${item.lane} lane, tier ${item.proposed_tier ?? '?'}, ${Math.round(Number(item.completeness))}% complete).${open.length ? ` Waiting for: ${open.join(', ')} review.` : ''}`;
  return `${head} is ${item.status}${item.decision_reason ? `: ${item.decision_reason}` : ''}.`;
}

export async function findItem(db: Db, ref: string): Promise<any> {
  const norm = ref.trim().replace(/^INT-/i, '');
  if (!isUuid(norm) && !/^\d{1,12}$/.test(norm)) throw badRequest('Give a request number such as INT-42');
  return getItem(db, norm);
}

// ---------------------------------------------------------------------------------------------
// Text commands, shared by Slack and Teams
// ---------------------------------------------------------------------------------------------
export type Command = { cmd: 'help' | 'link' | 'request' | 'status' | 'approvals' | 'subscribe'; arg: string };
export function parseCommand(text: string | undefined | null): Command {
  const t = (text ?? '').replace(/<at>.*?<\/at>/g, '').trim();
  const m = /^(\S+)\s*([\s\S]*)$/.exec(t);
  if (!m) return { cmd: 'help', arg: '' };
  const word = m[1].toLowerCase();
  const arg = m[2].trim();
  if (['link', 'connect'].includes(word)) return { cmd: 'link', arg };
  if (['request', 'new', 'intake'].includes(word)) return { cmd: 'request', arg };
  if (['status', 'show'].includes(word)) return { cmd: 'status', arg };
  if (['approvals', 'pending', 'inbox'].includes(word)) return { cmd: 'approvals', arg };
  if (['subscribe'].includes(word)) return { cmd: 'subscribe', arg };
  return { cmd: 'help', arg: '' };
}

/** "Title | description" quick request. */
export function quickRequest(arg: string): { title: string; description: string } | null {
  if (!arg) return null;
  const [title, ...rest] = arg.split('|');
  return { title: title.trim(), description: rest.join('|').trim() };
}

export const helpText = (prefix: string) => [
  `*${brand.productName}*: request and approve AI agents.`,
  `${prefix}request: open the request form`,
  `${prefix}request <name> | <what it does>: quick request`,
  `${prefix}status INT-42: where a request is`,
  `${prefix}approvals: reviews and approvals waiting for you`,
  `${prefix}link <code>: connect your account (code from the console, Intake, Connect chat account)`
].join('\n');

/** Only a tenant admin or governance lead may choose where approval cards are posted. */
export function assertCanSubscribe(p: Principal): void {
  if (!hasRole(p, 'tenant_admin', 'governance_lead')) throw forbidden('Only a tenant admin or governance lead can choose the approvals channel');
}
