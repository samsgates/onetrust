import type { Db } from '../../db/pool.js';

/**
 * Hooks the intake and approval services call. They only enqueue worker jobs, and only when the
 * tenant has a matching chat app, so tenants without Teams, Slack or ServiceNow pay nothing.
 */
export type ApprovalCardRef =
  | { type: 'intake_task'; item_id: string; kind: string }
  | { type: 'approval'; request_id: string };

/** Post an interactive approve/reject card to every Slack and Teams app that takes approvals. */
export async function queueApprovalCard(db: Db, tenantId: string, ref: ApprovalCardRef): Promise<void> {
  await db.query(
    `INSERT INTO job (tenant_id, kind, payload)
     SELECT $1, 'chat.approval_post', $2
     WHERE EXISTS (SELECT 1 FROM chat_app WHERE tenant_id = $1 AND active AND allow_approvals AND kind IN ('slack','teams'))`,
    [tenantId, ref]
  );
}

export type IntakeUpdateEvent = 'reviews_opened' | 'approved' | 'rejected' | 'withdrawn' | 'onboarded';

/** Tell the requester, where they made the request, that its status changed. */
export async function queueIntakeUpdate(db: Db, tenantId: string, itemId: string, event: IntakeUpdateEvent): Promise<void> {
  await db.query(
    `INSERT INTO job (tenant_id, kind, payload)
     SELECT $1, 'chat.intake_update', jsonb_build_object('item_id', i.item_id, 'event', $3::text)
     FROM intake_item i
     WHERE i.item_id = $2 AND i.source_app IN ('slack','teams','servicenow') AND (i.source_meta ? 'app_id')`,
    [tenantId, itemId, event]
  );
}
