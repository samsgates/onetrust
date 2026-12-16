import type { Db } from '../db/pool.js';

/**
 * CloudEvents types published by the platform (section 9.6). Events are written in the
 * same transaction as the state change and dispatched by the worker.
 */
export const EVENT_TYPES = [
  'agent.discovered', 'discovery.shadow_ai_found', 'discovery.secret_exposed', 'agent.registered', 'agent.updated', 'agent.state_changed', 'agent.version_created', 'agent.members_changed',
  'policy.activated', 'policy.violation', 'guardrail.blocked', 'approval.requested', 'approval.decided',
  'contract.approved', 'contract.breached', 'ledger.updated', 'ledger.period_closed',
  'finding.created', 'recommendation.created', 'action.executed', 'action.verified', 'connector.degraded',
  'mcp.server_registered', 'mcp.server_state_changed', 'mcp.server_discovered', 'mcp.tool_changed'
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export async function emit(db: Db, tenantId: string, type: EventType, subject: string, data: Record<string, unknown>): Promise<void> {
  await db.query('INSERT INTO outbox_event (tenant_id, type, subject, data) VALUES ($1,$2,$3,$4)', [tenantId, type, subject, data]);
}
