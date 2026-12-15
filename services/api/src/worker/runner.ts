import { getPool, withTenant, withTx } from '../db/pool.js';
import { config } from '../config.js';
import { HANDLERS, ensurePartitions } from './handlers.js';
import { refreshGateways } from '../services/policy-engine.js';

interface Job { job_id: string; tenant_id: string | null; kind: string; payload: any; attempts: number; max_attempts: number }

/** Claim one job with SKIP LOCKED so many workers can run safely. */
async function claim(workerId: string): Promise<Job | null> {
  const r = await getPool().query(`UPDATE job SET status = 'running', locked_by = $1, locked_at = now(), attempts = attempts + 1
    WHERE job_id = (SELECT job_id FROM job WHERE status = 'queued' AND run_at <= now() ORDER BY run_at, created_at FOR UPDATE SKIP LOCKED LIMIT 1)
    RETURNING job_id, tenant_id, kind, payload, attempts, max_attempts`, [workerId]);
  return r.rows[0] ?? null;
}

export async function runJob(job: Job): Promise<void> {
  const handler = HANDLERS[job.kind];
  try {
    if (!handler) throw new Error(`No handler for job kind ${job.kind}`);
    if (!job.tenant_id) throw new Error('Job has no tenant');
    const result = await withTenant(job.tenant_id, (db) => handler(db, job.tenant_id!, job.payload));
    // Post-commit gateway refresh so gateways always see the newly committed bundle revision.
    if (result && typeof result === 'object' && ((result as any).refresh_gateways || (job.kind === 'policy.bundle_build' && (result as any).changed))) {
      await refreshGateways();
    }
    const serialized = JSON.stringify(result ?? null);
    const stored = serialized && serialized.length > 100_000 ? JSON.stringify({ truncated: true, bytes: serialized.length }) : (serialized ?? null);
    await getPool().query(`UPDATE job SET status = 'succeeded', finished_at = now(), result = $2::jsonb, last_error = NULL, locked_by = NULL, locked_at = NULL WHERE job_id = $1`, [job.job_id, stored]);
  } catch (e: any) {
    const dead = job.attempts >= job.max_attempts;
    const backoff = Math.min(3600, 15 * 2 ** job.attempts);
    await getPool().query(`UPDATE job SET status = $2, last_error = $3, run_at = now() + make_interval(secs => $4), locked_by = NULL, locked_at = NULL, finished_at = CASE WHEN $2 = 'dead' THEN now() END WHERE job_id = $1`,
      [job.job_id, dead ? 'dead' : 'queued', String(e?.stack ?? e).slice(0, 4000), backoff]);
    console.error(JSON.stringify({ level: 'error', msg: 'job failed', job_id: job.job_id, kind: job.kind, attempt: job.attempts, dead, error: String(e?.message ?? e) }));
  }
}

/** Recurring schedules. Each entry enqueues one job per active tenant, deduplicated. */
const SCHEDULES: { name: string; everySeconds: number; kind: string; payload?: () => Record<string, unknown> }[] = [
  { name: 'webhooks.dispatch', everySeconds: 5, kind: 'webhooks.dispatch' },
  { name: 'webhooks.deliver', everySeconds: 15, kind: 'webhooks.deliver' },
  { name: 'approvals.sla', everySeconds: 60, kind: 'approvals.sla' },
  { name: 'policy.bundle_build', everySeconds: 300, kind: 'policy.bundle_build' },
  { name: 'connectors.schedule', everySeconds: 300, kind: 'connectors.schedule' },
  { name: 'experiments.guard', everySeconds: 900, kind: 'experiments.guard' },
  { name: 'evaluations.run', everySeconds: 120, kind: 'evaluations.run' },
  // Value engine: hourly refresh of today and yesterday; nightly recompute of the last 7 days for late data.
  { name: 'ledger.hourly', everySeconds: 3600, kind: 'ledger.compute_all', payload: () => { const d = new Date(); const y = new Date(d.getTime() - 86400_000); return { from: y.toISOString().slice(0, 10), to: d.toISOString().slice(0, 10) }; } },
  { name: 'ledger.nightly', everySeconds: 86400, kind: 'ledger.compute_all', payload: () => { const d = new Date(Date.now() - 86400_000); const f = new Date(Date.now() - 8 * 86400_000); return { from: f.toISOString().slice(0, 10), to: d.toISOString().slice(0, 10) }; } },
  { name: 'findings.detect', everySeconds: 6 * 3600, kind: 'findings.detect' },
  { name: 'discovery', everySeconds: 6 * 3600, kind: 'discovery.start' },
  { name: 'mcp.discovery', everySeconds: 6 * 3600, kind: 'mcp.discovery' },
  { name: 'recertification', everySeconds: 86400, kind: 'governance.recertification_scan' },
  { name: 'audit.anchor', everySeconds: 86400, kind: 'audit.anchor' },
  { name: 'retention', everySeconds: 86400, kind: 'maintenance.retention' }
];

