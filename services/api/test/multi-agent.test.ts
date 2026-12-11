import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { makeApp, makeTenant, login, client } from './helpers.js';
import { closePool, withTenant } from '../src/db/pool.js';
import { setTelemetryForTests, type TelemetryStore } from '../src/services/clickhouse.js';
import { computeContractDay } from '../src/domain/ledger/service.js';

let app: FastifyInstance;
let T: Awaited<ReturnType<typeof makeTenant>>;
let api: ReturnType<typeof client>;
let buId: string;
let personId: string;
const INTERNAL = { authorization: 'Bearer test-internal-token-0123456789abcdef0123' };

/** Fake ClickHouse: answers the queries the multi-agent features make. */
const edges: { root: string; parent: string; agent: string; runs: number; cost: number; tokens: number }[] = [];
const fake: TelemetryStore = {
  available: () => true,
  async query<T>(sql: string, p: Record<string, unknown>): Promise<T[]> {
    if (sql.includes('FROM agent_edges_hourly')) {
      if (sql.includes('GROUP BY parent_agent_id, agent_id')) {
        return edges.filter((e) => e.root === p.agent || e.parent === p.agent || e.agent === p.agent)
          .map((e) => ({ parent_agent_id: e.parent, agent_id: e.agent, runs: e.runs, errors: 0, tokens: e.tokens, cost: e.cost, duration_sum: e.runs * 1000, max_depth: 1, last_seen: '2026-12-10 10:00:00' })) as T[];
      }
      if (sql.includes('root_agent_id = {agent:String} AND agent_id != {agent_id:UUID}')) {
        const by = new Map<string, any>();
        for (const e of edges.filter((x) => x.root === p.agent && x.agent !== p.agent_id)) {
          const v = by.get(e.agent) ?? { agent_id: e.agent, cost: 0, tokens: 0, runs: 0 };
          v.cost += e.cost; v.tokens += e.tokens; v.runs += e.runs; by.set(e.agent, v);
        }
        return [...by.values()] as T[];
      }
      if (sql.includes('root_agent_id != {agent:String}')) {
        const own = edges.filter((x) => x.agent === p.agent_id && x.root !== p.agent);
        return [{ cost: own.reduce((s, e) => s + e.cost, 0), tokens: own.reduce((s, e) => s + e.tokens, 0) }] as T[];
      }
    }
    if (sql.includes('FROM agent_hourly') && sql.includes('agent_id = {agent_id:UUID}')) {
      // Each agent's own runs, including work done as a sub-agent.
      const id = p.agent_id;
      const own = id === ids.orch ? 6 : 0;
      const delegated = edges.filter((x) => x.agent === id).reduce((s, e) => s + e.cost, 0);
      return [{ cost: own + delegated, tokens: 1000 }] as T[];
    }
    return [];
  }
};
const ids: Record<string, string> = {};

beforeAll(async () => {
  app = await makeApp();
  T = await makeTenant();
  api = client(app, await login(app, T.slug, T.email));
  buId = (await api.post('/v1/admin/business-units', { key: 'ops', name: 'Operations', cost_centre: 'CC-9' })).body.bu_id;
  personId = (await api.get('/v1/people?q=Admin')).body.items?.[0]?.person_id;
});
afterAll(async () => { await app.close(); await closePool(); });

const profile = () => ({ platform: 'custom', bu_id: buId, owner_id: personId, tech_owner_id: personId, risk_tier: 3, autonomy_level: 2, data_classes: ['internal'],
  models: ['gpt-4.1'], user_population: 'employees', purpose: 'Part of the research assistant multi-agent system' });

