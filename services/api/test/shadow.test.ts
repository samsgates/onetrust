import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { makeApp, makeTenant, login, client } from './helpers.js';
import { closePool, withTenant } from '../src/db/pool.js';
import { matchDiscovered } from '../src/domain/discovery/service.js';
import { shadowFinding } from '../src/domain/discovery/shadow/finding.js';
import { scanSettings, scanText, mergeEvidence, scanManifest } from '../src/domain/discovery/shadow/detectors.js';

const KEY = ['sk', 'ant', 'api03', 'Hq4'.repeat(30)].join('-');

let app: FastifyInstance;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let api: ReturnType<typeof client>;
let apiB: ReturnType<typeof client>;
let githubConnector: any;
let awsConnector: any;

const repoFinding = (extra = '') => shadowFinding({
  platform: 'github', id: '901', name: 'acme/claims-copilot', description: 'Claims helper', source: 'code', kind: 'repository', location: 'acme/claims-copilot@main', url: 'https://github.com/acme/claims-copilot',
  evidence: mergeEvidence(
    { signals: scanManifest('requirements.txt', 'langgraph\nanthropic\n'), secrets: [] },
    scanText('agent/run.py', `client = Anthropic(api_key="${KEY}")\nmodel = "claude-sonnet-5-5"\n${extra}`)
  )
})!;
const lambdaFinding = () => shadowFinding({
  platform: 'aws', id: 'arn:aws:lambda:us-east-1:1:function:invoice-reader', name: 'Lambda invoice-reader', source: 'cloud', kind: 'compute', location: 'arn:aws:lambda:us-east-1:1:function:invoice-reader', environment: 'us-east-1',
  evidence: scanSettings('arn:aws:lambda:us-east-1:1:function:invoice-reader', { OPENAI_API_KEY: 'arn:aws:secretsmanager:us-east-1:1:secret:openai', OPENAI_BASE_URL: 'https://api.openai.com/v1' })
})!;

beforeAll(async () => {
  app = await makeApp();
  A = await makeTenant();
  B = await makeTenant();
  api = client(app, await login(app, A.slug, A.email));
  apiB = client(app, await login(app, B.slug, B.email));
  githubConnector = (await api.post('/v1/connectors', { kind: 'github', name: 'GitHub acme', config: { org: 'acme' }, credential_ref: 'env://GITHUB_TOKEN' })).body;
  awsConnector = (await api.post('/v1/connectors', { kind: 'aws_scan', name: 'AWS prod', config: { regions: 'us-east-1' }, credential_ref: 'vault://kv/data/aws#creds' })).body;
});
afterAll(async () => { await app.close(); await closePool(); });

