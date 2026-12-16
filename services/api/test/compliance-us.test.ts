import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { makeApp, makeTenant, login, client } from './helpers.js';
import { closePool, withTenant } from '../src/db/pool.js';

let app: FastifyInstance;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let api: ReturnType<typeof client>;
let apiB: ReturnType<typeof client>;
let agentId: string;

beforeAll(async () => {
  app = await makeApp();
  A = await makeTenant();
  B = await makeTenant();
  api = client(app, await login(app, A.slug, A.email));
  apiB = client(app, await login(app, B.slug, B.email));
  const bu = (await api.post('/v1/admin/business-units', { key: 'hr', name: 'People', cost_centre: 'CC-9' })).body.bu_id;
  const r = await api.post('/v1/agents', { name: 'Tenant screening assistant', purpose: 'Scores rental applications', category: 'TASK', platform: 'custom', bu_id: bu,
    data_classes: ['personal_basic'], autonomy_level: 2 });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  agentId = r.body.agent_id;
});
afterAll(async () => { await app.close(); await closePool(); });

describe('US state AI law packs', () => {
  it('lists the Colorado and California controls with their evidence mappings', async () => {
    const c = await api.get('/v1/compliance/controls');
    expect(c.status).toBe(200);
    const co = c.body.items.filter((x: any) => x.framework === 'COLORADO_ADMT');
    const ca = c.body.items.filter((x: any) => x.framework === 'CALIFORNIA_AI');
    expect(co.length).toBeGreaterThanOrEqual(6);
    expect(ca.length).toBeGreaterThanOrEqual(10);
    for (const x of [...co, ...ca]) expect(x.mappings.length, x.control_id).toBeGreaterThan(0);
  });

  it('marks the packs not applicable until the agent is assessed for Colorado or California', async () => {
    const r = await api.get(`/v1/agents/${agentId}/compliance`);
    expect(r.status).toBe(200);
    const co = r.body.controls.filter((x: any) => x.framework === 'COLORADO_ADMT');
    expect(co.length).toBeGreaterThan(0);
    expect(co.every((x: any) => x.status === 'not_applicable')).toBe(true);
    expect(r.body.frameworks.COLORADO_ADMT).toBeUndefined();
  });

  it('scopes the packs from the assessment and scores evidence from agent attributes', async () => {
    const a = await api.post(`/v1/agents/${agentId}/assessments`, { answers: { regions: ['US'], us_states: ['Colorado', 'California'], regulated_domain: 'housing', interacts_with_people: true, generates_content: false } });
    expect(a.status, JSON.stringify(a.body)).toBeLessThan(300);
    let r = await api.get(`/v1/agents/${agentId}/compliance`);
    expect(r.body.classification.us_states).toEqual(['CA', 'CO']);
    expect(r.body.frameworks.COLORADO_ADMT.total).toBeGreaterThanOrEqual(6);
    expect(r.body.frameworks.CALIFORNIA_AI.total).toBeGreaterThanOrEqual(5);
    const status = (id: string, ev: string) => r.body.controls.find((x: any) => x.control_id === id && x.evidence_type === ev)?.status;
    expect(status('co_admt.correction', 'consumer_rights')).toBe('gap');
    expect(status('ca_ai.feha_ads_testing', 'evaluation')).toBe('not_applicable'); // housing, not employment
    expect(status('co_admt.anti_discrimination', 'incident_reporting')).toBe('met'); // channel on, nothing overdue

    const p = await api.patch(`/v1/agents/${agentId}`, { custom_attributes: { consumer_rights_url: 'https://example.com/rights', decision_explanation_url: 'https://example.com/explain', human_review_process: 'Leasing manager reviews every decline within 5 days' } });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    r = await api.get(`/v1/agents/${agentId}/compliance`);
    expect(status('co_admt.correction', 'consumer_rights')).toBe('met');
    expect(status('co_admt.adverse_outcome', 'decision_explanation')).toBe('met');
    expect(status('co_admt.human_review', 'human_review')).toBe('partly_met');

    // The summary covers agents past discovery.
    await withTenant(A.tenantId, (db) => db.query(`UPDATE agent SET lifecycle_state = 'Active' WHERE agent_id = $1`, [agentId]));
    const s = await api.get('/v1/compliance/summary');
    expect(s.body.frameworks.COLORADO_ADMT?.in_scope, JSON.stringify(s.body)).toBe(1);
  });
});

