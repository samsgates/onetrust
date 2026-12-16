import { describe, it, expect, beforeEach } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { ADAPTERS, adapterFor } from '../src/domain/integrations/adapters/catalogue.js';
import { signAwsRequest, snowflakeKeyPairJwt, clearCloudTokenCache, httpsBase } from '../src/domain/integrations/adapters/cloud-auth.js';
import { bedrock } from '../src/domain/integrations/adapters/bedrock.js';
import { vertex } from '../src/domain/integrations/adapters/vertex.js';
import { databricks, isDatabricksAgentEndpoint } from '../src/domain/integrations/adapters/databricks.js';
import { snowflake } from '../src/domain/integrations/adapters/snowflake.js';
import { sap } from '../src/domain/integrations/adapters/sap.js';
import { uipath, isUiPathAgent } from '../src/domain/integrations/adapters/uipath.js';
import { salesforce } from '../src/domain/integrations/adapters/salesforce.js';

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };

/** A fake connector context: routes each request to the first matching handler and records it. */
function fakeCtx(config: Record<string, any>, credential: Record<string, string>, routes: [RegExp, (c: Call) => any][]) {
  const calls: Call[] = [];
  const ctx: any = {
    config, credential: async () => credential, highWaterMark: {}, mappings: {},
    http: {
      json: async (url: string, init: any = {}) => {
        const c: Call = { url, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body };
        calls.push(c);
        const r = routes.find(([re]) => re.test(`${c.method} ${url}`));
        if (!r) throw new Error(`Unexpected request ${c.method} ${url}`);
        return r[1](c);
      },
      text: async () => ''
    }
  };
  return { ctx, calls };
}

beforeEach(() => clearCloudTokenCache());

describe('connector catalogue', () => {
  it('ships runnable connectors for the seven agent platforms', () => {
    for (const kind of ['salesforce', 'bedrock_agentcore', 'vertex_agent_builder', 'databricks', 'snowflake', 'sap_joule', 'uipath']) {
      const a = adapterFor(kind);
      expect(a, kind).toBeDefined();
      expect(a!.maturity, kind).not.toBe('planned');
      expect(typeof a!.discover, kind).toBe('function');
      expect(a!.configFields.some((f) => f.required), kind).toBe(true);
    }
    expect(new Set(ADAPTERS.map((a) => a.kind)).size).toBe(ADAPTERS.length);
  });
});