describe('shadow AI discovery', () => {
  it('lists the code and cloud scanners in the connector catalogue', async () => {
    const cat = (await api.get('/v1/connectors/catalogue')).body.items;
    const kinds = new Map(cat.map((c: any) => [c.kind, c]));
    for (const k of ['github', 'gitlab', 'aws_scan', 'azure_scan', 'gcp_scan']) {
      expect(kinds.get(k)).toMatchObject({ maturity: 'preview', functions: ['discover'] });
    }
    expect(githubConnector.connector_id).toBeTruthy();
  });

  it('puts unregistered findings in the review queue instead of registering them, and records exposed keys', async () => {
    const stats = await withTenant(A.tenantId, (db) => matchDiscovered(db, A.tenantId, null, githubConnector, [repoFinding()]));
    expect(stats).toMatchObject({ seen: 1, created: 0, review: 1, shadow: 1, secrets: 1 });
    await withTenant(A.tenantId, (db) => matchDiscovered(db, A.tenantId, null, awsConnector, [lambdaFinding()]));

    const q = (await api.get('/v1/discovery/review?source=shadow')).body.items;
    expect(q.map((m: any) => m.platform).sort()).toEqual(['aws', 'github']);
    const repo = q.find((m: any) => m.platform === 'github');
    expect(repo.payload).toMatchObject({ source: 'code', shadow: { kind: 'repository', url: 'https://github.com/acme/claims-copilot', summary: { is_agent: true, frameworks: ['LangGraph'], secret_count: 1 } } });
    expect(JSON.stringify(q)).not.toContain(KEY.slice(12, 60));
    expect((await api.get('/v1/discovery/review?source=cloud')).body.items).toHaveLength(1);
    expect((await api.get('/v1/discovery/review?source=platform')).body.items).toHaveLength(0);
    // Nothing was registered without a decision.
    expect((await api.get('/v1/agents?q=claims-copilot')).body.items ?? []).toHaveLength(0);

    const secrets = (await api.get('/v1/discovery/shadow/secrets')).body.items;
    expect(secrets).toHaveLength(1);
    expect(secrets[0]).toMatchObject({ provider: 'Anthropic', last4: KEY.slice(-4), platform: 'github', location: 'agent/run.py', line: 1, status: 'open' });
    // The Lambda reads its key from Secrets Manager: a signal, not an exposure.
    expect(secrets.some((s: any) => s.platform === 'aws')).toBe(false);

    const events = await withTenant(A.tenantId, (db) => db.query(`SELECT type, data FROM outbox_event WHERE type LIKE 'discovery.%' ORDER BY created_at`));
    expect(events.rows.map((e) => e.type).sort()).toEqual(['discovery.secret_exposed', 'discovery.shadow_ai_found', 'discovery.shadow_ai_found']);
    expect(JSON.stringify(events.rows)).not.toContain(KEY.slice(12, 60));
  });

  it('does not queue the same finding twice, keeps its evidence current, and does not re-raise a known key', async () => {
    const stats = await withTenant(A.tenantId, (db) => matchDiscovered(db, A.tenantId, null, githubConnector, [repoFinding('fallback = "https://api.mistral.ai/v1"\n')]));
    expect(stats).toMatchObject({ review: 0, secrets: 0 });
    const q = (await api.get('/v1/discovery/review?source=code')).body.items;
    expect(q).toHaveLength(1);
    expect(q[0].payload.shadow.summary.providers).toEqual(['Anthropic', 'Mistral']);
    expect((await api.get('/v1/discovery/shadow/secrets')).body.items).toHaveLength(1);
  });

  it('summarises open findings and keys, and lets a reviewer close a key', async () => {
    const s = (await api.get('/v1/discovery/shadow/summary')).body;
    expect(s).toMatchObject({ open_findings: 2, open_secrets: 1, exposed_keys: 1 });
    expect(s.scanners.map((c: any) => c.kind).sort()).toEqual(['aws_scan', 'github']);
    const id = (await api.get('/v1/discovery/shadow/secrets')).body.items[0].secret_id;
    expect((await api.post(`/v1/discovery/shadow/secrets/${id}`, { status: 'revoked', note: 'Rotated in console' })).body).toMatchObject({ status: 'revoked' });
    expect((await api.get('/v1/discovery/shadow/secrets')).body.items).toHaveLength(0);
    expect((await api.get('/v1/discovery/shadow/secrets?status=all')).body.items[0]).toMatchObject({ status: 'revoked', note: 'Rotated in console' });
    expect((await api.post(`/v1/discovery/shadow/secrets/${id}`, { status: 'deleted' })).status).toBe(422);
  });

  it('registers a finding as a Discovered agent with intake when a reviewer chooses new', async () => {
    const m = (await api.get('/v1/discovery/review?source=code')).body.items[0];
    const out = (await api.post(`/v1/discovery/review/${m.match_id}`, { decision: 'new' })).body;
    expect(out.agent_id).toBeTruthy();
    const agent = (await api.get(`/v1/agents/${out.agent_id}`)).body;
    expect(agent).toMatchObject({ name: 'acme/claims-copilot', lifecycle_state: 'Discovered', category: 'CODE', platform: 'github' });
    expect(agent.models).toContain('claude-sonnet-5-5');
    // Seen again, it is now linked and stays out of the queue.
    const stats = await withTenant(A.tenantId, (db) => matchDiscovered(db, A.tenantId, null, githubConnector, [repoFinding()]));
    expect(stats).toMatchObject({ unchanged: 1, review: 0 });
  });

  it('links a finding straight to the registry when the code carries an agent manifest', async () => {
    const slug = (await api.get(`/v1/agents?q=claims-copilot`)).body.items[0].slug;
    const f = shadowFinding({ platform: 'gitlab', id: '77', name: 'acme/claims-fork', source: 'code', kind: 'repository', location: 'acme/claims-fork@main',
      evidence: { signals: scanManifest('requirements.txt', 'anthropic\n'), secrets: [], explicit_agent_id: slug } })!;
    const stats = await withTenant(A.tenantId, (db) => matchDiscovered(db, A.tenantId, null, githubConnector, [f]));
    expect(stats).toMatchObject({ linked: 1, review: 0 });
  });

  it('keeps findings and keys inside the tenant', async () => {
    expect((await apiB.get('/v1/discovery/review?source=shadow')).body.items).toHaveLength(0);
    expect((await apiB.get('/v1/discovery/shadow/secrets?status=all')).body.items).toHaveLength(0);
  });

  it('can start a run limited to the shadow AI scanners', async () => {
    await api.post('/v1/connectors', { kind: 'jira', name: 'Jira', config: { base_url: 'https://acme.atlassian.net', project_key: 'AI' }, credential_ref: 'env://JIRA' });
    const run = (await api.post('/v1/discovery/runs', { scope: 'shadow' })).body;
    expect(run.connector_ids.sort()).toEqual([githubConnector.connector_id, awsConnector.connector_id].sort());
    const all = (await api.post('/v1/discovery/runs')).body;
    expect(all.connector_ids.length).toBeGreaterThanOrEqual(2);
  });
});
