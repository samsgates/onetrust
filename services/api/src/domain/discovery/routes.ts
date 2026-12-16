import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { many, one } from '../../db/pool.js';
import { notFound } from '../../lib/errors.js';
import { isShadowScanner, resolveMatch, startDiscovery } from './service.js';
import { telemetry } from '../../services/clickhouse.js';

export function discoveryRoutes(r: Router) {
  r.route('POST', '/v1/discovery/runs', 'discovery:run', async (ctx) => {
    const b = ctx.body(z.object({ scope: z.enum(['all', 'shadow']).optional() }).nullish()) ?? {};
    return ctx.tx((db) => startDiscovery(db, ctx.tenantId, 'manual', ctx.p.kind === 'user' ? ctx.p.id : null, { scope: b.scope }));
  }, { status: 202 });
  r.route('GET', '/v1/discovery/runs', 'discovery:run', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT * FROM discovery_run ORDER BY created_at DESC LIMIT 50`) })));
  r.route('GET', '/v1/discovery/runs/:id', 'discovery:run', async (ctx) => ctx.tx(async (db) => {
    const run = await one(db, `SELECT * FROM discovery_run WHERE run_id = $1`, [ctx.params.id]);
    if (!run) throw notFound('Discovery run');
    run.matches = await many(db, `SELECT status, count(*)::int AS n FROM discovery_match WHERE run_id = $1 GROUP BY status`, [run.run_id]);
    return run;
  }));
  // Review queue for matches under 0.9 confidence.
  // ?source=shadow (code and cloud scanners), code, cloud or platform (agent platform connectors).
  r.route('GET', '/v1/discovery/review', 'discovery:resolve', async (ctx) => {
    const { source } = ctx.query(z.object({ source: z.enum(['shadow', 'code', 'cloud', 'platform']).optional() }));
    return ctx.tx(async (db) => ({
      items: await many(db, `SELECT m.*, a.name AS candidate_name, a.platform AS candidate_platform FROM discovery_match m LEFT JOIN agent a ON a.agent_id = m.candidate_agent_id
        WHERE m.status = 'review' AND (CASE $1::text WHEN 'shadow' THEN m.payload->>'source' IN ('code','cloud') WHEN 'platform' THEN m.payload->>'source' IS NULL
          WHEN '' THEN true ELSE m.payload->>'source' = $1 END) ORDER BY m.confidence DESC NULLS LAST, m.created_at LIMIT 500`, [source ?? ''])
    }));
  });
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

  shadowRoutes(r);
}

const SECRET_STATUS = ['open', 'revoked', 'false_positive', 'accepted_risk'] as const;

/** Shadow AI (FR-DSC-06): what the code and cloud scanners found, and the AI keys they found exposed. */
function shadowRoutes(r: Router) {
  r.route('GET', '/v1/discovery/shadow/summary', 'discovery:run', async (ctx) => ctx.tx(async (db) => {
    const findings = await many(db, `SELECT payload->>'source' AS source, payload->'shadow'->>'kind' AS kind, count(*)::int AS n FROM discovery_match
      WHERE status = 'review' AND payload->>'source' IN ('code','cloud') GROUP BY 1, 2 ORDER BY 1, 2`);
    const secrets = await many(db, `SELECT provider, count(*)::int AS n, count(DISTINCT fingerprint)::int AS keys FROM shadow_secret WHERE status = 'open' GROUP BY provider ORDER BY n DESC`);
    const registered = await one(db, `SELECT count(*)::int AS n FROM discovery_match WHERE payload->>'source' IN ('code','cloud') AND status IN ('accepted','linked','auto_linked')`);
    const { ADAPTERS } = await import('../integrations/adapters/catalogue.js');
    const kinds = ADAPTERS.filter(isShadowScanner).map((a) => a.kind);
    const scanners = await many(db, `SELECT connector_id, kind, name, enabled, status, last_run_at FROM connector WHERE kind = ANY($1::text[]) ORDER BY name`, [kinds]).catch(() => []);
    return {
      open_findings: findings.reduce((t, f) => t + f.n, 0), findings,
      open_secrets: secrets.reduce((t, s) => t + s.n, 0), exposed_keys: secrets.reduce((t, s) => t + s.keys, 0), secrets_by_provider: secrets,
      registered_from_shadow: registered?.n ?? 0, scanners, scanner_kinds: kinds
    };
  }));
  r.route('GET', '/v1/discovery/shadow/secrets', 'discovery:resolve', async (ctx) => {
    const { status } = ctx.query(z.object({ status: z.enum([...SECRET_STATUS, 'all']).default('open') }));
    return ctx.tx(async (db) => ({
      items: await many(db, `SELECT secret_id, fingerprint, provider, label, last4, platform, platform_agent_id, resource_name, location, line, url, status, note, first_seen_at, last_seen_at, resolved_by, resolved_at
        FROM shadow_secret WHERE ($1 = 'all' OR status = $1) ORDER BY (status = 'open') DESC, last_seen_at DESC LIMIT 1000`, [status])
    }));
  });
  r.route('POST', '/v1/discovery/shadow/secrets/:id', 'discovery:resolve', async (ctx) => {
    const b = ctx.body(z.object({ status: z.enum(SECRET_STATUS), note: z.string().max(2000).optional() }));
    return ctx.tx(async (db) => {
      const row = await one(db, `UPDATE shadow_secret SET status = $2, note = coalesce($3, note), resolved_by = CASE WHEN $2 = 'open' THEN NULL ELSE $4 END, resolved_at = CASE WHEN $2 = 'open' THEN NULL ELSE now() END
        WHERE secret_id = $1 RETURNING secret_id, provider, platform, resource_name, location, status`, [ctx.params.id, b.status, b.note ?? null, ctx.p.id]);
      if (!row) throw notFound('Exposed key');
      await ctx.audit(db, { action: `discovery.secret_${b.status}`, subjectType: 'shadow_secret', subjectId: row.secret_id, payload: row });
      return row;
    });
  });
}