async function tick(): Promise<void> {
  await withTx(async (db) => {
    // One scheduler at a time across replicas.
    const lock = await db.query(`SELECT pg_try_advisory_xact_lock(727275) AS ok`);
    if (!lock.rows[0].ok) return;
    const tenants = (await db.query(`SELECT tenant_id FROM tenant WHERE status = 'active'`)).rows.map((r) => r.tenant_id as string);
    for (const s of SCHEDULES) {
      const st = await db.query(`SELECT last_run_at FROM schedule_state WHERE name = $1`, [s.name]);
      const last = st.rows[0]?.last_run_at ? new Date(st.rows[0].last_run_at).getTime() : 0;
      if (Date.now() - last < s.everySeconds * 1000) continue;
      for (const t of tenants) {
        if (s.kind === 'discovery.start') {
          await db.query('SAVEPOINT sched_disc');
          try {
            await db.query("SELECT set_config('app.tenant_id', $1, true)", [t]);
            const { startDiscovery } = await import('../domain/discovery/service.js');
            const has = await db.query(`SELECT 1 FROM connector WHERE enabled LIMIT 1`);
            if (has.rowCount) await startDiscovery(db, t, 'schedule', null);
            await db.query("SELECT set_config('app.tenant_id', '', true)");
            await db.query('RELEASE SAVEPOINT sched_disc');
          } catch (err: any) {
            await db.query('ROLLBACK TO SAVEPOINT sched_disc');
            await db.query("SELECT set_config('app.tenant_id', '', true)");
            console.error(JSON.stringify({ level: 'error', msg: 'scheduled discovery failed', tenant_id: t, error: String(err?.message ?? err) }));
          }
          continue;
        }
        await db.query(`INSERT INTO job (tenant_id, kind, payload, dedupe_key, max_attempts) VALUES ($1,$2,$3,$4,3)
          ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status = 'queued' DO NOTHING`, [t, s.kind, s.payload?.() ?? {}, `sched:${s.name}:${t}`]);
      }
      await db.query(`INSERT INTO schedule_state (name, last_run_at) VALUES ($1, now()) ON CONFLICT (name) DO UPDATE SET last_run_at = now()`, [s.name]);
    }
  });
}

/** Requeue (or dead-letter) jobs whose worker died mid-run. */
async function reapStale() {
  await getPool().query(`UPDATE job
    SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'queued' END,
        finished_at = CASE WHEN attempts >= max_attempts THEN now() ELSE finished_at END,
        last_error = CASE WHEN attempts >= max_attempts THEN coalesce(last_error, 'worker timed out repeatedly') ELSE last_error END,
        locked_by = NULL, locked_at = NULL
    WHERE status = 'running' AND locked_at < now() - interval '30 minutes'`);
}

export async function startWorker(signal: AbortSignal): Promise<void> {
  const cfg = config();
  await ensurePartitions();
  let lastTick = 0, lastReap = 0, lastPart = Date.now();
  const loops = Array.from({ length: cfg.WORKER_CONCURRENCY }, async (_, i) => {
    while (!signal.aborted) {
      if (i === 0 && Date.now() - lastTick > 5_000) { lastTick = Date.now(); await tick().catch((e) => console.error('scheduler', e)); }
      if (i === 0 && Date.now() - lastReap > 60_000) { lastReap = Date.now(); await reapStale().catch(() => undefined); }
      if (i === 0 && Date.now() - lastPart > 86400_000) { lastPart = Date.now(); await ensurePartitions().catch(() => undefined); }
      const job = await claim(`${cfg.WORKER_ID}-${i}`).catch((e) => { console.error('claim', e.message); return null; });
      if (job) await runJob(job);
      else await new Promise((r) => setTimeout(r, 1000));
    }
  });
  await Promise.all(loops);
}
