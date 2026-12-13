import type { Db } from '../db/pool.js';
import { many } from '../db/pool.js';
import { FieldCipher, hmacSha256 } from '../lib/crypto.js';
import { assertSafeOutboundUrl } from '../lib/outbound.js';

/** Fan out outbox events to matching webhook subscriptions (CloudEvents 1.0, section 9.6). */
export async function dispatchOutbox(db: Db, tenantId: string) {
  const events = await many(db, `SELECT event_id, type FROM outbox_event WHERE dispatched_at IS NULL ORDER BY created_at LIMIT 1000 FOR UPDATE SKIP LOCKED`);
  if (!events.length) return { dispatched: 0 };
  const ids = events.map((e) => e.event_id);
  // Single set-based insert replaces O(events * subscriptions) sequential queries.
  await db.query(
    `INSERT INTO webhook_delivery (tenant_id, sub_id, event_id, event_type)
     SELECT $1, s.sub_id, e.event_id, e.type
     FROM outbox_event e
     JOIN webhook_subscription s ON s.active AND e.type = ANY(s.event_types)
     WHERE e.event_id = ANY($2::uuid[])
     ON CONFLICT DO NOTHING`,
    [tenantId, ids]
  );
  await db.query(`UPDATE outbox_event SET dispatched_at = now() WHERE event_id = ANY($1::uuid[])`, [ids]);
  return { dispatched: events.length };
}

/** Exponential backoff from 30 s, capped at 1 h; abandoned after 24 h and at least 5 attempts. */
export const nextDelaySeconds = (attempt: number) => Math.min(3600, 30 * 2 ** Math.max(0, attempt - 1));

export function signDelivery(secret: string, timestamp: string, body: string): string {
  return hmacSha256(secret, `${timestamp}.${body}`);
}

export async function deliverWebhooks(db: Db, _tenantId: string) {
  const due = await many(db, `SELECT d.*, s.url, s.secret_encrypted, e.subject, e.data, e.created_at AS event_time FROM webhook_delivery d JOIN webhook_subscription s ON s.sub_id = d.sub_id
    JOIN outbox_event e ON e.event_id = d.event_id WHERE d.status IN ('pending','failed') AND d.next_attempt_at <= now() AND s.active ORDER BY d.next_attempt_at LIMIT 200 FOR UPDATE OF d SKIP LOCKED`);
  let delivered = 0, failed = 0;
  const cipher = FieldCipher.fromConfig();
  for (const d of due) {
    const body = JSON.stringify({ specversion: '1.0', id: d.event_id, source: '/platform', type: d.event_type, subject: d.subject, time: new Date(d.event_time).toISOString(), datacontenttype: 'application/json', data: d.data });
    const ts = Math.floor(Date.now() / 1000).toString();
    let code: number | null = null, err: string | null = null;
    try {
      await assertSafeOutboundUrl(d.url, { resolveDns: true });
      const res = await fetch(d.url, { method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(10_000), headers: {
        'content-type': 'application/cloudevents+json', 'x-timestamp': ts, 'x-signature': signDelivery(cipher.decrypt(d.secret_encrypted), ts, body), 'x-delivery-id': d.delivery_id } });
      code = res.status;
      await res.body?.cancel().catch(() => undefined);
      if (res.status < 200 || res.status >= 300) err = `HTTP ${res.status}`;
    } catch (e: any) { err = e.message; }
    const attempt = d.attempt + 1;
    if (!err) {
      delivered++;
      await db.query(`UPDATE webhook_delivery SET status = 'delivered', attempt = $2, response_code = $3, delivered_at = now(), last_error = NULL WHERE delivery_id = $1`, [d.delivery_id, attempt, code]);
    } else {
      failed++;
      const abandon = attempt >= 5 && (Date.now() - new Date(d.created_at).getTime() > 24 * 3600_000);
      await db.query(`UPDATE webhook_delivery SET status = $2, attempt = $3, response_code = $4, last_error = $5, next_attempt_at = now() + make_interval(secs => $6) WHERE delivery_id = $1`,
        [d.delivery_id, abandon ? 'abandoned' : 'failed', attempt, code, String(err).slice(0, 500), nextDelaySeconds(attempt)]);
    }
  }
  return { delivered, failed };
}
