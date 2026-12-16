import type { Db } from '../../db/pool.js';
import { one, many, withTenant } from '../../db/pool.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { emit } from '../../services/outbox.js';
import { notify } from '../../services/notifications.js';
import { adapterFor } from './adapters/catalogue.js';
import { httpClient } from './http.js';
import { resolveCredentialObject } from './credentials.js';
import type { ActRequest, AdapterContext, ConnectorFunction } from './types.js';
import { importCostRows } from '../cost/service.js';

export async function getConnector(db: Db, id: string): Promise<any> {
  const c = await one(db, `SELECT * FROM connector WHERE connector_id = $1`, [id]);
  if (!c) throw notFound('Connector');
  return c;
}

async function contextFor(db: Db, tenantId: string, c: any): Promise<AdapterContext> {
  const maps = await many(db, `SELECT object, mappings FROM field_mapping WHERE connector_id = $1`, [c.connector_id]);
  return {
    config: c.config ?? {}, credential: () => resolveCredentialObject(c.credential_ref, tenantId), http: httpClient(),
    since: c.last_success_at ? new Date(new Date(c.last_success_at).getTime() - 3600_000) : undefined,
    highWaterMark: c.high_water_mark ?? {}, mappings: Object.fromEntries(maps.map((m) => [m.object, m.mappings]))
  };
}

/** Link business events to agents: explicit outcome ref seen in telemetry is resolved at value time; here we resolve agent hints. */
async function linkHint(db: Db, hint: string | undefined): Promise<string | null> {
  if (!hint) return null;
  const r = await one(db, `SELECT agent_id FROM platform_link WHERE platform_agent_id = $1 OR identity_id = $1 LIMIT 1`, [hint]);
  return r?.agent_id ?? null;
}

/** Run one connector function and record the run and health (FR-INT-03). */
export async function runConnector(db: Db, tenantId: string, connectorId: string, fn: ConnectorFunction | 'test', opts: { objects?: string[]; discoveryRunId?: string } = {}): Promise<any> {
  const c = await getConnector(db, connectorId);
  const adapter = adapterFor(c.kind);
  if (!adapter) throw badRequest(`Unknown connector kind ${c.kind}`);
  if (adapter.maturity === 'planned') throw conflict(`${adapter.title} is on the roadmap and cannot run in this release`);
  if (!c.enabled) throw conflict('Connector is disabled');
  const run = await one(db, `INSERT INTO connector_run (tenant_id, connector_id, function) VALUES ($1,$2,$3) RETURNING *`, [tenantId, c.connector_id, fn]);
  const ctx = await contextFor(db, tenantId, c);
  let read = 0, written = 0, hwm = c.high_water_mark ?? {};
  let result: any = {};
  try {
    if (fn === 'test') {
      result = adapter.test ? await adapter.test(ctx) : { ok: true, detail: 'No test available' };
    } else if (fn === 'cost') {
      if (!adapter.cost) throw badRequest(`${adapter.title} has no cost function`);
      const rows = await adapter.cost(ctx);
      read = rows.length;
      result = await importCostRows(db, tenantId, rows, { source: c.kind, format: 'connector', fileName: c.name, createdBy: `connector:${c.connector_id}` });
      written = result.rows_loaded;
    } else if (fn === 'evidence') {
      if (!adapter.evidence) throw badRequest(`${adapter.title} has no evidence function`);
      const objects = opts.objects ?? (await many(db, `SELECT DISTINCT object FROM evidence_source WHERE connector_id = $1`, [c.connector_id])).map((o) => o.object);
      for (const object of objects) {
        const out = await adapter.evidence({ ...ctx, highWaterMark: hwm }, object);
        read += out.records.length;
        for (const r of out.records) {
          const agentId = await linkHint(db, r.agent_hint);
          const ins = await db.query(`INSERT INTO business_event (tenant_id, system, object, record_id, event_type, ts, fields, outcome_ref, linked_agent_id, link_method, connector_run_id)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`, [tenantId, r.system, r.object, r.record_id, r.event_type, r.ts, r.fields, r.outcome_ref ?? r.record_id, agentId, agentId ? 'platform_id' : null, run.run_id]);
          written += ins.rowCount ?? 0;
        }
        hwm = out.highWaterMark;
      }
      result = { objects, records_read: read, records_written: written };
    } else if (fn === 'evaluations') {
      if (!adapter.evaluations) throw badRequest(`${adapter.title} has no evaluations function`);
      const out = await adapter.evaluations({ ...ctx, highWaterMark: hwm });
      read = out.records.length;
      const { importAnnotations } = await import('../quality/service.js');
      const res = await importAnnotations(db, tenantId, c.kind, out.records, c.config?.agent_id ?? null);
      written = res.written;
      hwm = out.highWaterMark;
      result = { records_read: read, records_written: written, unmatched_traces: res.unmatched, skipped: res.skipped };
    } else if (fn === 'guardrails') {
      if (!adapter.guardrails) throw badRequest(`${adapter.title} has no guardrails function`);
      const links = await many(db, `SELECT platform, platform_agent_id, identity_id FROM platform_link`);
      const out = await adapter.guardrails({ ...ctx, highWaterMark: hwm }, links);
      read = out.guardrails.length + out.events.length;
      const { importVendorResults } = await import('../coverage/service.js');
      const res = await importVendorResults(db, tenantId, { guardrails: out.guardrails, events: out.events, checked: out.checked, connectorId: c.connector_id });
      written = res.guardrails_upserted + res.events_written;
      hwm = out.highWaterMark;
      result = { ...res, notes: out.notes ?? [] };
    } else if (fn === 'discover') {
      if (!adapter.discover) throw badRequest(`${adapter.title} has no discovery function`);
      const agents = await adapter.discover(ctx);
      read = agents.length;
      const { matchDiscovered } = await import('../discovery/service.js');
      result = await matchDiscovered(db, tenantId, opts.discoveryRunId ?? null, c, agents);
      written = result.created + result.linked + result.review;
    } else {
      throw badRequest(`Function ${fn} is not run on demand`);
    }
    await db.query(`UPDATE connector_run SET status = 'succeeded', finished_at = now(), records_read = $2, records_written = $3, high_water_mark = $4 WHERE run_id = $1`, [run.run_id, read, written, hwm]);
    // Connectivity tests must not advance last_success_at or high_water_mark (which incremental syncs use as their window start).
    if (fn === 'test') {
      await db.query(`UPDATE connector SET status = 'healthy', last_run_at = now(), last_error = NULL WHERE connector_id = $1`, [c.connector_id]);
    } else {
      await db.query(`UPDATE connector SET status = 'healthy', last_run_at = now(), last_success_at = now(), last_error = NULL, high_water_mark = $2 WHERE connector_id = $1`, [c.connector_id, hwm]);
    }
    return { run_id: run.run_id, status: 'succeeded', ...result };
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 1000);
    if (fn === 'test') {
      await db.query(`UPDATE connector_run SET status = 'failed', finished_at = now(), records_read = $2, errors = errors + 1, error_detail = $3 WHERE run_id = $1`, [run.run_id, read, msg]);
      await db.query(`UPDATE connector SET status = 'error', last_run_at = now(), last_error = $2 WHERE connector_id = $1`, [c.connector_id, msg]);
      return { run_id: run.run_id, status: 'failed', ok: false, detail: msg };
    }
    // Persist failure telemetry in an independent transaction because rethrowing rolls back the caller's transaction.
    await withTenant(tenantId, async (errDb) => {
      await errDb.query(`INSERT INTO connector_run (tenant_id, connector_id, function, status, finished_at, records_read, errors, error_detail)
        VALUES ($1,$2,$3,'failed',now(),$4,1,$5)`, [tenantId, c.connector_id, fn, read, msg]);
      await errDb.query(`UPDATE connector SET status = 'error', last_run_at = now(), last_error = $2 WHERE connector_id = $1`, [c.connector_id, msg]);
      if (c.status !== 'error') {
        await emit(errDb, tenantId, 'connector.degraded', `connectors/${c.connector_id}`, { connector_id: c.connector_id, name: c.name, error: msg });
        await notify(errDb, tenantId, { kind: 'connector', title: `Connector ${c.name} failed`, body: msg, role: 'platform_engineer', severity: 'high', link: `/integrations?connector=${c.connector_id}`, subjectType: 'connector', subjectId: c.connector_id });
      }
    }).catch(() => undefined);
    throw e;
  }
}

