import type { Db } from '../db/pool.js';

export const NOTIFICATION_KINDS = ['approval', 'breach', 'finding', 'policy', 'recertify', 'connector', 'change', 'system'] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export interface NotifyInput {
  kind: NotificationKind;
  title: string;
  body?: string;
  link?: string;
  severity?: 'info' | 'low' | 'medium' | 'high' | 'critical';
  userId?: string | null;
  role?: string | null;
  subjectType?: string;
  subjectId?: string;
}

/** Inbox notification (S16); channel fan-out to Teams/Slack/email is done by the worker. */
export async function notify(db: Db, tenantId: string, n: NotifyInput): Promise<void> {
  const r = await db.query(
    `INSERT INTO notification (tenant_id, user_id, role, kind, severity, title, body, link, subject_type, subject_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING notification_id`,
    [tenantId, n.userId ?? null, n.role ?? null, n.kind, n.severity ?? 'info', n.title, n.body ?? null, n.link ?? null, n.subjectType ?? null, n.subjectId ?? null]
  );
  // Only enqueue fanout work if the tenant has at least one active channel subscribed to this kind.
  await db.query(
    `INSERT INTO job (tenant_id, kind, payload)
     SELECT $1, 'notification.fanout', $2
     WHERE EXISTS (SELECT 1 FROM notification_channel WHERE tenant_id = $1 AND active AND $3 = ANY(event_kinds))`,
    [tenantId, { notification_id: r.rows[0].notification_id }, n.kind]
  );
}
