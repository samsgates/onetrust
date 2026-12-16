import type { Db } from '../db/pool.js';
import { one, many } from '../db/pool.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import type { Principal } from '../auth/rbac.js';
import { isUuid } from '../lib/uuid.js';
import { audit, type Actor } from './audit.js';
import { emit } from './outbox.js';
import { notify } from './notifications.js';
import { queueApprovalCard } from '../domain/chat/queue.js';

export type SubjectType = 'agent_transition' | 'contract' | 'change_action' | 'intake' | 'gateway_hold' | 'policy_activation' | 'elevation' | 'ledger_correction' | 'mcp_server';

export interface StepSpec { role?: string; userId?: string; order?: number; dueHours?: number }

/**
 * Generic approval workflow (FR-GOV-06): sequential or parallel approvers, delegation,
 * SLA timers with reminders and escalation (driven by the worker), evidence attachments.
 */
export async function requestApproval(db: Db, tenantId: string, input: {
  subjectType: SubjectType; subjectId: string; agentId?: string | null; title: string; mode?: 'sequential' | 'parallel';
  steps: StepSpec[]; requestedBy: string; context?: Record<string, unknown>; dueAt?: Date; onTimeout?: 'deny' | 'approve' | 'escalate';
}): Promise<any> {
  const req = await one(db, `INSERT INTO approval_request (tenant_id, subject_type, subject_id, agent_id, title, mode, requested_by, context, due_at, on_timeout)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [tenantId, input.subjectType, input.subjectId, input.agentId ?? null, input.title,
    input.mode ?? 'parallel', input.requestedBy, input.context ?? {}, input.dueAt ?? null, input.onTimeout ?? 'escalate']);
  let order = 1;
  for (const s of input.steps) {
    const stepOrder = input.mode === 'sequential' ? (s.order ?? order++) : 1;
    const due = s.dueHours ? new Date(Date.now() + s.dueHours * 3600_000) : input.dueAt ?? null;
    await db.query(`INSERT INTO approval_step (tenant_id, request_id, step_order, approver_role, approver_user_id, due_at) VALUES ($1,$2,$3,$4,$5,$6)`,
      [tenantId, req.request_id, stepOrder, s.role ?? null, s.userId ?? null, due]);
    if (input.mode !== 'sequential' || stepOrder === 1) {
      await notify(db, tenantId, { kind: 'approval', title: input.title, body: (input.context?.summary as string) ?? undefined, role: s.role ?? null, userId: s.userId ?? null,
        link: `/approvals/${req.request_id}`, subjectType: 'approval_request', subjectId: req.request_id, severity: input.subjectType === 'gateway_hold' ? 'high' : 'medium' });
    }
  }
  await queueApprovalCard(db, tenantId, { type: 'approval', request_id: req.request_id });
  await emit(db, tenantId, 'approval.requested', `approvals/${req.request_id}`, { request_id: req.request_id, subject_type: input.subjectType, subject_id: input.subjectId, title: input.title });
  return req;
}

export async function getApproval(db: Db, id: string): Promise<any> {
  const r = await one(db, `SELECT * FROM approval_request WHERE request_id = $1`, [id]);
  if (!r) throw notFound('Approval request');
  r.steps = await many(db, `SELECT s.*, u.display_name AS approver_name, d.display_name AS delegate_name FROM approval_step s
    LEFT JOIN app_user u ON u.user_id = s.approver_user_id LEFT JOIN app_user d ON d.user_id = s.delegated_to WHERE s.request_id = $1 ORDER BY s.step_order, s.step_id`, [id]);
  return r;
}

export function canDecideStep(step: any, p: Principal, agentBuId?: string | null): boolean {
  if (step.delegated_to) return step.delegated_to === p.id;
  // A step naming both a user and a role can be decided by either (for example "agent owner or governance lead").
  if (step.approver_user_id === p.id) return true;
  if (step.approver_user_id && !step.approver_role) return false;
  return p.roles.some((g) => {
    if (g.role !== step.approver_role && g.role !== 'tenant_admin') return false;
    if (g.bu_ids == null || !agentBuId) return true;
    return g.bu_ids.includes(agentBuId);
  });
}

export type OnDecided = (db: Db, tenantId: string, request: any, actor: Actor) => Promise<void>;
const handlers = new Map<SubjectType, OnDecided>();
/** Domain modules register what happens when a request of their subject type is decided. */
export function onApprovalDecided(subject: SubjectType, fn: OnDecided): void { handlers.set(subject, fn); }

export async function decide(db: Db, tenantId: string, requestId: string, p: Principal, decision: 'approved' | 'rejected', comment?: string, evidence: unknown[] = []): Promise<any> {
  // Lock the request row so concurrent decisions cannot race or overwrite each other.
  const locked = await one(db, `SELECT r.*, a.bu_id AS agent_bu_id FROM approval_request r LEFT JOIN agent a ON a.agent_id = r.agent_id WHERE r.request_id = $1 FOR UPDATE OF r`, [requestId]);
  if (!locked) throw notFound('Approval request');
  if (locked.status !== 'pending') throw conflict(`Request is already ${locked.status}`);
  const steps = await many(db, `SELECT * FROM approval_step WHERE request_id = $1 ORDER BY step_order, step_id FOR UPDATE`, [requestId]);
  const pending = steps.filter((s: any) => s.decision === 'pending');
  if (pending.length === 0) throw conflict('Request has no pending steps');
  const activeOrder = Math.min(...pending.map((s: any) => s.step_order));
  const step = pending.find((s: any) => s.step_order === activeOrder && canDecideStep(s, p, locked.agent_bu_id));
  if (!step) throw forbidden('You are not an approver for the current step of this request');
  // Separation of duties: a requester cannot approve their own request.
  if (decision === 'approved' && locked.requested_by === p.id && locked.subject_type !== 'gateway_hold') throw forbidden('You cannot approve your own request');
  const decidedBy = p.kind === 'user' && isUuid(p.id) ? p.id : null;
  const upd = await db.query(
    `UPDATE approval_step SET decision = $2, comment = $3, decided_by = $4, decided_at = now(), evidence = $5 WHERE step_id = $1 AND decision = 'pending'`,
    [step.step_id, decision, comment ?? null, decidedBy, JSON.stringify(evidence)]
  );
  if ((upd.rowCount ?? 0) === 0) throw conflict('Approval step was already decided');
  const actor: Actor = { type: p.kind === 'client' ? 'client' : 'user', id: p.id, name: p.name };
  await audit(db, tenantId, actor, { action: `approval.step_${decision}`, subjectType: 'approval_request', subjectId: requestId, payload: { step_id: step.step_id, comment } });
  const remaining = await one(db, `SELECT count(*)::int AS n, min(step_order) AS next_order FROM approval_step WHERE request_id = $1 AND decision = 'pending'`, [requestId]);
  let final: 'approved' | 'rejected' | null = null;
  if (decision === 'rejected') final = 'rejected';
  else if (remaining.n === 0) final = 'approved';
  if (final) return finalize(db, tenantId, requestId, final, actor);
  if (locked.mode === 'sequential' && remaining.next_order != null && Number(remaining.next_order) > activeOrder) {
    const next = await many(db, `SELECT * FROM approval_step WHERE request_id = $1 AND decision = 'pending' AND step_order = $2`, [requestId, remaining.next_order]);
    for (const s of next) await notify(db, tenantId, { kind: 'approval', title: locked.title, role: s.approver_role, userId: s.approver_user_id, link: `/approvals/${requestId}`, subjectType: 'approval_request', subjectId: requestId });
  }
  return getApproval(db, requestId);
}

export async function finalize(db: Db, tenantId: string, requestId: string, status: 'approved' | 'rejected' | 'expired' | 'cancelled', actor: Actor): Promise<any> {
  const r = await one(db, `UPDATE approval_request SET status = $2, decided_at = now() WHERE request_id = $1 AND status = 'pending' RETURNING *`, [requestId, status]);
  if (!r) return getApproval(db, requestId);
  await db.query(`UPDATE approval_step SET decision = 'skipped' WHERE request_id = $1 AND decision = 'pending'`, [requestId]);
  await emit(db, tenantId, 'approval.decided', `approvals/${requestId}`, { request_id: requestId, status, subject_type: r.subject_type, subject_id: r.subject_id });
  const h = handlers.get(r.subject_type);
  if (h) await h(db, tenantId, r, actor);
  return getApproval(db, requestId);
}

export async function delegate(db: Db, tenantId: string, stepId: string, p: Principal, toUserId: string): Promise<any> {
  if (!isUuid(toUserId)) throw badRequest('Delegate user_id must be a valid UUID');
  const s = await one(db, `SELECT s.*, r.status AS req_status, r.requested_by, a.bu_id AS agent_bu_id
    FROM approval_step s JOIN approval_request r ON r.request_id = s.request_id LEFT JOIN agent a ON a.agent_id = r.agent_id
    WHERE s.step_id = $1 AND s.decision = 'pending' FOR UPDATE OF s`, [stepId]);
  if (!s || s.req_status !== 'pending') throw notFound('Pending approval step');
  if (!canDecideStep(s, p, s.agent_bu_id)) throw forbidden('Only the approver can delegate this step');
  if (toUserId === s.requested_by) throw forbidden('Cannot delegate approval to the requester');
  // Verify the delegate is an active user in the same tenant (PG FKs bypass RLS).
  const target = await one(db, `SELECT user_id FROM app_user WHERE tenant_id = $1 AND user_id = $2 AND status = 'active'`, [tenantId, toUserId]);
  if (!target) throw notFound('Target delegate user');
  await db.query(`UPDATE approval_step SET delegated_to = $2 WHERE step_id = $1`, [stepId, toUserId]);
  const actor: Actor = { type: p.kind === 'client' ? 'client' : 'user', id: p.id, name: p.name };
  await audit(db, tenantId, actor, { action: 'approval.delegated', subjectType: 'approval_step', subjectId: stepId, payload: { to: toUserId } });
  await notify(db, tenantId, { kind: 'approval', title: 'An approval was delegated to you', userId: toUserId, link: `/approvals/${s.request_id}` });
  return getApproval(db, s.request_id);
}
