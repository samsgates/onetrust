import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { makeApp, makeTenant, login, client } from './helpers.js';
import { closePool, withTenant } from '../src/db/pool.js';
import { buildBundle } from '../src/domain/governance/bundles.js';
import { computeCoverage, coverageSettings } from '../src/domain/coverage/service.js';
import { alertEvents, purviewGuardrails } from '../src/domain/integrations/adapters/microsoft.js';
import { guardianEvents, guardianGuardrails } from '../src/domain/integrations/adapters/servicenow.js';

const APP = '83ef208a-0396-4893-9d4f-d36efbffc8bd';

describe('vendor coverage (unit)', () => {
  const settings = coverageSettings({});
  const g = (over: any = {}) => ({ provider: 'microsoft_purview', name: 'DLP', controls: ['pii', 'secrets'], enforcement: 'block', applies_to: { platform_agent_ids: [APP] }, ...over });
  const agent = (over: any = {}) => ({ agent_id: 'a1', slug: 'a1', platform: 'copilot_studio', risk_tier: 3, governed_by: ['microsoft_purview'], ...over });
  const links = [{ agent_id: 'a1', platform: 'entra', platform_agent_id: APP }];
  const ctl = (r: ReturnType<typeof computeCoverage>, c: string) => r.controls.find((x) => x.control === c)!;

  it('skips a detector only when the coverage is verified, blocking and the agent is not tier 1', () => {
    const r = computeCoverage(agent(), links, [g()], settings);
    expect(ctl(r, 'pii')).toMatchObject({ status: 'verified', enforcement: 'block', skipped: true });
    expect(r.skip).toEqual({ pii: 'microsoft_purview', secrets: 'microsoft_purview' });
    expect(ctl(r, 'prompt_injection')).toMatchObject({ status: 'not_covered', skipped: false });

    // Not declared by the owner: shown as detected, never trusted.
    const undeclared = computeCoverage(agent({ governed_by: [] }), links, [g()], settings);
    expect(ctl(undeclared, 'pii')).toMatchObject({ status: 'detected', skipped: false });
    expect(undeclared.skip).toEqual({});
    // Detect-only vendors report but do not replace a blocking check.
    expect(computeCoverage(agent(), links, [g({ enforcement: 'detect' })], settings).skip).toEqual({});
    // Tier 1 keeps defence in depth; "show" mode never skips.
    expect(computeCoverage(agent({ risk_tier: 1 }), links, [g()], settings).skip).toEqual({});
    expect(computeCoverage(agent(), links, [g()], coverageSettings({ vendor_coverage: { mode: 'show' } })).skip).toEqual({});
    // Guardrails for other apps do not apply.
    expect(computeCoverage(agent(), [], [g()], settings).skip).toEqual({});
    // Platform-wide and all-agent scopes apply.
    expect(computeCoverage(agent({ platform: 'servicenow', governed_by: ['servicenow_guardian'] }), [],
      [g({ provider: 'servicenow_guardian', controls: ['prompt_injection'], applies_to: { platforms: ['servicenow'] } })], settings).skip).toEqual({ injection: 'servicenow_guardian' });
    // Controls with no gateway detector are shown but never skipped.
    const cs = computeCoverage(agent(), links, [g({ controls: ['content_safety'] })], settings);
    expect(ctl(cs, 'content_safety')).toMatchObject({ status: 'verified', skipped: false });
  });

  it('maps Purview protection scopes to inline or audit-only DLP', () => {
    const scopes = [
      { activities: 'uploadText', executionMode: 'evaluateInline', locations: [{ value: APP }], policyActions: [] },
      { activities: 'downloadText', executionMode: 'evaluateOffline', locations: [{ value: 'other-app' }], policyActions: [] },
      { activities: 'uploadText', executionMode: 'evaluateOffline', locations: [{ value: 'b2c4e6f8-0000-4000-8000-000000000001' }], policyActions: [] }
    ];
    const out = purviewGuardrails(scopes, new Set([APP, 'b2c4e6f8-0000-4000-8000-000000000001']));
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ provider: 'microsoft_purview', enforcement: 'block', applies_to: { platform_agent_ids: [APP] } });
    expect(out[1]).toMatchObject({ enforcement: 'audit' });
  });

  it('keeps only alerts that name a known agent, and only AI alerts from Defender', () => {
    const known = new Set([APP]);
    const ev = alertEvents([
      { id: '1', serviceSource: 'microsoftDataLossPrevention', title: 'DLP policy match', createdDateTime: '2026-12-15T10:00:00Z', evidence: [{ appId: APP }] },
      { id: '2', serviceSource: 'microsoftDefenderForCloud', title: 'A Jailbreak attempt on your Azure AI model deployment was detected', createdDateTime: '2026-12-15T11:00:00Z', evidence: [{ resourceId: `/subscriptions/x/deployments/${APP}` }] },
      { id: '3', serviceSource: 'microsoftDefenderForCloud', title: 'Suspicious login to VM', createdDateTime: '2026-12-15T11:00:00Z', evidence: [{ appId: APP }] },
      { id: '4', serviceSource: 'microsoftDataLossPrevention', title: 'DLP policy match', createdDateTime: '2026-12-15T10:00:00Z', evidence: [{ appId: 'unknown' }] }
    ], known);
    expect(ev.map((e) => [e.external_id, e.provider, e.control])).toEqual([['1', 'microsoft_purview', 'pii'], ['2', 'microsoft_defender', 'prompt_injection']]);
  });

  it('reads Now Assist Guardian settings and logs through field mappings', () => {
    const map = { id: 'sys_id', name: 'name', guardrail: 'u_type', mode: 'u_mode', active: 'active', agent: 'agent' };
    const gs = guardianGuardrails([
      { sys_id: 's1', name: 'Prompt injection', u_type: 'prompt_injection', u_mode: 'block', active: 'true' },
      { sys_id: 's2', name: 'Offensiveness', u_type: 'offensiveness', u_mode: 'log', active: 'false' },
      { sys_id: 's3', name: 'Other', u_type: 'unknown', u_mode: 'log', active: 'true' }
    ], map);
    expect(gs.map((x) => [x.external_id, x.controls[0], x.enforcement, x.enabled])).toEqual([['s1', 'prompt_injection', 'block', true], ['s2', 'content_safety', 'detect', false]]);
    const ev = guardianEvents([{ sys_id: 'l1', guardrail: 'Prompt injection', action: 'Blocked', agent: 'sn-agent-1', sys_created_on: '2026-12-15 09:00:00' }],
      { id: 'sys_id', guardrail: 'guardrail', action: 'action', agent: 'agent', ts: 'sys_created_on', title: 'short_description', severity: 'severity' });
    expect(ev[0]).toMatchObject({ action: 'blocked', control: 'prompt_injection', agent_hint: 'sn-agent-1', ts: '2026-12-15T09:00:00.000Z' });
  });
});

