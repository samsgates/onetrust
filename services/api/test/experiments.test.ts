import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { makeApp, makeTenant, login, client } from './helpers.js';
import { closePool, withTenant } from '../src/db/pool.js';
import { setTelemetryForTests, type TelemetryStore } from '../src/services/clickhouse.js';
import { collectEvidence } from '../src/domain/evidence/pack.js';

const TRACE = randomBytes(16).toString('hex');
const fake: TelemetryStore = {
  available: () => true,
  async query<T>(sql: string, p: any): Promise<T[]> {
    if (/FROM spans/.test(sql) && p.trace_id === TRACE) {
      return [
        { span_id: '1111111111111111', agent_id: '00000000-0000-0000-0000-000000000000', start_ts: '2026-12-15 01:00:00.000000', content_in: '', content_out: '' },
        { span_id: '2222222222222222', agent_id: '00000000-0000-0000-0000-000000000000', start_ts: '2026-12-15 01:00:01.000000', content_in: JSON.stringify([{ role: 'user', content: 'Which VPN do I use abroad?' }]), content_out: JSON.stringify([{ role: 'assistant', content: 'Use GlobalProtect.' }]) }
      ] as T[];
    }
    return [];
  }
};

let app: FastifyInstance;
let api: ReturnType<typeof client>;
let tenantId: string;
let buId: string;
let personId: string;
let agentId: string;
let datasetId: string;
let examples: any[];
let failedExp: string;

const profile = (name: string, tier = 3) => ({
  name, category: 'CONV', platform: 'custom', bu_id: buId, owner_id: personId, tech_owner_id: personId, risk_tier: tier, autonomy_level: 2,
  purpose: 'Answers employee questions about remote access', data_classes: ['internal'], models: ['gpt-4.1'], tools: ['kb.search'], user_population: 'employees', policy_keys: ['cost_cap']
});

beforeAll(async () => {
  setTelemetryForTests(fake);
  app = await makeApp();
  const t = await makeTenant();
  tenantId = t.tenantId;
  api = client(app, await login(app, t.slug, t.email));
  buId = (await api.post('/v1/admin/business-units', { key: 'it', name: 'IT', cost_centre: 'CC-3' })).body.bu_id;
  personId = (await api.get('/v1/people?q=Admin')).body.items?.[0]?.person_id;
  const a = await api.post('/v1/agents', profile('VPN helper'));
  expect(a.status, JSON.stringify(a.body)).toBe(201);
  agentId = a.body.agent_id;
  expect((await api.post(`/v1/agents/${agentId}/transitions`, { to: 'Registered' })).status).toBe(200);
});
afterAll(async () => { await app.close(); await closePool(); });

describe('datasets', () => {
  it('creates a versioned dataset and adds an example from a trace', async () => {
    const d = await api.post('/v1/datasets', { name: 'vpn-regression', agent_id: agentId, examples: [
      { input: 'How do I connect to the VPN?', expected_output: 'GlobalProtect' },
      { input: 'Is the VPN required at the office?', expected_output: 'no' },
      { input: { question: 'VPN client name?' }, expected_output: 'GlobalProtect', metadata: { topic: 'client' } }
    ] });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    datasetId = d.body.dataset_id;
    expect((await api.post('/v1/datasets', { name: 'vpn-regression' })).status).toBe(409);
    const fromTrace = await api.post(`/v1/datasets/${datasetId}/examples/from-trace`, { trace_id: TRACE });
    expect(fromTrace.status, JSON.stringify(fromTrace.body)).toBe(201);
    expect(fromTrace.body).toMatchObject({ input: 'Which VPN do I use abroad?', expected_output: 'Use GlobalProtect.', source_trace_id: TRACE, version: 2 });
    const removed = await api.del(`/v1/datasets/${datasetId}/examples/${fromTrace.body.example_id}`);
    expect(removed.body.version).toBe(3);
    const now = await api.get(`/v1/datasets/${datasetId}`);
    expect(now.body.examples).toHaveLength(3);
    expect((await api.get(`/v1/datasets/${datasetId}?version=2`)).body.examples).toHaveLength(4);
    examples = now.body.examples;
    expect(examples[2].input).toBe('{"question":"VPN client name?"}');
  });
});

