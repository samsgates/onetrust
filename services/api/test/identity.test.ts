import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { makeApp, makeTenant, login, client } from './helpers.js';
import { closePool, withTenant } from '../src/db/pool.js';
import { buildBundle } from '../src/domain/governance/bundles.js';
import { appliesTo, describeConditions, normalizeCidr, ruleInput } from '../src/domain/identity/rules.js';

let app: FastifyInstance;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let api: ReturnType<typeof client>;
let apiB: ReturnType<typeof client>;
let agentId: string;
let otherId: string;

const manifest = async () => withTenant(A.tenantId, async (db) => {
  await buildBundle(db, A.tenantId);
  return (await db.query(`SELECT manifest FROM policy_bundle ORDER BY revision DESC LIMIT 1`)).rows[0].manifest;
});

beforeAll(async () => {
  app = await makeApp();
  A = await makeTenant();
  B = await makeTenant();
  api = client(app, await login(app, A.slug, A.email));
  apiB = client(app, await login(app, B.slug, B.email));
  const personId = (await api.get('/v1/people?q=Admin')).body.items?.[0]?.person_id;
  agentId = (await api.post('/v1/agents', { name: 'Payroll helper', purpose: 'Answers payroll questions', category: 'TASK', platform: 'custom', owner_id: personId, risk_tier: 2 })).body.agent_id;
  otherId = (await api.post('/v1/agents', { name: 'Ticket triage', purpose: 'Sorts tickets', category: 'TASK', platform: 'servicenow', risk_tier: 3 })).body.agent_id;
});
afterAll(async () => { await app.close(); await closePool(); });

describe('rule validation (unit)', () => {
  it('normalizes addresses to CIDR blocks and rejects junk', () => {
    expect(normalizeCidr('10.0.0.0/8')).toBe('10.0.0.0/8');
    expect(normalizeCidr('203.0.113.7')).toBe('203.0.113.7/32');
    expect(normalizeCidr('2001:db8::/32')).toBe('2001:db8::/32');
    expect(normalizeCidr('10.0.0.0/33')).toBeNull();
    expect(normalizeCidr('intranet')).toBeNull();
  });
  it('needs an assignment and valid conditions', () => {
    expect(ruleInput.safeParse({ name: 'x', grant_control: 'block', assignments: { include: {} } }).success).toBe(false);
    expect(ruleInput.safeParse({ name: 'x', grant_control: 'block', assignments: { include: { all: true } }, conditions: { schedule: { mode: 'in', start: '25:00', end: '06:00' } } }).success).toBe(false);
    expect(ruleInput.safeParse({ name: 'x', grant_control: 'block', assignments: { include: { all: true } }, conditions: { schedule: { mode: 'in', start: '08:00', end: '18:00', timezone: 'Mars/Olympus' } } }).success).toBe(false);
    const ok = ruleInput.parse({ name: 'x', grant_control: 'block', assignments: { include: { all: true } }, conditions: { environments: { mode: 'not_in', values: ['PROD'] } } });
    expect(ok.state).toBe('report_only');
    expect(ok.conditions.environments!.values).toEqual(['prod']);
  });
  it('matches assignments with exclusions winning', () => {
    const a = { agent_id: 'a1', risk_tier: 1, platform: 'ServiceNow', bu_id: null, category: 'TASK' };
    expect(appliesTo({ include: { all: true } }, a)).toBe(true);
    expect(appliesTo({ include: { platforms: ['servicenow'] } }, a)).toBe(true);
    expect(appliesTo({ include: { all: true }, exclude: { risk_tiers: [1] } }, a)).toBe(false);
    expect(appliesTo({ include: { risk_tiers: [2] } }, a)).toBe(false);
    expect(describeConditions({ networks: { mode: 'not_in', cidrs: ['10.0.0.0/8'] }, credential_age_days: { over: 60 } }))
      .toEqual(['network outside 10.0.0.0/8', 'key older than 60 days']);
  });
});