describe('vendor coverage (API)', () => {
  let app: FastifyInstance;
  let T: Awaited<ReturnType<typeof makeTenant>>;
  let api: ReturnType<typeof client>;
  let agentId: string;
  let tier1Id: string;

  beforeAll(async () => {
    app = await makeApp();
    T = await makeTenant();
    api = client(app, await login(app, T.slug, T.email));
    const a = await api.post('/v1/agents', { name: 'HR helper', category: 'CONV', platform: 'copilot_studio', risk_tier: 3,
      platform_links: [{ platform: 'entra', platform_agent_id: APP }] });
    expect(a.status).toBe(201);
    agentId = a.body.agent_id;
    const b = await api.post('/v1/agents', { name: 'Payments bot', category: 'TASK', platform: 'copilot_studio', risk_tier: 1, governed_by: ['microsoft_purview'],
      platform_links: [{ platform: 'entra', platform_agent_id: 'f0000000-0000-4000-8000-000000000001' }] });
    expect(b.status).toBe(201);
    tier1Id = b.body.agent_id;
  });
  afterAll(async () => { await app.close(); await closePool(); });

  const manifestAgent = async (id: string) => withTenant(T.tenantId, async (db) => {
    await buildBundle(db, T.tenantId);
    const r = await db.query(`SELECT manifest FROM policy_bundle WHERE tenant_id = $1 ORDER BY revision DESC LIMIT 1`, [T.tenantId]);
    return r.rows[0].manifest.agents.find((x: any) => x.agent_id === id);
  });

  it('imports vendor guardrails and results, and shows coverage before and after the owner confirms it', async () => {
    const imp = await api.post('/v1/vendor-guardrails/import', {
      guardrails: [
        { provider: 'microsoft_purview', external_id: `protection-scope:${APP}`, name: 'Purview DLP, inline', controls: ['pii', 'secrets'], enforcement: 'block', applies_to: { platform_agent_ids: [APP] } },
        { provider: 'microsoft_purview', external_id: 'scope:tier1', name: 'Purview DLP, inline', controls: ['pii'], enforcement: 'block', applies_to: { platform_agent_ids: ['f0000000-0000-4000-8000-000000000001'] } },
        { provider: 'microsoft_defender', external_id: 'ai-threat-protection:sub', name: 'Defender AI', controls: ['prompt_injection'], enforcement: 'detect', applies_to: { platforms: ['copilot_studio'] } }
      ],
      events: [
        { provider: 'microsoft_purview', external_id: 'alert-1', agent_hint: APP, control: 'pii', action: 'blocked', title: 'DLP match', ts: new Date().toISOString() },
        { provider: 'microsoft_purview', external_id: 'alert-1', agent_hint: APP, control: 'pii', action: 'blocked', title: 'duplicate', ts: new Date().toISOString() }
      ]
    });
    expect(imp.status).toBe(200);
    expect(imp.body).toMatchObject({ guardrails_upserted: 3, events_written: 1, events_linked: 1 });

    let cov = await api.get(`/v1/agents/${agentId}/vendor-coverage`);
    expect(cov.status).toBe(200);
    expect(cov.body.providers.map((p: any) => [p.provider, p.state])).toEqual([['microsoft_defender', 'detected'], ['microsoft_purview', 'detected']]);
    expect(cov.body.skipped_checks).toEqual([]);
    expect((await manifestAgent(agentId)).skip_detectors).toEqual({});

    // The owner confirms Purview governs the agent: PII and secrets checks are skipped at the gateway.
    const p = await api.patch(`/v1/agents/${agentId}`, { governed_by: ['microsoft_purview', 'microsoft_purview'] });
    expect(p.status).toBe(200);
    expect(p.body.governed_by).toEqual(['microsoft_purview']);
    cov = await api.get(`/v1/agents/${agentId}/vendor-coverage`);
    const purview = cov.body.providers.find((x: any) => x.provider === 'microsoft_purview');
    expect(purview).toMatchObject({ state: 'verified', events_30d: { blocked: 1, flagged: 0 } });
    expect(cov.body.skipped_checks).toEqual(['pii', 'secrets']);
    expect(cov.body.controls.find((c: any) => c.control === 'prompt_injection')).toMatchObject({ status: 'detected', skipped: false });
    expect(cov.body.recent_events[0]).toMatchObject({ title: 'DLP match', action: 'blocked' });
    const m = await manifestAgent(agentId);
    expect(m.governed_by).toEqual(['microsoft_purview']);
    expect(m.skip_detectors).toEqual({ pii: 'microsoft_purview', secrets: 'microsoft_purview' });

    // Tier 1 agents keep every check even when verified.
    expect((await manifestAgent(tier1Id)).skip_detectors).toEqual({});
    const t1 = await api.get(`/v1/agents/${tier1Id}/vendor-coverage`);
    expect(t1.body.controls.find((c: any) => c.control === 'pii').reason).toMatch(/tier 1/);

    // Filter the registry by governed_by.
    const list = await api.get(`/v1/agents?filter=${encodeURIComponent("governed_by eq 'microsoft_purview'")}`);
    expect(list.status).toBe(200);
    expect(list.body.items.map((x: any) => x.agent_id).sort()).toEqual([agentId, tier1Id].sort());
  });

  it('stops trusting coverage that the vendor removed or that went stale', async () => {
    // Pushed again in full without the tier 1 scope: that guardrail is disabled.
    const imp = await api.post('/v1/vendor-guardrails/import', {
      guardrails: [{ provider: 'microsoft_purview', external_id: `protection-scope:${APP}`, name: 'Purview DLP, inline', controls: ['pii'], enforcement: 'block', applies_to: { platform_agent_ids: [APP] } }],
      replace_providers: ['microsoft_purview']
    });
    expect(imp.body).toMatchObject({ guardrails_upserted: 1, guardrails_disabled: 1 });
    expect((await manifestAgent(agentId)).skip_detectors).toEqual({ pii: 'microsoft_purview' });
    const list = await api.get('/v1/vendor-guardrails');
    expect(list.body.items.find((g: any) => g.external_id === 'scope:tier1').enabled).toBe(false);

    await withTenant(T.tenantId, (db) => db.query(`UPDATE vendor_guardrail SET observed_at = now() - interval '3 days'`));
    expect((await manifestAgent(agentId)).skip_detectors).toEqual({});
    const cov = await api.get(`/v1/agents/${agentId}/vendor-coverage`);
    expect(cov.body.providers.find((x: any) => x.provider === 'microsoft_purview')).toMatchObject({ state: 'declared_only', stale: true });
  });

  it('rejects bad input', async () => {
    expect((await api.post('/v1/vendor-guardrails/import', { guardrails: [{ provider: 'Bad Provider', external_id: 'x', name: 'x', controls: [], enforcement: 'block', applies_to: {} }] })).status).toBe(422);
    expect((await api.patch(`/v1/agents/${agentId}`, { governed_by: ['Not A Slug'] })).status).toBe(422);
  });
});