describe('AWS SigV4', () => {
  it('matches the AWS get-vanilla test vector', () => {
    const h = signAwsRequest({ method: 'GET', url: 'https://example.amazonaws.com/' },
      { access_key_id: 'AKIDEXAMPLE', secret_access_key: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }, 'us-east-1', 'service', new Date('2015-08-30T12:36:00Z'));
    expect(h.authorization).toBe('AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
  });
  it('matches the AWS get-vanilla-query-order-key-case test vector', () => {
    const h = signAwsRequest({ method: 'GET', url: 'https://example.amazonaws.com/?Param2=value2&Param1=value1' },
      { access_key_id: 'AKIDEXAMPLE', secret_access_key: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }, 'us-east-1', 'service', new Date('2015-08-30T12:36:00Z'));
    expect(h.authorization).toMatch(/Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500$/);
  });
});

describe('Amazon Bedrock connector', () => {
  it('lists Bedrock Agents and AgentCore runtimes per region with signed requests', async () => {
    const { ctx, calls } = fakeCtx({ regions: 'us-east-1,eu-west-1', account_id: '123456789012' }, { access_key_id: 'AKID', secret_access_key: 'secret', session_token: 'st' }, [
      [/POST https:\/\/bedrock-agent\.us-east-1\.amazonaws\.com\/agents\//, (c) => JSON.parse(c.body!).nextToken
        ? { agentSummaries: [{ agentId: 'B2', agentName: 'Refunds', agentStatus: 'NOT_PREPARED' }] }
        : { agentSummaries: [{ agentId: 'A1', agentName: 'Claims triage', agentStatus: 'PREPARED', description: 'Triage', guardrailConfiguration: { guardrailIdentifier: 'g1', guardrailVersion: '1' } }], nextToken: 't2' }],
      [/POST https:\/\/bedrock-agent\.eu-west-1/, () => ({ agentSummaries: [] })],
      [/POST https:\/\/bedrock-agentcore-control\.us-east-1\.amazonaws\.com\/runtimes\/\?maxResults=100/, () => ({ agentRuntimes: [{ agentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/rt-1', agentRuntimeId: 'rt-1', agentRuntimeName: 'kyc_agent', status: 'READY' }] })],
      [/POST https:\/\/bedrock-agentcore-control\.eu-west-1/, () => ({ agentRuntimes: [] })]
    ]);
    const out = await bedrock.discover!(ctx);
    expect(out.map((a) => [a.platform_agent_id, a.name, a.status])).toEqual([
      ['us-east-1/A1', 'Claims triage', 'active'], ['us-east-1/B2', 'Refunds', 'not_prepared'],
      ['arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/rt-1', 'kyc_agent', 'active']
    ]);
    expect(out[0]).toMatchObject({ platform: 'bedrock', environment: 'aws:123456789012', raw: { guardrail: { guardrailIdentifier: 'g1' } } });
    expect(calls).toHaveLength(5);
    expect(calls[0].headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/us-east-1\/bedrock\/aws4_request/);
    expect(calls[0].headers['x-amz-security-token']).toBe('st');
    expect(calls.find((c) => c.url.includes('agentcore'))!.headers.authorization).toMatch(/\/bedrock-agentcore\/aws4_request/);
  });
  it('rejects a malformed region', async () => {
    const { ctx } = fakeCtx({ regions: 'us-east-1.evil.com' }, { access_key_id: 'a', secret_access_key: 'b' }, []);
    await expect(bedrock.discover!(ctx)).rejects.toThrow(/Invalid AWS region/);
  });
});

describe('Google Vertex AI connector', () => {
  it('exchanges a service account key and lists Agent Engine and conversational agents', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const { ctx, calls } = fakeCtx({ project_ids: 'acme-ai-prod', locations: 'us-central1' }, { client_email: 'ct@acme-ai-prod.iam.gserviceaccount.com', private_key: pem }, [
      [/POST https:\/\/oauth2\.googleapis\.com\/token/, () => ({ access_token: 'ya29.x', expires_in: 3600 })],
      [/reasoningEngines/, (c) => c.url.includes('pageToken=p2')
        ? { reasoningEngines: [{ name: 'projects/acme-ai-prod/locations/us-central1/reasoningEngines/222', displayName: 'Second' }] }
        : { reasoningEngines: [{ name: 'projects/acme-ai-prod/locations/us-central1/reasoningEngines/111', displayName: 'Travel agent', description: 'Books travel' }], nextPageToken: 'p2' }],
      [/dialogflow\.googleapis\.com\/v3\/projects\/acme-ai-prod\/locations\/us-central1\/agents/, () => ({ agents: [{ name: 'projects/acme-ai-prod/locations/us-central1/agents/abc', displayName: 'HR helpdesk' }] })]
    ]);
    const out = await vertex.discover!(ctx);
    expect(out.map((a) => a.name)).toEqual(['Travel agent', 'Second', 'HR helpdesk']);
    expect(out[2]).toMatchObject({ platform: 'vertex', environment: 'gcp:acme-ai-prod', raw: { kind: 'conversational_agent' } });
    const tokenCall = calls.find((c) => c.url.includes('oauth2'))!;
    const assertion = new URLSearchParams(tokenCall.body).get('assertion')!;
    expect(decodeJwt(assertion)).toMatchObject({ iss: 'ct@acme-ai-prod.iam.gserviceaccount.com', aud: 'https://oauth2.googleapis.com/token', scope: 'https://www.googleapis.com/auth/cloud-platform' });
    expect(calls.filter((c) => c.url.includes('oauth2'))).toHaveLength(1); // token cached across calls
    expect(calls.find((c) => c.url.includes('reasoningEngines'))!.headers.authorization).toBe('Bearer ya29.x');
  });
  it('rejects a project id that could change the request path', async () => {
    const { ctx } = fakeCtx({ project_ids: '../../evil' }, { access_token: 't' }, []);
    await expect(vertex.discover!(ctx)).rejects.toThrow(/Invalid Google Cloud project id/);
  });
});

describe('Databricks connector', () => {
  it('reports agent serving endpoints only, with models and creator', async () => {
    const { ctx, calls } = fakeCtx({ workspace_url: 'https://adb-1.7.azuredatabricks.net/' }, { client_id: 'sp', client_secret: 's' }, [
      [/POST https:\/\/adb-1\.7\.azuredatabricks\.net\/oidc\/v1\/token/, () => ({ access_token: 'dbx', expires_in: 3600 })],
      [/GET .*\/api\/2\.0\/serving-endpoints$/, () => ({ endpoints: [
        { id: 'e1', name: 'agents_main-support-bot', task: 'agent/v1/chat', creator: 'ana@acme.com', state: { ready: 'READY' }, config: { served_entities: [{ entity_name: 'main.support.bot', entity_version: '3' }] }, tags: [{ key: 'control_tower_agent_id', value: 'support-bot' }] },
        { id: 'e2', name: 'llama-70b', task: 'llm/v1/chat', state: { ready: 'READY' } },
        { id: 'e3', name: 'custom-agent', task: 'llm/v1/chat', state: { ready: 'NOT_READY' }, tags: [{ key: 'agent' }] }
      ] })]
    ]);
    const out = await databricks.discover!(ctx);
    expect(out.map((a) => a.name)).toEqual(['agents_main-support-bot']);
    expect(out[0]).toMatchObject({ platform_agent_id: 'e1', creator: 'ana@acme.com', models: ['main.support.bot@3'], status: 'active', explicit_agent_id: 'support-bot', environment: 'adb-1.7.azuredatabricks.net' });
    expect(calls[0].headers.authorization).toBe(`Basic ${Buffer.from('sp:s').toString('base64')}`);
    expect(new URLSearchParams(calls[0].body).get('scope')).toBe('all-apis');
    expect(isDatabricksAgentEndpoint({ task: 'llm/v1/chat', tags: [{ key: 'agent' }] }, 'agent')).toBe(true);
  });
  it('refuses a non-https workspace URL', async () => {
    const { ctx } = fakeCtx({ workspace_url: 'http://adb-1.azuredatabricks.net' }, { token: 't' }, []);
    await expect(databricks.discover!(ctx)).rejects.toThrow(/https/);
  });
});

describe('Snowflake connector', () => {
  it('runs SHOW AGENTS IN ACCOUNT through the SQL API and follows partitions', async () => {
    const { ctx, calls } = fakeCtx({ account_url: 'https://myorg-myacct.snowflakecomputing.com', role: 'CT_READER', warehouse: 'WH' }, { token: 'pat' }, [
      [/POST .*\/api\/v2\/statements$/, () => ({ statementHandle: 'h-1', resultSetMetaData: { rowType: [{ name: 'created_on' }, { name: 'name' }, { name: 'database_name' }, { name: 'schema_name' }, { name: 'owner' }, { name: 'comment' }, { name: 'profile' }], partitionInfo: [{}, {}] },
        data: [['2026-01-01', 'SALES_AGENT', 'AI', 'AGENTS', 'SYSADMIN', 'Answers sales questions', '{"display_name":"Sales assistant"}']] })],
      [/GET .*\/api\/v2\/statements\/h-1\?partition=1/, () => ({ data: [['2026-01-02', 'FIN_AGENT', 'AI', 'AGENTS', 'SYSADMIN', null, null]] })]
    ]);
    const out = await snowflake.discover!(ctx);
    expect(out.map((a) => [a.platform_agent_id, a.name])).toEqual([['AI.AGENTS.SALES_AGENT', 'Sales assistant'], ['AI.AGENTS.FIN_AGENT', 'FIN_AGENT']]);
    expect(out[0]).toMatchObject({ platform: 'snowflake', description: 'Answers sales questions', environment: 'myorg-myacct' });
    expect(JSON.parse(calls[0].body!)).toMatchObject({ statement: 'SHOW AGENTS IN ACCOUNT', role: 'CT_READER', warehouse: 'WH' });
    expect(calls[0].headers['X-Snowflake-Authorization-Token-Type']).toBe('PROGRAMMATIC_ACCESS_TOKEN');
  });
  it('rejects a role name that is not an identifier', async () => {
    const { ctx } = fakeCtx({ account_url: 'https://a.snowflakecomputing.com', role: 'X; DROP' }, { token: 'pat' }, []);
    await expect(snowflake.discover!(ctx)).rejects.toThrow(/Invalid Snowflake role/);
  });
  it('builds a key pair JWT with the public key fingerprint', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwt = await snowflakeKeyPairJwt('myorg-myacct', 'ct_user', privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    expect(decodeProtectedHeader(jwt).alg).toBe('RS256');
    const claims = decodeJwt(jwt);
    expect(claims.sub).toBe('MYORG-MYACCT.CT_USER');
    expect(claims.iss).toMatch(/^MYORG-MYACCT\.CT_USER\.SHA256:[A-Za-z0-9+/]+=*$/);
  });
});

describe('SAP AI Core connector', () => {
  const routes: [RegExp, (c: Call) => any][] = [
    [/POST https:\/\/acme\.authentication\.eu10\.hana\.ondemand\.com\/oauth\/token/, () => ({ access_token: 'sap', expires_in: 3600 })],
    [/GET .*\/v2\/lm\/deployments/, (c) => c.headers['AI-Resource-Group'] === 'default' ? { count: 2, resources: [
      { id: 'd1', configurationName: 'invoice-agent', scenarioId: 'orchestration', status: 'RUNNING', deploymentUrl: 'https://api.ai.example/v2/inference/deployments/d1', details: { resources: { backendDetails: { model: { name: 'gpt-4o', version: 'latest' } } } } },
      { id: 'd2', configurationName: 'old', scenarioId: 'foundation-models', status: 'STOPPED' }
    ] } : { resources: [] }],
    [/PATCH .*\/v2\/lm\/deployments\/d1$/, () => ({ id: 'd1', message: 'Deployment modification scheduled' })]
  ];
  it('lists deployments per resource group using the service key', async () => {
    const { ctx, calls } = fakeCtx({ ai_api_url: 'https://api.ai.prod.eu-central-1.aws.ml.hana.ondemand.com', resource_groups: 'default,team-b', scenarios: 'orchestration' },
      { clientid: 'sb-x', clientsecret: 'y', url: 'https://acme.authentication.eu10.hana.ondemand.com' }, routes);
    const out = await sap.discover!(ctx);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ platform: 'sap', platform_agent_id: 'default/d1', name: 'invoice-agent', models: ['gpt-4o'], status: 'active', environment: 'sap-ai-core:default' });
    expect(calls.filter((c) => c.url.includes('deployments')).map((c) => c.headers['AI-Resource-Group'])).toEqual(['default', 'team-b']);
  });
  it('stops a deployment on pause', async () => {
    const { ctx, calls } = fakeCtx({ ai_api_url: 'https://api.ai.prod.eu-central-1.aws.ml.hana.ondemand.com' }, { clientid: 'sb-x', clientsecret: 'y', url: 'https://acme.authentication.eu10.hana.ondemand.com' }, routes);
    const r = await sap.act!(ctx, { action_type: 'pause', agent: { agent_id: 'a', name: 'n', platform_agent_id: 'default/d1' }, title: 't', description: 'd', params: {} });
    expect(r).toEqual({ external_ref: 'd1', external_status: 'stopping' });
    expect(JSON.parse(calls.at(-1)!.body!)).toEqual({ targetStatus: 'STOPPED' });
    await expect(sap.act!(ctx, { action_type: 'resume', agent: { agent_id: 'a', name: 'n', platform_agent_id: 'default/d1' }, title: 't', description: 'd', params: {} })).rejects.toThrow(/cannot resume/);
  });
});

describe('UiPath connector', () => {
  const routes: [RegExp, (c: Call) => any][] = [
    [/POST https:\/\/cloud\.uipath\.com\/identity_\/connect\/token/, () => ({ access_token: 'ui', expires_in: 3600 })],
    [/GET .*\/odata\/Folders/, () => ({ value: [{ Id: 7, DisplayName: 'Finance', FullyQualifiedName: 'Shared/Finance' }] })],
    [/GET .*\/odata\/Releases\(42\)/, () => ({ Name: "Invoice 'agent'" })],
    [/GET .*\/odata\/Releases/, () => ({ value: [
      { Id: 42, Key: 'k1', Name: "Invoice 'agent'", ProcessKey: 'InvoiceAgent', ProcessType: 'Agent', IsLatestVersion: true },
      { Id: 43, Name: 'Legacy bot', ProcessKey: 'Legacy', ProcessType: 'Process' },
      { Id: 44, Name: 'Gone', ProcessType: 'Agent', IsProcessDeleted: true }
    ] })],
    [/GET .*\/odata\/ProcessSchedules/, () => ({ value: [{ Id: 1 }, { Id: 2 }] })],
    [/POST .*SetEnabled$/, () => ({ value: true })],
    [/GET .*\/odata\/Jobs/, () => ({ value: [{ Id: 900 }] })],
    [/POST .*StopJobs$/, () => ({})]
  ];
  const cfg = { orchestrator_url: 'https://cloud.uipath.com/acme/DefaultTenant/orchestrator_' };
  it('finds agent processes in every folder', async () => {
    const { ctx, calls } = fakeCtx(cfg, { client_id: 'app', client_secret: 's' }, routes);
    const out = await uipath.discover!(ctx);
    expect(out).toEqual([expect.objectContaining({ platform: 'uipath', platform_agent_id: '7/42', name: "Invoice 'agent'", environment: 'Shared/Finance' })]);
    expect(calls.find((c) => c.url.includes('/odata/Releases'))!.headers['X-UIPATH-OrganizationUnitId']).toBe('7');
    expect(isUiPathAgent({ ProcessType: 'Process' }, { include_all_processes: 'true' })).toBe(true);
    expect(isUiPathAgent({ ProcessType: 'Process', Tags: [{ Name: 'Agent' }] }, {})).toBe(true);
  });
  it('kill disables triggers and stops running jobs', async () => {
    const { ctx, calls } = fakeCtx(cfg, { token: 'ui' }, routes);
    const r = await uipath.act!(ctx, { action_type: 'kill', agent: { agent_id: 'a', name: 'n', platform_agent_id: '7/42' }, title: 't', description: 'd', params: {} });
    expect(r.external_status).toBe('2 trigger(s) disabled, 1 job(s) stopped');
    expect(JSON.parse(calls.find((c) => c.url.endsWith('SetEnabled'))!.body!)).toEqual({ enabled: false, scheduleIds: [1, 2] });
    expect(JSON.parse(calls.find((c) => c.url.endsWith('StopJobs'))!.body!)).toEqual({ strategy: 'Kill', jobIds: [900] });
    expect(decodeURIComponent(calls.find((c) => c.url.includes('/odata/Jobs?'))!.url)).toContain("ReleaseName eq 'Invoice ''agent'''");
  });
});

describe('Salesforce Agentforce connector', () => {
  const routes: [RegExp, (c: Call) => any][] = [
    [/query\?q=SELECT%20Id%2C%20DeveloperName/, () => ({ records: [{ Id: '0Xx000000000001AAA', MasterLabel: 'Service agent', DeveloperName: 'Service_Agent', Type: 'ExternalCopilot', CreatedBy: { Email: 'ana@acme.com' } },
      { Id: '0Xx000000000002AAA', MasterLabel: 'Old bot', DeveloperName: 'Old_Bot', Type: 'Bot' }] })],
    [/query\?q=SELECT%20BotDefinitionId/, () => ({ records: [{ BotDefinitionId: '0Xx000000000001AAA' }] })],
    [/query\?q=SELECT%20Id%2C%20Status/, () => ({ records: [{ Id: '0X9000000000003AAA', Status: 'Active', VersionNumber: 3 }, { Id: '0X9000000000002AAA', Status: 'Inactive', VersionNumber: 2 }] })],
    [/POST .*\/connect\/bot-versions\/0X9000000000003AAA\/activation/, () => ({ success: true })]
  ];
  it('reports agents with their activation status', async () => {
    const { ctx } = fakeCtx({ my_domain_url: 'https://acme.my.salesforce.com' }, { access_token: 'sf' }, routes);
    const out = await salesforce.discover!(ctx);
    expect(out.map((a) => [a.name, a.status, a.creator])).toEqual([['Service agent', 'active', 'ana@acme.com'], ['Old bot', 'inactive', undefined]]);
  });
  it('deactivates the active version on pause', async () => {
    const { ctx, calls } = fakeCtx({ my_domain_url: 'https://acme.my.salesforce.com' }, { access_token: 'sf' }, routes);
    const r = await salesforce.act!(ctx, { action_type: 'pause', agent: { agent_id: 'a', name: 'n', platform_agent_id: '0Xx000000000001AAA' }, title: 't', description: 'd', params: {} });
    expect(r.external_status).toBe('1 version(s) deactivated');
    expect(JSON.parse(calls.at(-1)!.body!)).toEqual({ status: 'Inactive' });
    await expect(salesforce.act!(ctx, { action_type: 'pause', agent: { agent_id: 'a', name: 'n', platform_agent_id: "x' OR Id != '" }, title: 't', description: 'd', params: {} })).rejects.toThrow(/BotDefinition id/);
  });
});

describe('httpsBase', () => {
  it('accepts https and strips trailing slashes, rejects others', () => {
    expect(httpsBase('https://a.example.com//', 'u')).toBe('https://a.example.com');
    expect(() => httpsBase('https://user:pw@a.example.com', 'u')).toThrow();
    expect(() => httpsBase('ftp://a.example.com', 'u')).toThrow();
  });
});