/** Execute a change action through the connector that owns the agent's platform. */
export async function actThroughConnector(db: Db, tenantId: string, connectorId: string, req: ActRequest) {
  const c = await getConnector(db, connectorId);
  const adapter = adapterFor(c.kind);
  if (!adapter?.act) throw badRequest(`${adapter?.title ?? c.kind} cannot execute actions`);
  if (!c.act_enabled) throw conflict(`Act scope is not enabled on connector ${c.name}; a tenant admin must enable it`);
  const run = await one(db, `INSERT INTO connector_run (tenant_id, connector_id, function) VALUES ($1,$2,'act') RETURNING run_id`, [tenantId, c.connector_id]);
  try {
    const out = await adapter.act(await contextFor(db, tenantId, c), req);
    await db.query(`UPDATE connector_run SET status = 'succeeded', finished_at = now(), records_written = 1 WHERE run_id = $1`, [run.run_id]);
    return out;
  } catch (e: any) {
    await db.query(`UPDATE connector_run SET status = 'failed', finished_at = now(), errors = 1, error_detail = $2 WHERE run_id = $1`, [run.run_id, String(e.message).slice(0, 1000)]);
    throw e;
  }
}

/** Health summary per connector: last success, lag, error rate, records (FR-INT-03). */
export async function connectorHealth(db: Db) {
  return many(db, `SELECT c.connector_id, c.kind, c.name, c.status, c.enabled, c.act_enabled, c.version, c.last_success_at, c.last_run_at, c.last_error, c.schedule_seconds,
      extract(epoch FROM now() - c.last_success_at)::int AS lag_seconds,
      coalesce(r.runs, 0) AS runs_24h, coalesce(r.failed, 0) AS failed_24h, coalesce(r.records, 0) AS records_24h
    FROM connector c LEFT JOIN LATERAL (SELECT count(*)::int AS runs, count(*) FILTER (WHERE status = 'failed')::int AS failed, sum(records_written)::int AS records
      FROM connector_run WHERE connector_id = c.connector_id AND started_at > now() - interval '24 hours') r ON true ORDER BY c.name`);
}