describe('experiments and the quality gate', () => {
  it('blocks approval until the current version passes an experiment on its regression dataset', async () => {
    const g = await api.put(`/v1/agents/${agentId}/regression-dataset`, { dataset_id: datasetId });
    expect(g.body).toMatchObject({ required: true, passed: false });
    const refused = await api.post(`/v1/agents/${agentId}/transitions`, { to: 'Approved' });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body.missing)).toMatch(/quality gate/);
  });

  it('scores submitted outputs and fails an experiment under the required pass rate', async () => {
    expect((await api.post(`/v1/datasets/${datasetId}/experiments`, { name: 'x', evaluators: [{ template: 'nope' }] })).status).toBe(400);
    const x = await api.post(`/v1/datasets/${datasetId}/experiments`, { name: 'v1 first try', agent_id: agentId, evaluators: [{ template: 'contains_expected' }, { template: 'pii_leak' }], required_pass_rate: 0.8, source: 'ci', metadata: { commit: 'abc123' } });
    expect(x.status, JSON.stringify(x.body)).toBe(201);
    expect(x.body.examples).toHaveLength(3);
    expect(x.body.dataset_version).toBe(3);
    failedExp = x.body.experiment_id;
    const res = await api.post(`/v1/dataset-experiments/${failedExp}/results`, { results: [
      { example_id: examples[0].example_id, output: 'Install GlobalProtect and sign in.', latency_ms: 800 },
      { example_id: examples[1].example_id, output: 'Yes, always.', latency_ms: 700 }
    ] });
    expect(res.body).toMatchObject({ recorded: 2, passed: 1 });
    // The third example has no output: it counts as failed.
    const done = await api.post(`/v1/dataset-experiments/${failedExp}/complete`);
    expect(done.body).toMatchObject({ status: 'completed', passed: false });
    expect(done.body.summary).toMatchObject({ examples: 3, results: 2, missing: 1, passed: 1 });
    expect(done.body.summary.evaluators.contains_expected.pass_rate).toBeCloseTo(1 / 3);
    expect((await api.post(`/v1/dataset-experiments/${failedExp}/complete`)).status).toBe(409);
    const gate = await api.get(`/v1/agents/${agentId}/quality-gate`);
    expect(gate.body).toMatchObject({ required: true, passed: false, current_version: 1 });
    expect(gate.body.reason).toMatch(/failed/);
  });

  it('passes with a better run, compares with the baseline and lets the agent be approved and go live', async () => {
    const x = await api.post(`/v1/datasets/${datasetId}/experiments`, { name: 'v1 fixed', agent_id: agentId, evaluators: [{ template: 'contains_expected' }], baseline_experiment_id: failedExp });
    const id = x.body.experiment_id;
    await api.post(`/v1/dataset-experiments/${id}/results`, { results: examples.map((e: any, i: number) => ({ example_id: e.example_id, output: i === 1 ? 'No' : 'Use GlobalProtect', latency_ms: 500 })) });
    const done = await api.post(`/v1/dataset-experiments/${id}/complete`);
    expect(done.body).toMatchObject({ passed: true });
    expect(done.body.summary.baseline.delta).toBeCloseTo(2 / 3);
    const detail = await api.get(`/v1/dataset-experiments/${id}`);
    expect(detail.body.results).toHaveLength(3);
    expect(detail.body.results[0].baseline.passed).toBe(true);
    expect(detail.body.regressions).toEqual([]);
    const ok = await api.post(`/v1/agents/${agentId}/transitions`, { to: 'Approved' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const live = await api.post(`/v1/agents/${agentId}/transitions`, { to: 'Active' });
    expect(live.status, JSON.stringify(live.body)).toBe(200);
  });

  it('raises a finding when a live agent changes version without a passing experiment', async () => {
    const u = await api.patch(`/v1/agents/${agentId}`, { models: ['gpt-4.1', 'gpt-4.1-mini'] });
    expect(u.status, JSON.stringify(u.body)).toBe(200);
    const gate = await api.get(`/v1/agents/${agentId}/quality-gate`);
    expect(gate.body).toMatchObject({ passed: false, current_version: 2 });
    const f = await api.get(`/v1/findings?agent_id=${agentId}`);
    expect((f.body.items ?? []).some((x: any) => x.type === 'quality_drift' && /version 2/.test(x.title))).toBe(true);
  });

  it('applies the gate by risk tier from the tenant setting', async () => {
    expect((await api.put('/v1/quality-gate', { tiers: [2, 3, 3] })).body).toEqual({ tiers: [2, 3] });
    const b = (await api.post('/v1/agents', profile('Leave planner'))).body;
    await api.post(`/v1/agents/${b.agent_id}/transitions`, { to: 'Registered' });
    const refused = await api.post(`/v1/agents/${b.agent_id}/transitions`, { to: 'Approved' });
    expect(refused.status).toBe(409);
    expect((await api.get(`/v1/agents/${b.agent_id}/quality-gate`)).body.reason).toMatch(/need a regression dataset/);
    await api.put('/v1/quality-gate', { tiers: [] });
    expect((await api.post(`/v1/agents/${b.agent_id}/transitions`, { to: 'Approved' })).status).toBe(200);
  });

  it('puts experiments and measured quality in the evidence pack and meets the evaluation control', async () => {
    const ev = await withTenant(tenantId, (db) => collectEvidence(db, tenantId, agentId, '2020-01-01', '2100-01-01'));
    expect(ev.experiments.map((x: any) => x.passed)).toEqual([false, true]);
    expect(ev.experiments[1]).toMatchObject({ dataset: 'vpn-regression', agent_version: 1, pass_rate: 1 });
    const list = await api.get('/v1/datasets');
    expect(list.body.items[0]).toMatchObject({ name: 'vpn-regression', examples: 3 });
    expect(list.body.items[0].last_experiment.passed).toBe(true);
    expect((await api.del(`/v1/datasets/${datasetId}`)).status).toBe(409);
  });
});
