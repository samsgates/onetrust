import type { Db } from '../db/pool.js';
import { one, many } from '../db/pool.js';
import { canonicalJson } from '../lib/canonical.js';
import { sha256 } from '../lib/crypto.js';

export interface Actor { type: 'user' | 'client' | 'system' | 'agent'; id: string; name?: string }
export interface AuditInput {
  action: string;
  subjectType?: string;
  subjectId?: string;
  before?: unknown;
  after?: unknown;
  payload?: Record<string, unknown>;
  ip?: string;
  traceId?: string;
}

export const GENESIS = '0'.repeat(64);

export function chainHash(prevHash: string, record: Record<string, unknown>): string {
  return sha256(prevHash + canonicalJson(record));
}

/** Append one event to the tenant's hash chain. Serialised per tenant by an advisory lock. */
export async function audit(db: Db, tenantId: string, actor: Actor, input: AuditInput): Promise<{ seq: number; hash: string }> {
  await db.query("SELECT pg_advisory_xact_lock(727201, hashtext($1))", [tenantId]);
  const last = await one<{ seq: number; hash: string }>(db,
    'SELECT seq, hash FROM audit_event WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1', [tenantId]);
  const seq = (last?.seq ?? 0) + 1;
  const prev = last?.hash ?? GENESIS;
  const at = new Date().toISOString();
  const record = {
    tenant_id: tenantId, seq, actor_type: actor.type, actor_id: actor.id, action: input.action,
    subject_type: input.subjectType ?? null, subject_id: input.subjectId ?? null,
    before_hash: input.before === undefined ? null : sha256(canonicalJson(input.before)),
    after_hash: input.after === undefined ? null : sha256(canonicalJson(input.after)),
    payload: input.payload ?? {}, at
  };
  const hash = chainHash(prev, record);
  await db.query(
    `INSERT INTO audit_event (tenant_id, seq, actor_type, actor_id, actor_name, action, subject_type, subject_id,
       before_hash, after_hash, payload, ip, trace_id, at, prev_hash, hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [tenantId, seq, actor.type, actor.id, actor.name ?? null, input.action, record.subject_type, record.subject_id,
      record.before_hash, record.after_hash, record.payload, input.ip ?? null, input.traceId ?? null, at, prev, hash]
  );
  return { seq, hash };
}

/** Recompute the chain over a range in bounded batches; returns the first broken sequence number, if any. */
export async function verifyChain(db: Db, tenantId: string, fromSeq = 1, toSeq?: number): Promise<{ ok: boolean; checked: number; broken_at?: number; head?: string }> {
  const BATCH = 2000;
  let prev: string | undefined;
  if (fromSeq <= 1) {
    prev = GENESIS;
  } else {
    const anchor = await one<{ hash: string }>(db,
      `SELECT hash FROM audit_event WHERE tenant_id = $1 AND seq = $2`, [tenantId, fromSeq - 1]);
    if (!anchor) return { ok: false, checked: 0, broken_at: fromSeq };
    prev = anchor.hash;
  }
  let cursor = fromSeq - 1;
  let checked = 0;
  for (;;) {
    const rows = await many(db,
      `SELECT * FROM audit_event WHERE tenant_id = $1 AND seq > $2 AND ($3::bigint IS NULL OR seq <= $3) ORDER BY seq LIMIT $4`,
      [tenantId, cursor, toSeq ?? null, BATCH]);
    if (rows.length === 0) break;
    for (const r of rows) {
      checked++;
      const seq = Number(r.seq);
      const record = {
        tenant_id: r.tenant_id, seq, actor_type: r.actor_type, actor_id: r.actor_id, action: r.action,
        subject_type: r.subject_type, subject_id: r.subject_id, before_hash: r.before_hash, after_hash: r.after_hash,
        payload: r.payload, at: new Date(r.at).toISOString()
      };
      if (r.prev_hash !== prev || chainHash(prev!, record) !== r.hash) return { ok: false, checked, broken_at: seq };
      prev = r.hash;
      cursor = seq;
    }
    if (rows.length < BATCH) break;
  }
  return { ok: true, checked, head: prev };
}