describe('multi-agent systems', () => {
  it('links sub-agents to an orchestrator and refuses cycles', async () => {
    const orch = await api.post('/v1/agents', { ...profile(), name: 'Research orchestrator', category: 'MAS', delegation: { max_depth: 2, max_fan_out: 3 } });
    expect(orch.status, JSON.stringify(orch.body)).toBe(201);
    ids.orch = orch.body.agent_id;
    for (const [k, name] of [['search', 'Web researcher'], ['writer', 'Report writer'], ['fact', 'Fact checker']] as const) {
      const r = await api.post('/v1/agents', { ...profile(), name, category: 'TASK', tools: [`${k}.run`] });
      expect(r.status).toBe(201);
      ids[k] = r.body.agent_id;
    }
    const put = await api.put(`/v1/agents/${ids.orch}/members`, { members: [{ agent_id: ids.search, role: 'researcher' }, { agent_id: ids.writer, role: 'writer' }] });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.items.map((m: any) => m.role).sort()).toEqual(['researcher', 'writer']);
    // A member can have members of its own (nested teams) ...
    expect((await api.post(`/v1/agents/${ids.writer}/members`, { agent_id: ids.fact })).status).toBe(201);
    // ... but no link may close a loop.
    const loop = await api.post(`/v1/agents/${ids.fact}/members`, { agent_id: ids.orch });
    expect(loop.status).toBe(409);
    expect(loop.body.detail).toMatch(/cycle/);
    expect((await api.post(`/v1/agents/${ids.orch}/members`, { agent_id: ids.orch })).status).toBe(400);

    const detail = await api.get(`/v1/agents/${ids.orch}`);
    expect(detail.body.members).toHaveLength(2);
    expect(detail.body.delegation_effective).toEqual({ max_depth: 2, max_fan_out: 3, allow_unlisted: false });
    const writer = await api.get(`/v1/agents/${ids.writer}`);
    expect(writer.body.orchestrators.map((o: any) => o.agent_id)).toEqual([ids.orch]);
    expect(writer.body.members.map((m: any) => m.agent_id)).toEqual([ids.fact]);

    const graph = await api.get(`/v1/agents/${ids.orch}/graph`);
    expect(graph.body.edges.filter((e: any) => e.relation === 'delegates_to')).toHaveLength(2);
    const impact = await api.get(`/v1/impact?type=agent&id=${ids.search}`);
    expect(impact.body.items.map((i: any) => i.agent_id)).toContain(ids.orch);

    const list = await api.get(`/v1/agents?filter=${encodeURIComponent('is_orchestrator eq true')}`);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.items.map((a: any) => a.agent_id).sort()).toEqual([ids.orch, ids.writer].sort());
    const members = await api.get('/v1/agents?q=Fact');
    expect(members.body.items[0].member_of).toEqual(['Report writer']);

    // Membership is versioned and audited.
    const versions = await api.get(`/v1/agents/${ids.orch}/versions`);
    expect(versions.body.items[0].change_reason).toMatch(/membership/);
    expect(versions.body.items[0].permissions.members.sort()).toEqual([ids.search, ids.writer].sort());
  });

  it('changes delegation limits and removes members', async () => {
    const p = await api.patch(`/v1/agents/${ids.orch}`, { delegation: { max_depth: 1, max_fan_out: 2, allow_unlisted: true } });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.delegation).toEqual({ max_depth: 1, max_fan_out: 2, allow_unlisted: true });
    expect((await api.patch(`/v1/agents/${ids.orch}`, { delegation: { max_depth: 50 } })).status).toBe(422);
    expect((await api.del(`/v1/agents/${ids.writer}/members/${ids.fact}`)).status).toBe(204);
    expect((await api.get(`/v1/agents/${ids.writer}/members`)).body.members).toEqual([]);
    expect((await api.del(`/v1/agents/${ids.writer}/members/${ids.fact}`)).status).toBe(404);
  });

  it('ships members and delegation limits to the gateway and ingest', async () => {
    const b = (await app.inject({ url: '/internal/bundle', headers: { ...INTERNAL, 'x-tenant-id': T.tenantId } })).json();
    const m = JSON.parse(b.payload);
    const orch = m.agents.find((a: any) => a.agent_id === ids.orch);
    expect(orch.members.sort()).toEqual([ids.search, ids.writer].sort());
    expect(orch.delegation).toEqual({ max_depth: 1, max_fan_out: 2, allow_unlisted: true });
    expect(m.agents.find((a: any) => a.agent_id === ids.search).orchestrators).toEqual([ids.orch]);
    const d = (await app.inject({ url: '/internal/directory', headers: { ...INTERNAL, 'x-tenant-id': T.tenantId } })).json();
    expect(d.agents.find((a: any) => a.agent_id === ids.orch).members.sort()).toEqual([ids.search, ids.writer].sort());
  });

  it('turns the multi-agent intake template into member records and links', async () => {
    const orch = await api.post('/v1/agents', { ...profile(), name: 'Claims triage team', category: 'MAS' });
    expect(orch.status).toBe(201);
    const items = await api.get('/v1/intake/items');
    const item = items.body.items.find((i: any) => i.agent_id === orch.body.agent_id);
    expect(item).toBeTruthy();
    const patch = await api.patch(`/v1/intake/items/${item.item_id}`, { answers: {
      member_agents: [{ name: 'Claims reader', purpose: 'Extracts the facts of a claim from documents', category: 'TASK', role: 'reader', tools: ['ecm.document.read'] },
        { agent_id: ids.search, role: 'researcher' }, 'Report writer'],
      delegation_rules: 'depth 2, fan-out 3', step_budget: 40
    } });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    await withTenant(T.tenantId, (db) => db.query(`UPDATE intake_item SET stage = 'Approval' WHERE item_id = $1`, [item.item_id]));
    const ap = await api.post(`/v1/intake/items/${item.item_id}/approve`, { note: 'Approved by the board' });
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect(ap.body.decision_reason).toMatch(/3 member agents linked \(1 new\)/);
    expect(ap.body.answers.member_agent_ids).toHaveLength(3);
    const team = await api.get(`/v1/agents/${orch.body.agent_id}`);
    expect(team.body.delegation).toEqual({ max_depth: 2, max_fan_out: 3 });
    expect(team.body.policy_keys).toContain('delegation-tracking');
    const byName = Object.fromEntries(team.body.members.map((m: any) => [m.name, m]));
    expect(Object.keys(byName).sort()).toEqual(['Claims reader', 'Report writer', 'Web researcher']);
    expect(byName['Claims reader'].role).toBe('reader');
    expect(byName['Web researcher'].agent_id).toBe(ids.search);
    expect(byName['Report writer'].agent_id).toBe(ids.writer);
    const reader = await api.get(`/v1/agents/${byName['Claims reader'].agent_id}`);
    expect(reader.body.owner_id).toBe(personId);
    expect(reader.body.bu_id).toBe(buId);
    expect(reader.body.policy_keys).toContain('delegation-tracking');
    expect(reader.body.tools).toEqual(['ecm.document.read']);
    expect(['Registered', 'Approved']).toContain(reader.body.lifecycle_state);
    // The reference delegation-tracking policy is provisioned for the template to bind.
    const pol = await api.get('/v1/policies');
    expect(pol.body.items.some((x: any) => x.key === 'delegation-tracking')).toBe(true);
  });

  it('shows declared and observed agent-to-agent calls', async () => {
    setTelemetryForTests(fake);
    edges.push({ root: ids.orch, parent: ids.orch, agent: ids.search, runs: 10, cost: 2.5, tokens: 5000 },
      { root: ids.orch, parent: ids.orch, agent: ids.fact, runs: 2, cost: 0.75, tokens: 900 },
      { root: 'someone-else', parent: 'someone-else', agent: ids.writer, runs: 1, cost: 1, tokens: 300 });
    const g = await api.get(`/v1/agents/${ids.orch}/call-graph?hours=48`);
    expect(g.status, JSON.stringify(g.body)).toBe(200);
    const edge = (to: string) => g.body.edges.find((e: any) => e.from === ids.orch && e.to === to);
    expect(edge(ids.search)).toMatchObject({ declared: true, observed: true, runs: 10, cost: 2.5 });
    expect(edge(ids.writer)).toMatchObject({ declared: true, observed: false, runs: 0 });
    expect(edge(ids.fact)).toMatchObject({ declared: false, observed: true, runs: 2 });
    expect(g.body.totals).toMatchObject({ undeclared_edges: 1, unused_members: 1, delegated_cost: 3.25 });
    expect(g.body.nodes.find((n: any) => n.agent_id === ids.fact).name).toBe('Fact checker');
  });

  it('charges sub-agent work to the orchestrator’s ledger, one line per sub-agent', async () => {
    const day = '2026-12-01';
    const contract = await withTenant(T.tenantId, async (db) => {
      const c = (await db.query(`INSERT INTO intent_contract (tenant_id, agent_id, version, status, outcome_statement, baseline_period, target_value, target_net_value_monthly, target_date,
          currency, cost_components, attribution_method, owner_id, approved_at, created_by)
        VALUES ($1,$2,1,'approved','Answer research questions',daterange('2026-01-01','2026-03-31'),0,1000,'2027-06-30','USD','{model}','direct',$3,'2026-11-01','test') RETURNING *`,
        [T.tenantId, ids.orch, personId])).rows[0];
      await computeContractDay(db, T.tenantId, c, day);
      // Recompute after a change in telemetry: only the changed sub-agent line is reversed and reposted.
      edges[0].cost = 3;
      await computeContractDay(db, T.tenantId, c, day);
      return c;
    });
    const entries = await api.get(`/v1/ledger/entries?agent_id=${ids.orch}&period=2026-12&limit=500`);
    const active = entries.body.items.filter((e: any) => !e.reverses_entry_id && !entries.body.items.some((r: any) => r.reverses_entry_id === e.entry_id));
    const own = active.find((e: any) => !e.sub_agent_id);
    expect(Number(own.amount)).toBe(6);
    expect(active.filter((e: any) => e.sub_agent_id).map((e: any) => [e.sub_agent_name, Number(e.amount)]).sort()).toEqual([['Fact checker', 0.75], ['Web researcher', 3]]);
    expect(entries.body.items.filter((e: any) => e.reverses_entry_id)).toHaveLength(1);
    const v = await api.get(`/v1/agents/${ids.orch}/value?period=2026-12`);
    expect(v.body.cost).toBe(9.75);
    expect(v.body.cost_by_sub_agent.map((s: any) => [s.name, s.cost])).toEqual([['Web researcher', 3], ['Fact checker', 0.75]]);
    // The writer's own contract excludes the work it did for another orchestrator.
    await withTenant(T.tenantId, async (db) => {
      const c = (await db.query(`INSERT INTO intent_contract (tenant_id, agent_id, version, status, outcome_statement, baseline_period, target_value, target_net_value_monthly, target_date,
          currency, cost_components, attribution_method, owner_id, approved_at, created_by)
        VALUES ($1,$2,1,'approved','Write reports',daterange('2026-01-01','2026-03-31'),0,1000,'2027-06-30','USD','{model}','direct',$3,'2026-11-01','test') RETURNING *`,
        [T.tenantId, ids.writer, personId])).rows[0];
      const r = await computeContractDay(db, T.tenantId, c, day);
      expect(r.posted).toBe(0);
    });
    expect(contract.contract_id).toBeTruthy();
  });
});
