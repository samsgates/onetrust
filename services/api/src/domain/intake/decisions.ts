import type { Db } from '../../db/pool.js';
import { assertBuAccess, hasRole, requirePerm, type Principal } from '../../auth/rbac.js';
import { forbidden, notFound } from '../../lib/errors.js';
import type { Actor } from '../../services/audit.js';
import { approve, decideTask, getItem, reject } from './service.js';

/**
 * Intake decisions with their permission, business unit and separation-of-duties checks.
 * The console routes and the Teams, Slack and ServiceNow handlers share these so a decision
 * made in chat is held to exactly the same rules as one made in the console.
 */
export const actorOf = (p: Principal): Actor => ({ type: p.kind === 'client' ? 'client' : p.kind === 'service' ? 'system' : 'user', id: p.id, name: p.name });

/** Who may decide a review task of this kind (a delegate always may). */
export function assertCanDecideTask(p: Principal, kind: string, task: any): void {
  const isDelegate = task.delegated_to && String(task.delegated_to) === p.id;
  if (isDelegate) return;
  if (kind === 'finance') requirePerm(p, 'contracts:approve_finance');
  else if (kind === 'security') {
    if (!p.roles.some((g) => ['security_analyst', 'tenant_admin'].includes(g.role))) throw forbidden('Security review needs the security analyst role');
  } else if (kind === 'owner') {
    if (!p.roles.some((g) => ['business_owner', 'tenant_admin'].includes(g.role))) throw forbidden('Owner review needs the business owner role');
  } else if (!p.roles.some((g) => ['governance_lead', 'tenant_admin'].includes(g.role))) {
    throw forbidden(`${kind} review needs the governance lead role`);
  }
}

export function canDecideTask(p: Principal, kind: string, task: any): boolean {
  try { assertCanDecideTask(p, kind, task); return true; } catch { return false; }
}

export async function decideIntakeTaskAs(db: Db, tenantId: string, p: Principal, itemRef: string, kind: string, decision: 'approved' | 'rejected', comment?: string, actor: Actor = actorOf(p)): Promise<any> {
  const item = await getItem(db, itemRef);
  if (item.bu_id) assertBuAccess(p, 'intake:review', item.bu_id);
  else requirePerm(p, 'intake:review');
  const task = item.tasks.find((t: any) => t.review_kind === kind && t.status === 'open');
  if (!task) throw notFound('Open review task');
  if (item.requester_id && String(item.requester_id) === p.id && !hasRole(p, 'tenant_admin')) {
    throw forbidden('Separation of duties: the requester cannot decide their own intake review task');
  }
  assertCanDecideTask(p, kind, task);
  return decideTask(db, tenantId, item.item_id, kind, decision, comment, actor, p.kind === 'user' ? p.id : null);
}

export async function approveIntakeAs(db: Db, tenantId: string, p: Principal, itemRef: string, note: string, actor: Actor = actorOf(p)): Promise<any> {
  const item = await getItem(db, itemRef);
  if (item.bu_id) assertBuAccess(p, 'intake:approve', item.bu_id);
  else requirePerm(p, 'intake:approve');
  if (item.requester_id && String(item.requester_id) === p.id && !hasRole(p, 'tenant_admin')) {
    throw forbidden('Separation of duties: the requester cannot approve their own intake item');
  }
  return approve(db, tenantId, item.item_id, actor, note);
}

export async function rejectIntakeAs(db: Db, tenantId: string, p: Principal, itemRef: string, reason: string, actor: Actor = actorOf(p)): Promise<any> {
  const item = await getItem(db, itemRef);
  if (item.bu_id) assertBuAccess(p, 'intake:review', item.bu_id);
  else requirePerm(p, 'intake:review');
  return reject(db, tenantId, item.item_id, reason, actor);
}
