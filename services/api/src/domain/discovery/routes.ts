import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { many, one } from '../../db/pool.js';
import { notFound } from '../../lib/errors.js';
import { resolveMatch, startDiscovery } from './service.js';
import { telemetry } from '../../services/clickhouse.js';

export function discoveryRoutes(r: Router) {
  r.route('POST', '/v1/discovery/runs', 'discovery:run', async (ctx) => ctx.tx((db) => startDiscovery(db, ctx.tenantId, 'manual', ctx.p.kind === 'user' ? ctx.p.id : null)), { status: 202 });
  r.route('GET', '/v1/discovery/runs', 'discovery:run', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT * FROM discovery_run ORDER BY created_at DESC LIMIT 50`) })));
  r.route('GET', '/v1/discovery/runs/:id', 'discovery:run', async (ctx) => ctx.tx(async (db) => {
    const run = await one(db, `SELECT * FROM discovery_run WHERE run_id = $1`, [ctx.params.id]);
    if (!run) throw notFound('Discovery run');
    run.matches = await many(db, `SELECT status, count(*)::int AS n FROM discovery_match WHERE run_id = $1 GROUP BY status`, [run.run_id]);
    return run;
  }));
  // Review queue for matches under 0.9 confidence.
  r.route('GET', '/v1/discovery/review', 'discovery:resolve', async (ctx) => ctx.tx(async (db) => ({
    items: await many(db, `SELECT m.*, a.name AS candidate_name, a.platform AS candidate_platform FROM discovery_match m LEFT JOIN agent a ON a.agent_id = m.candidate_agent_id
      WHERE m.status = 'review' ORDER BY m.confidence DESC NULLS LAST, m.created_at LIMIT 500`)
  })));
  r.route('POST', '/v1/discovery/review/:id', 'discovery:resolve', async (ctx) => {
    const b = ctx.body(z.object({ decision: z.enum(['accept', 'reject', 'new']), agent_id: z.string().uuid().optional() }));
    return ctx.tx(async (db) => {
      const out = await resolveMatch(db, ctx.tenantId, ctx.params.id, b.decision, ctx.p.id, b.agent_id);
      if (!out) throw notFound('Pending match');
      await ctx.audit(db, { action: `discovery.match_${b.decision}`, subjectType: 'discovery_match', subjectId: ctx.params.id, payload: out });
      return out;
    });
  });
  // Unattributed telemetry (FR-TEL-05, FR-DSC-06): traffic without a registered agent.
  r.route('GET', '/v1/discovery/unattributed', 'telemetry:read', async (ctx) => ({
    items: await telemetry().query(`SELECT service_name, platform, fingerprint, count() AS spans, max(ts) AS last_seen FROM unattributed
      WHERE tenant_id = {tenant_id:UUID} AND ts >= now() - INTERVAL 7 DAY GROUP BY service_name, platform, fingerprint ORDER BY spans DESC LIMIT 200`, { tenant_id: ctx.tenantId }),
    telemetry_available: telemetry().available()
  }));
}
