import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { makeApp, makeTenant, login, client, PASSWORD } from './helpers.js';
import { closePool, withTenant } from '../src/db/pool.js';
import { generatePack } from '../src/domain/evidence/pack.js';
import { dispatchOutbox } from '../src/worker/webhooks.js';
import { HANDLERS } from '../src/worker/handlers.js';
import { Signer } from '../src/lib/crypto.js';
import { canonicalJson } from '../src/lib/canonical.js';
import { buildBundle } from '../src/domain/governance/bundles.js';

let app: FastifyInstance;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let api: ReturnType<typeof client>;
let apiB: ReturnType<typeof client>;
let buId: string;
let personId: string;

beforeAll(async () => {
  app = await makeApp();
  A = await makeTenant();
  B = await makeTenant();
  api = client(app, await login(app, A.slug, A.email));
  apiB = client(app, await login(app, B.slug, B.email));
  buId = (await api.post('/v1/admin/business-units', { key: 'it', name: 'IT Service', cost_centre: 'CC-1' })).body.bu_id;
  personId = (await api.get('/v1/people?q=Admin')).body.items?.[0]?.person_id;
});
afterAll(async () => { await app.close(); await closePool(); });

describe('platform API', () => {
  it('serves health, metrics and the public signing key', async () => {
    expect((await app.inject({ url: '/healthz' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/metrics' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/v1/signing-keys' })).json().keys[0].alg).toBe('Ed25519');
  });

  it('rejects anonymous and wrong-password calls', async () => {
    expect((await app.inject({ url: '/v1/agents' })).statusCode).toBe(401);
    const r = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { tenant: A.slug, email: A.email, password: 'wrong-password-xx' } });
    expect(r.statusCode).toBe(401);
  });

  it('answers every read endpoint without server errors', async () => {
    const urls = ['/v1/me', '/v1/agents', '/v1/agents/summary', '/v1/intake/items', '/v1/intake/metrics', '/v1/intake/templates', '/v1/policies', '/v1/policies/summary',
      '/v1/compliance/summary', '/v1/compliance/controls', '/v1/approvals', '/v1/kpi-templates', '/v1/ledger/entries', '/v1/ledger/periods', '/v1/value/trend', '/v1/value/rollups?group_by=bu,platform',
      '/v1/telemetry/summary', '/v1/telemetry/timeseries', '/v1/telemetry/agents', '/v1/telemetry/coverage', '/v1/telemetry/runs', '/v1/costs/summary', '/v1/costs/by-platform', '/v1/costs/agents',
      '/v1/costs/budgets', '/v1/costs/imports', '/v1/costs/allocation-rules', '/v1/costs/lines?unallocated=true', '/v1/findings', '/v1/recommendations', '/v1/playbooks', '/v1/actions', '/v1/incidents', '/v1/experiments',
      '/v1/waves', '/v1/portfolio/matrix', '/v1/portfolio/chargeback', '/v1/portfolio/duplicates', '/v1/portfolio/forecast', '/v1/connectors', '/v1/connectors/catalogue', '/v1/discovery/runs',
      '/v1/discovery/review', '/v1/discovery/unattributed', '/v1/admin/users', '/v1/admin/roles', '/v1/admin/tenant', '/v1/admin/api-clients', '/v1/admin/webhooks', '/v1/admin/channels', '/v1/audit',
      '/v1/overview', '/v1/inbox', '/v1/search?q=agent', '/v1/evidence-packs', '/v1/evidence-sources', '/v1/labour-rates', '/v1/business-units', '/v1/models', '/v1/people', '/v1/policy-sets', '/v1/bundles/latest', '/v1/contracts', '/v1/guardrails/summary', '/v1/guardrails/decisions'];
    const failures: string[] = [];
    for (const u of urls) {
      const r = await api.get(u);
      if (r.status >= 400) failures.push(`${u} -> ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
    }
    expect(failures).toEqual([]);
  });

  let agentId: string;
  it('registers an agent, opens intake and enforces the tier 1 contract gate', async () => {
    const r = await api.post('/v1/agents', { name: 'Access request bot', category: 'TASK', platform: 'servicenow', bu_id: buId, owner_id: personId, tech_owner_id: personId, risk_tier: 1, autonomy_level: 3,
      purpose: 'Grants group membership for approved access requests', data_classes: ['internal'], models: ['gpt-4.1'], tools: ['entra.group.add'], user_population: 'employees', policy_keys: ['cost_cap'], fallback_model: 'gpt-4.1-mini' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    agentId = r.body.agent_id;
    expect(r.body.lifecycle_state).toBe('Intake');
    const items = await api.get('/v1/intake/items');
    expect(items.body.items.some((i: any) => i.agent_id === agentId)).toBe(true);
    expect((await api.post(`/v1/agents/${agentId}/transitions`, { to: 'Registered' })).status).toBe(200);
    const refused = await api.post(`/v1/agents/${agentId}/transitions`, { to: 'Approved' });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body.missing)).toMatch(/contract/);
  });

  it('runs the contract approval workflow with owner and finance approvers', async () => {
    const c = await api.post(`/v1/agents/${agentId}/contracts`, {
      outcome_statement: 'Fulfil access requests without manual handling', attribution_method: 'direct',
      primary_kpi: { template: 'itsm.l1_resolved_without_reassignment', evidence_source: 'conn.servicenow.prod:sc_req_item', unit_value: { amount: 6, currency: 'USD' } },
      guard_kpis: [{ name: 'Wrong grants', unit: 'count', max: 0 }], baseline: { value: 0, period: '2026-01-01/2026-03-31' }, target: { net_value_monthly: 8000, date: '2026-12-31' },
      cost_cap_monthly: 1000, build_cost: 24000, build_life_months: 24
    });
    expect(c.status).toBe(201);
    expect(c.body.preview.formula).toMatch(/net value/);
    const sub = await api.post(`/v1/contracts/${c.body.contract_id}/submit`);
    expect(sub.status).toBe(200);
    expect(sub.body.status).toBe('in_review');
    // The requester may not approve their own contract.
    expect((await api.post(`/v1/contracts/${c.body.contract_id}/approve`, {})).status).toBe(403);
    const u = await api.post('/v1/admin/users', { email: `fin@${A.slug}.example.com`, display_name: 'Finance approver', password: PASSWORD, roles: [{ role: 'business_owner', bu_ids: null }, { role: 'finops_analyst', bu_ids: null }] });
    expect(u.status).toBe(201);
    const fin = client(app, await login(app, A.slug, `fin@${A.slug}.example.com`));
    expect((await fin.post(`/v1/contracts/${c.body.contract_id}/approve`, {})).status).toBe(200);
    const done = await fin.post(`/v1/contracts/${c.body.contract_id}/approve`, {});
    expect(done.status).toBe(200);
    expect(done.body.status).toBe('approved');
    const ok = await api.post(`/v1/agents/${agentId}/transitions`, { to: 'Approved' });
    expect(ok.status).toBe(200);
    expect(ok.body.lifecycle_state).toBe('Approved');
  });

  it('isolates tenants with row-level security', async () => {
    expect((await apiB.get(`/v1/agents/${agentId}`)).status).toBe(404);
    expect((await apiB.get('/v1/agents')).body.items.length).toBe(0);
  });

  it('builds a signed bundle the gateway can verify', async () => {
    const r = await app.inject({ url: '/internal/bundle', headers: { authorization: 'Bearer test-internal-token-0123456789abcdef0123', 'x-tenant-id': A.tenantId } });
    expect(r.statusCode).toBe(200);
    const b = r.json();
    const key = (await app.inject({ url: '/v1/signing-keys' })).json().keys[0].public_key_pem;
    expect(createHash('sha256').update(b.payload).digest('hex')).toBe(b.sha256);
    expect(Signer.verify(key, b.payload, b.signature)).toBe(true);
    const manifest = JSON.parse(b.payload);
    expect(manifest.agents.find((a: any) => a.agent_id === agentId).contract.cost_cap_monthly).toBe(1000);
    expect(canonicalJson(manifest)).toBe(b.payload);
    const bad = await app.inject({ url: '/internal/bundle', headers: { authorization: 'Bearer wrong', 'x-tenant-id': A.tenantId } });
    expect(bad.statusCode).toBe(401);
  });

  it('carries the provider passthrough setting in the bundle, off by default', async () => {
    const fetchManifest = async () => JSON.parse((await app.inject({ url: '/internal/bundle', headers: { authorization: 'Bearer test-internal-token-0123456789abcdef0123', 'x-tenant-id': A.tenantId } })).json().payload);
    expect((await fetchManifest()).provider_passthrough).toBe(false);
    expect((await api.patch('/v1/admin/tenant', { settings: { gateway_provider_passthrough: 'yes' } })).status).toBe(422);
    expect((await api.patch('/v1/admin/tenant', { settings: { gateway_provider_passthrough: true } })).status).toBe(200);
    const job = await withTenant(A.tenantId, (db) => db.query(`SELECT count(*)::int AS n FROM job WHERE kind = 'policy.bundle_build' AND status = 'queued'`));
    expect(job.rows[0].n).toBeGreaterThan(0);
    await withTenant(A.tenantId, (db) => buildBundle(db, A.tenantId));
    expect((await fetchManifest()).provider_passthrough).toBe(true);
    await api.patch('/v1/admin/tenant', { settings: { gateway_provider_passthrough: false } });
    await withTenant(A.tenantId, (db) => buildBundle(db, A.tenantId));
    expect((await fetchManifest()).provider_passthrough).toBe(false);
  });

  it('tells agents where to connect', async () => {
    const r = await api.get('/v1/connect-info');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ brand_slug: expect.any(String), agent_id_attribute: expect.stringMatching(/\.agent\.id$/) });
    expect((await app.inject({ url: '/v1/connect-info' })).statusCode).toBe(401);
  });

  it('uses the kill switch with typed confirmation and opens an incident', async () => {
    expect((await api.post(`/v1/agents/${agentId}/kill`, { confirm_name: 'wrong', reason: 'suspicious grants' })).status).toBe(400);
    const k = await api.post(`/v1/agents/${agentId}/kill`, { confirm_name: 'Access request bot', reason: 'suspicious grants seen in audit' });
    expect(k.status).toBe(200);
    expect(k.body.state).toBe('Paused');
    const inc = await api.get('/v1/incidents');
    expect(inc.body.items.some((i: any) => i.agent_id === agentId)).toBe(true);
    const bundle = (await app.inject({ url: '/internal/bundle', headers: { authorization: 'Bearer test-internal-token-0123456789abcdef0123', 'x-tenant-id': A.tenantId } })).json();
    expect(JSON.parse(bundle.payload).agents.find((a: any) => a.agent_id === agentId).state).toBe('Paused');
  });

  it('computes the L1 example through the API to the cent', async () => {
    // A fresh tenant, so the shared platform cost is split exactly as in the PRD example.
    const C = await makeTenant();
    await withTenant(C.tenantId, async (db) => { const { seedDemo } = await import('../src/db/seed.js'); await seedDemo(db, C.tenantId); });
    const api = client(app, await login(app, C.slug, C.email));
    const agents = await api.get('/v1/agents?q=L1');
    const l1 = agents.body.items.find((a: any) => a.slug === 'l1-support-resolver');
    const now = new Date();
    const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
    const v = await api.get(`/v1/agents/${l1.agent_id}/value?period=${prev}`);
    expect(v.status).toBe(200);
    expect(v.body.benefit).toBe(54000);
    expect(v.body.cost).toBe(24000);
    expect(v.body.net_value).toBe(30000);
    const entries = await api.get(`/v1/ledger/entries?agent_id=${l1.agent_id}&period=${prev}&limit=500`);
    expect(entries.body.items.length).toBeGreaterThan(0);
    for (const e of entries.body.items) expect(e.source_refs.length).toBeGreaterThan(0);
    const lineage = await api.get(`/v1/lineage/value:${l1.agent_id}:${prev}`);
    expect(lineage.body.figure.net_value).toBe(30000);
    const close = await api.post(`/v1/ledger/periods/${prev}/close`);
    expect(close.status).toBe(200);
    const overview = await api.get(`/v1/overview?period=${prev}`);
    expect(overview.body.net_value.value).toBeGreaterThanOrEqual(30000);
    const dq = await api.get(`/v1/agents/${l1.agent_id}/data-quality`);
    expect(dq.status).toBe(200);
    // Load the same demo estate into tenant A for the change-management tests below.
    await withTenant(A.tenantId, async (db) => { const { seedDemo } = await import('../src/db/seed.js'); await seedDemo(db, A.tenantId); });
  });

  it('produces an evidence pack whose manifest hashes and signature verify', async () => {
    const p = await api.post('/v1/evidence-packs', { agent_id: agentId, period_from: '2026-01-01', period_to: new Date().toISOString().slice(0, 10) });
    expect(p.status).toBeLessThan(300);
    await withTenant(A.tenantId, (db) => generatePack(db, A.tenantId, p.body.pack_id));
    const manifest = (await api.get(`/v1/evidence-packs/${p.body.pack_id}/files/manifest`)).raw.rawPayload;
    const sig = (await api.get(`/v1/evidence-packs/${p.body.pack_id}/files/signature`)).raw.body;
    const pdf = (await api.get(`/v1/evidence-packs/${p.body.pack_id}/files/pdf`)).raw.rawPayload;
    const key = (await app.inject({ url: '/v1/signing-keys' })).json().keys[0].public_key_pem;
    expect(Signer.verify(key, manifest, sig)).toBe(true);
    const m = JSON.parse(manifest.toString());
    expect(m.files.find((f: any) => f.name === 'evidence.pdf').sha256).toBe(createHash('sha256').update(pdf).digest('hex'));
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
  });

  it('provisions users through SCIM with a scoped key', async () => {
    const c = await api.post('/v1/admin/api-clients', { name: 'Entra provisioning', roles: ['tenant_admin'], scopes: ['scim'] });
    expect(c.status).toBe(201);
    const scim = client(app, c.body.api_key);
    expect((await scim.get('/v1/agents')).status).toBe(401);
    const u = await scim.post('/scim/v2/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: `new.user@${A.slug}.example.com`, displayName: 'New User', active: true });
    expect(u.status).toBe(201);
    const found = await scim.get(`/scim/v2/Users?filter=${encodeURIComponent(`userName eq "new.user@${A.slug}.example.com"`)}`);
    expect(found.body.totalResults).toBe(1);
    const g = await scim.patch('/scim/v2/Groups/auditor', { Operations: [{ op: 'add', path: 'members', value: [{ value: u.body.id }] }] });
    expect(g.body.members.some((m: any) => m.value === u.body.id)).toBe(true);
    const off = await scim.patch(`/scim/v2/Users/${u.body.id}`, { Operations: [{ op: 'replace', value: { active: false } }] });
    expect(off.body.active).toBe(false);
  });

  it('answers GraphQL with a depth limit', async () => {
    const ok = await api.post('/v1/graphql', { query: '{ agents(first: 5) { nodes { name lifecycleState contract { status } } } }' });
    expect(ok.body.errors).toBeUndefined();
    expect(ok.body.data.agents.nodes.length).toBeGreaterThan(0);
    const deep = await api.post('/v1/graphql', { query: '{ findings { agent { findings { agent { findings { agent { findings { id } } } } } } } }' });
    expect(deep.body.errors[0].message).toMatch(/depth/);
  });

  it('runs change actions with approval for destructive steps', async () => {
    const l1 = (await api.get('/v1/agents?q=L1')).body.items.find((a: any) => a.slug === 'l1-support-resolver');
    const recs = await api.get('/v1/recommendations');
    expect(recs.status).toBe(200);
    const a = await api.post('/v1/actions', { agent_id: l1.agent_id, action_type: 'pause', title: 'Pause for review', reason: 'quality review' });
    expect(a.status).toBe(201);
    expect(a.body.state).toBe('pending_approval');
    const m = await api.post('/v1/actions', { action_type: 'manual', title: 'Review HITL thresholds', reason: 'HITL heavy' });
    expect(m.body.state).toBe('approved');
    await withTenant(A.tenantId, (db) => HANDLERS['action.execute'](db, A.tenantId, { action_id: m.body.action_id }));
    expect((await api.get(`/v1/actions/${m.body.action_id}`)).body.state).toBe('executing');
    const done = await api.post(`/v1/actions/${m.body.action_id}/complete`, { note: 'thresholds raised' });
    expect(done.body.state).toBe('executed');
  });

  it('runs scheduled jobs without errors', async () => {
    for (const k of ['findings.detect', 'approvals.sla', 'policy.bundle_build', 'connectors.schedule', 'experiments.guard', 'audit.anchor', 'maintenance.retention', 'governance.recertification_scan', 'webhooks.dispatch', 'webhooks.deliver']) {
      await withTenant(A.tenantId, (db) => HANDLERS[k](db, A.tenantId, {}));
    }
  });

  it('records webhooks and keeps the audit chain intact', async () => {
    const w = await api.post('/v1/admin/webhooks', { name: 'SIEM', url: 'https://siem.example.com/hook', event_types: ['agent.state_changed', 'finding.created'] });
    expect(w.status).toBe(201);
    expect(w.body.signing_secret).toMatch(/^whsec_/);
    await withTenant(A.tenantId, (db) => dispatchOutbox(db, A.tenantId));
    const v = await api.post('/v1/audit/verify', {});
    expect(v.body.ok).toBe(true);
    expect(v.body.checked).toBeGreaterThan(10);
    const log = await api.get('/v1/audit?action=agent.kill_switch');
    expect(log.body.items.length).toBe(1);
  });

  it('rejects secrets in connector configuration', async () => {
    const bad = await api.post('/v1/connectors', { kind: 'servicenow', name: 'sn', config: { instance_url: 'https://x.service-now.com', password: 'hunter2' } });
    expect(bad.status).toBe(400);
    const good = await api.post('/v1/connectors', { kind: 'servicenow', name: 'sn', config: { instance_url: 'https://x.service-now.com' }, credential_ref: 'vault://kv/data/servicenow#password' });
    expect(good.status).toBe(201);
  });
});
