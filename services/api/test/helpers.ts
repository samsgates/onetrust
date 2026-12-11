import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/http/app.js';
import { registerAll } from '../src/server.js';
import { getPool, withTenant } from '../src/db/pool.js';
import { createLocalUser } from '../src/auth/routes.js';
import { setPolicyEngineForTests } from '../src/services/policy-engine.js';
import { setIntelligenceForTests } from '../src/services/intelligence.js';
import { randomBytes } from 'node:crypto';

export const PASSWORD = 'a-long-test-password-123';

export async function makeApp(): Promise<FastifyInstance> {
  // The Rego engine lives in the gateway (Go) and has its own tests; here it is stubbed.
  setPolicyEngineForTests({
    compile: async (rego) => ({ ok: /package /.test(rego), errors: /package /.test(rego) ? [] : ['missing package'], package: /package ([\w.]+)/.exec(rego)?.[1] }),
    test: async () => ({ passed: 1, failed: 0, results: [{ name: 'test_ok', pass: true }] }),
    evaluate: async (_rego, inputs) => ({ decisions: inputs.map(() => []), errors: [] })
  });
  setIntelligenceForTests({
    duplicates: async () => ({ clusters: [] }),
    forecast: async (series, horizon) => ({ method: 'stub', points: Array.from({ length: horizon }, (_, i) => ({ period: `p${i}`, mean: series.at(-1)!.value, lower: 0, upper: 0 })) }),
    anomalies: async () => ({ anomalies: [] }),
    suggestKpi: async () => ({ suggestions: [] })
  });
  return buildApp(registerAll);
}

export async function makeTenant(): Promise<{ tenantId: string; slug: string; email: string }> {
  const slug = `t-${randomBytes(5).toString('hex')}`;
  const r = await getPool().query(`INSERT INTO tenant (slug, name, settings) VALUES ($1,$2,'{"two_person_policy_enforce": true}') RETURNING tenant_id`, [slug, `Tenant ${slug}`]);
  const tenantId = r.rows[0].tenant_id;
  const email = `admin@${slug}.example.com`;
  await withTenant(tenantId, async (db) => {
    const { seedBaseline } = await import('../src/db/seed.js');
    await seedBaseline(db, tenantId);
    const u = await createLocalUser(db, tenantId, email, 'Admin', PASSWORD, ['tenant_admin']);
    const p = await db.query(`INSERT INTO person (tenant_id, directory_id, email, display_name) VALUES ($1,$2,$2,'Admin') RETURNING person_id`, [tenantId, email]);
    await db.query(`UPDATE app_user SET person_id = $2 WHERE user_id = $1`, [u.user_id, p.rows[0].person_id]);
  });
  return { tenantId, slug, email };
}

export async function login(app: FastifyInstance, tenant: string, email: string, password = PASSWORD): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { tenant, email, password } });
  if (r.statusCode !== 200) throw new Error(`login failed ${r.statusCode} ${r.body}`);
  return r.json().access_token;
}

export function client(app: FastifyInstance, token: string) {
  const call = async (method: string, url: string, payload?: unknown) => {
    const r = await app.inject({ method: method as any, url, payload: payload as any, headers: { authorization: `Bearer ${token}` } });
    let body: any = r.body;
    try { body = r.json(); } catch { /* not json */ }
    return { status: r.statusCode, body, raw: r };
  };
  return { get: (u: string) => call('GET', u), post: (u: string, p?: unknown) => call('POST', u, p ?? {}), patch: (u: string, p: unknown) => call('PATCH', u, p), put: (u: string, p: unknown) => call('PUT', u, p), del: (u: string) => call('DELETE', u) };
}