describe('AI incident reporting', () => {
  let receipt = '';
  it('accepts an anonymous report without authentication and stores no reporter identity', async () => {
    const f = await app.inject({ url: `/v1/public/incident-reporting/${A.slug}` });
    expect(f.statusCode).toBe(200);
    expect(f.json().categories).toContain('algorithmic_discrimination');

    const r = await app.inject({ method: 'POST', url: '/v1/public/incident-reports', payload: { tenant: A.slug, agent_id: agentId, category: 'algorithmic_discrimination', severity: 'high', summary: 'Declines cluster by zip code', description: 'Applicants from two zip codes are declined far more often.' } });
    expect(r.statusCode, r.body).toBe(201);
    const body = r.json();
    expect(body.ref).toMatch(/^AIR-\d{4}$/);
    expect(body.receipt.length).toBeGreaterThanOrEqual(12);
    receipt = body.receipt;

    const row = await withTenant(A.tenantId, async (db) => (await db.query(`SELECT * FROM ai_incident_report`)).rows[0]);
    expect(row.anonymous).toBe(true);
    expect(row.reporter_id).toBeNull();
    expect(row.receipt_hash).not.toBe(receipt);
    const audit = await withTenant(A.tenantId, async (db) => (await db.query(`SELECT actor_type, actor_id FROM audit_event WHERE action = 'incident_report.submitted'`)).rows);
    expect(audit).toEqual([{ actor_type: 'system', actor_id: 'anonymous-reporter' }]);
  });

  it('lets the reporter check the status with the receipt only', async () => {
    const ok = await app.inject({ method: 'POST', url: '/v1/public/incident-reports/status', payload: { tenant: A.slug, receipt } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().status).toBe('new');
    const bad = await app.inject({ method: 'POST', url: '/v1/public/incident-reports/status', payload: { tenant: A.slug, receipt: 'not-the-receipt-code' } });
    expect(bad.statusCode).toBe(404);
    const otherTenant = await app.inject({ method: 'POST', url: '/v1/public/incident-reports/status', payload: { tenant: B.slug, receipt } });
    expect(otherTenant.statusCode).toBe(404);
  });

  it('shows reports to reviewers, keeps tenants apart, and tracks regulator deadlines', async () => {
    const named = await api.post('/v1/incident-reports', { category: 'misleading_output', summary: 'Wrong deposit amount quoted', description: 'Quoted twice the legal limit.' });
    expect(named.status, JSON.stringify(named.body)).toBe(201);

    const list = await api.get('/v1/incident-reports');
    expect(list.status).toBe(200);
    expect(list.body.items.length).toBe(2);
    const anon = list.body.items.find((x: any) => x.anonymous);
    expect(anon.reporter_id).toBeNull();
    expect(anon.reporter_name).toBeNull();
    expect(anon.receipt_hash).toBeUndefined();
    expect(list.body.items.find((x: any) => !x.anonymous).reporter_name).toBe('Admin');
    expect((await apiB.get('/v1/incident-reports')).body.items.length).toBe(0);

    const closeEarly = await api.patch(`/v1/incident-reports/${anon.report_id}`, { status: 'resolved' });
    expect(closeEarly.status).toBe(400);
    const up = await api.patch(`/v1/incident-reports/${anon.report_id}`, { status: 'investigating', regulator: 'ca_sb53_imminent', reporter_note: 'We are looking into it.' });
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    expect(new Date(up.body.regulator_due_at).getTime()).toBeGreaterThan(Date.now());

    const st = await app.inject({ method: 'POST', url: '/v1/public/incident-reports/status', payload: { tenant: A.slug, receipt } });
    expect(st.json()).toMatchObject({ status: 'investigating', reporter_note: 'We are looking into it.' });
  });

  it('turns an overdue regulator deadline into a compliance gap', async () => {
    const anon = (await api.get('/v1/incident-reports')).body.items.find((x: any) => x.anonymous);
    await api.patch(`/v1/incident-reports/${anon.report_id}`, { regulator_due_at: new Date(Date.now() - 3600_000).toISOString() });
    const r = await api.get(`/v1/agents/${agentId}/compliance`);
    const c = r.body.controls.find((x: any) => x.control_id === 'co_admt.anti_discrimination' && x.evidence_type === 'incident_reporting');
    expect(c.status).toBe('gap');
    await api.patch(`/v1/incident-reports/${anon.report_id}`, { regulator_notified: true });
    const r2 = await api.get(`/v1/agents/${agentId}/compliance`);
    expect(r2.body.controls.find((x: any) => x.control_id === 'co_admt.anti_discrimination' && x.evidence_type === 'incident_reporting').status).toBe('met');
  });

  it('closes the public form when the tenant turns it off', async () => {
    const s = await api.patch('/v1/admin/tenant', { settings: { anonymous_incident_reporting: false } });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    expect((await app.inject({ url: `/v1/public/incident-reporting/${A.slug}` })).statusCode).toBe(404);
    const r = await app.inject({ method: 'POST', url: '/v1/public/incident-reports', payload: { tenant: A.slug, category: 'other', summary: 'x', description: 'y' } });
    expect(r.statusCode).toBe(404);
  });
});