describe('agent identity', () => {
  it('issues one identity per agent at registration', async () => {
    const r = await api.get(`/v1/agents/${agentId}/identity`);
    expect(r.status).toBe(200);
    expect(r.body.subject).toBe(`spiffe://${A.slug}/agent/${agentId}`);
    expect(r.body.status).toBe('active');
    expect(r.body.sponsor?.display_name).toBe('Admin');
    expect(r.body.sponsor_is_owner).toBe(true);
    const list = await api.get('/v1/agent-identities');
    expect(list.body.items.map((x: any) => x.agent_id)).toEqual(expect.arrayContaining([agentId, otherId]));
    // Other tenants cannot see it.
    expect((await apiB.get(`/v1/agents/${agentId}/identity`)).status).toBe(404);
  });

  it('carries the identity and key creation time in the gateway bundle', async () => {
    expect((await api.post(`/v1/agents/${agentId}/keys`, {})).status).toBe(201);
    const m = await manifest();
    const ag = m.agents.find((x: any) => x.agent_id === agentId);
    expect(ag.identity).toMatchObject({ subject: `spiffe://${A.slug}/agent/${agentId}`, status: 'active' });
    expect(ag.keys[0].created_at).toBeTruthy();
  });

  it('disables and re-enables, refusing new keys while disabled', async () => {
    expect((await api.post(`/v1/agents/${agentId}/identity/disable`, {})).status).toBe(400);
    const d = await api.post(`/v1/agents/${agentId}/identity/disable`, { reason: 'investigating unusual calls' });
    expect(d.status).toBe(200);
    expect(d.body.status).toBe('disabled');
    expect((await manifest()).agents.find((x: any) => x.agent_id === agentId).identity.status).toBe('disabled');
    expect((await api.post(`/v1/agents/${agentId}/keys`, {})).status).toBe(409);
    const e = await api.post(`/v1/agents/${agentId}/identity/enable`, {});
    expect(e.body.status).toBe('active');
    expect(e.body.credentials.active_keys).toBe(1);
    const audit = await withTenant(A.tenantId, (db) => db.query(`SELECT action FROM audit_event WHERE subject_id = $1 AND action LIKE 'agent.identity_%' ORDER BY seq`, [agentId]));
    expect(audit.rows.map((r) => r.action)).toEqual(['agent.identity_disabled', 'agent.identity_enabled']);
  });

  it('revokes for good, with every key', async () => {
    const r = await api.post(`/v1/agents/${otherId}/keys`, {});
    expect(r.status).toBe(201);
    const v = await api.post(`/v1/agents/${otherId}/identity/revoke`, { reason: 'compromised' });
    expect(v.body.status).toBe('revoked');
    expect(v.body.credentials.active_keys).toBe(0);
    expect((await api.post(`/v1/agents/${otherId}/identity/enable`, {})).status).toBe(409);
    const ag = (await manifest()).agents.find((x: any) => x.agent_id === otherId);
    expect(ag.identity.status).toBe('revoked');
    expect(ag.keys).toEqual([]);
  });

  it('changes the sponsor', async () => {
    const personId = (await api.get('/v1/people?q=Admin')).body.items[0].person_id;
    const r = await api.patch(`/v1/agents/${otherId}/identity`, { sponsor_id: personId });
    expect(r.status).toBe(200);
    expect(r.body.sponsor_is_owner).toBe(false);
    expect(r.body.sponsor.person_id).toBe(personId);
  });
});

describe('access rules', () => {
  let ruleId: string;
  it('validates input', async () => {
    const bad = await api.post('/v1/access-rules', { name: 'Bad', grant_control: 'block', assignments: { include: { all: true } }, conditions: { networks: { mode: 'in', cidrs: ['corp-lan'] } } });
    expect(bad.status).toBe(422);
  });

  it('creates a rule that reaches the bundle and the agent identity', async () => {
    const r = await api.post('/v1/access-rules', {
      name: 'Tier 2 from the corporate network', state: 'on', priority: 10, grant_control: 'block',
      assignments: { include: { risk_tiers: [2] }, exclude: { platforms: ['servicenow'] } },
      conditions: { networks: { mode: 'not_in', cidrs: ['10.0.0.0/8', '203.0.113.7'] } }
    });
    expect(r.status).toBe(201);
    ruleId = r.body.rule_id;
    expect(r.body.summary).toEqual(['network outside 10.0.0.0/8, 203.0.113.7/32']);
    expect((await api.post('/v1/access-rules', { name: 'Tier 2 from the corporate network', grant_control: 'block', assignments: { include: { all: true } } })).status).toBe(409);
    const list = await api.get('/v1/access-rules');
    expect(list.body.items.find((x: any) => x.rule_id === ruleId).agents_in_scope).toBe(1);
    const id = await api.get(`/v1/agents/${agentId}/identity`);
    expect(id.body.access_rules.map((x: any) => x.name)).toEqual(['Tier 2 from the corporate network']);
    expect((await api.get(`/v1/agents/${otherId}/identity`)).body.access_rules).toEqual([]);
    const m = await manifest();
    expect(m.access_rules).toHaveLength(1);
    expect(m.access_rules[0]).toMatchObject({ rule_id: ruleId, state: 'on', grant_control: 'block', conditions: { networks: { cidrs: ['10.0.0.0/8', '203.0.113.7/32'] } } });
    expect((await apiB.get(`/v1/access-rules/${ruleId}`)).status).toBe(404);
  });

  it('turns off, updates and deletes', async () => {
    const p = await api.patch(`/v1/access-rules/${ruleId}`, { state: 'off' });
    expect(p.status).toBe(200);
    expect((await manifest()).access_rules).toEqual([]);
    const p2 = await api.patch(`/v1/access-rules/${ruleId}`, { state: 'report_only', grant_control: 'require_approval', conditions: { environments: { mode: 'not_in', values: ['prod'] } } });
    expect(p2.body).toMatchObject({ state: 'report_only', grant_control: 'require_approval' });
    expect((await manifest()).access_rules[0].conditions).toEqual({ environments: { mode: 'not_in', values: ['prod'] } });
    expect((await api.del(`/v1/access-rules/${ruleId}`)).status).toBeLessThan(300);
    expect((await api.get(`/v1/access-rules/${ruleId}`)).status).toBe(404);
  });
});
