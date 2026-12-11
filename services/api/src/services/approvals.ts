import type { Db } from '../db/pool.js';
import { one, many } from '../db/pool.js';
import { conflict, forbidden, notFound } from '../lib/errors.js';
import type { Principal } from '../auth/rbac.js';
import { audit, type Actor } from './audit.js';
import { emit } from './outbox.js';
import { notify } from './notifications.js';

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

function canDecideStep(step: any, p: Principal): boolean {
  if (step.delegated_to) return step.delegated_to === p.id;
  // A step naming both a user and a role can be decided by either (for example "agent owner or governance lead").
  if (step.approver_user_id === p.id) return true;
  if (step.approver_user_id && !step.approver_role) return false;
  return p.roles.some((g) => g.role === step.approver_role || g.role === 'tenant_admin');
}

export type OnDecided = (db: Db, tenantId: string, request: any, actor: Actor) => Promise<void>;
const handlers = new Map<SubjectType, OnDecided>();
/** Domain modules register what happens when a request of their subject type is decided. */
export function onApprovalDecided(subject: SubjectType, fn: OnDecided): void { handlers.set(subject, fn); }

export async function decide(db: Db, tenantId: string, requestId: string, p: Principal, decision: 'approved' | 'rejected', comment?: string, evidence: unknown[] = []): Promise<any> {
  const req = await getApproval(db, requestId);
  if (req.status !== 'pending') throw conflict(`Request is already ${req.status}`);
  const pending = req.steps.filter((s: any) => s.decision === 'pending');
  const activeOrder = Math.min(...pending.map((s: any) => s.step_order));
  const step = pending.find((s: any) => s.step_order === activeOrder && canDecideStep(s, p));
  if (!step) throw forbidden('You are not an approver for the current step of this request');
  // Separation of duties: a requester cannot approve their own request.
  if (decision === 'approved' && req.requested_by === p.id && req.subject_type !== 'gateway_hold') throw forbidden('You cannot approve your own request');
  await db.query(`UPDATE approval_step SET decision = $2, comment = $3, decided_by = $4, decided_at = now(), evidence = $5 WHERE step_id = $1`,
    [step.step_id, decision, comment ?? null, p.id, JSON.stringify(evidence)]);
  const actor: Actor = { type: 'user', id: p.id, name: p.name };
  await audit(db, tenantId, actor, { action: `approval.step_${decision}`, subjectType: 'approval_request', subjectId: requestId, payload: { step_id: step.step_id, comment } });
  const remaining = await one(db, `SELECT count(*)::int AS n FROM approval_step WHERE request_id = $1 AND decision = 'pending'`, [requestId]);
  let final: 'approved' | 'rejected' | null = null;
  if (decision === 'rejected') final = 'rejected';
  else if (remaining.n === 0) final = 'approved';
  if (final) return finalize(db, tenantId, requestId, final, actor);
  if (req.mode === 'sequential') {
    const next = await many(db, `SELECT * FROM approval_step WHERE request_id = $1 AND decision = 'pending' AND step_order = (SELECT min(step_order) FROM approval_step WHERE request_id = $1 AND decision = 'pending')`, [requestId]);
    for (const s of next) await notify(db, tenantId, { kind: 'approval', title: req.title, role: s.approver_role, userId: s.approver_user_id, link: `/approvals/${requestId}`, subjectType: 'approval_request', subjectId: requestId });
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
  const s = await one(db, `SELECT * FROM approval_step WHERE step_id = $1 AND decision = 'pending'`, [stepId]);
  if (!s) throw notFound('Pending approval step');
  if (!canDecideStep(s, p)) throw forbidden('Only the approver can delegate this step');
  await db.query(`UPDATE approval_step SET delegated_to = $2 WHERE step_id = $1`, [stepId, toUserId]);
  await audit(db, tenantId, { type: 'user', id: p.id, name: p.name }, { action: 'approval.delegated', subjectType: 'approval_step', subjectId: stepId, payload: { to: toUserId } });
  await notify(db, tenantId, { kind: 'approval', title: 'An approval was delegated to you', userId: toUserId, link: `/approvals/${s.request_id}` });
  return getApproval(db, s.request_id);
}
