import { describe, expect, it } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import { SignatureV4 } from '@smithy/signature-v4';
import { entropy, scanAgentManifest, scanManifest, scanSettings, scanText, summarize, aiKeyProvider } from '../src/domain/discovery/shadow/detectors.js';
import { pickFiles, scanRepoFiles } from '../src/domain/discovery/shadow/repo-scan.js';
import { shadowFinding } from '../src/domain/discovery/shadow/finding.js';
import { signAws } from '../src/domain/integrations/aws-sigv4.js';
import { github } from '../src/domain/integrations/adapters/code-scan.js';
import { awsScan, azureScan } from '../src/domain/integrations/adapters/cloud-scan.js';
import type { AdapterContext, HttpClient } from '../src/domain/integrations/types.js';

// Key-shaped test strings are assembled at run time so the repository never holds one verbatim.
const ANTHROPIC_KEY = ['sk', 'ant', 'api03', 'Zx9'.repeat(30)].join('-');
const OPENAI_KEY = ['sk', 'proj', 'Qm7aR2'.repeat(9)].join('-');
const AZURE_KEY = '9f2c' + 'a81b7e3d4c6f5a0b9e8d7c6b5a4f3e2d'.slice(4);

describe('shadow AI detectors', () => {
  it('finds SDKs and agent frameworks in each ecosystem\'s manifest', () => {
    const npm = scanManifest('svc/package.json', JSON.stringify({ dependencies: { '@anthropic-ai/sdk': '^1', '@langchain/langgraph': '1', express: '5' } }));
    expect(npm.map((s) => [s.kind, s.provider])).toEqual([['model_sdk', 'Anthropic'], ['agent_framework', 'LangGraph']]);
    const py = scanManifest('requirements.txt', 'crewai==0.80\nopenai>=1.40\nrequests\nlangchain_openai\n');
    expect(py.map((s) => s.provider).sort()).toEqual(['CrewAI', 'LangChain', 'OpenAI']);
    const pyproject = scanManifest('pyproject.toml', '[project]\ndependencies = ["anthropic>=0.40", "fastapi", "mcp[cli]"]\n');
    expect(pyproject.map((s) => s.provider).sort()).toEqual(['Anthropic', 'MCP']);
    const gomod = scanManifest('go.mod', 'module x\nrequire (\n  github.com/openai/openai-go v1.2.0\n  github.com/gin-gonic/gin v1.10.0\n)\n');
    expect(gomod).toEqual([{ kind: 'model_sdk', value: 'github.com/openai/openai-go', provider: 'OpenAI', location: 'go.mod' }]);
    const csproj = scanManifest('Bot.csproj', '<PackageReference Include="Microsoft.SemanticKernel" Version="1.30.0" />');
    expect(csproj[0].provider).toBe('Semantic Kernel');
  });

  it('finds keys by format, keeps only a fingerprint and the last four characters', () => {
    const text = `import os\nclient = Anthropic(api_key="${ANTHROPIC_KEY}")\nOPENAI_API_KEY = "${OPENAI_KEY}"\nAZURE_OPENAI_API_KEY="${AZURE_KEY}"\n`;
    const r = scanText('bot/app.py', text);
    expect(r.secrets.map((s) => s.provider).sort()).toEqual(['Anthropic', 'Azure OpenAI', 'OpenAI']);
    const a = r.secrets.find((s) => s.provider === 'Anthropic')!;
    expect(a).toMatchObject({ last4: ANTHROPIC_KEY.slice(-4), line: 2, location: 'bot/app.py' });
    expect(a.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(r)).not.toContain(ANTHROPIC_KEY.slice(10, 40));
    expect(JSON.stringify(r)).not.toContain(AZURE_KEY.slice(0, 20));
  });

  it('ignores placeholders and low-entropy values', () => {
    const r = scanText('.env.example', 'OPENAI_API_KEY=your-openai-key-goes-here-please\nANTHROPIC_API_KEY=${ANTHROPIC_API_KEY}\nMISTRAL_API_KEY=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n');
    expect(r.secrets).toEqual([]);
    expect(r.signals.filter((s) => s.kind === 'key_reference').map((s) => s.provider).sort()).toEqual(['Anthropic', 'Mistral', 'OpenAI']);
    expect(entropy('aaaaaaaa')).toBe(0);
  });

  it('finds endpoints and model names, and needs a strong signal before calling it AI use', () => {
    const r = scanText('src/llm.ts', 'fetch("https://api.anthropic.com/v1/messages", { body: JSON.stringify({ model: "claude-sonnet-5-5" }) })');
    expect(r.signals.map((s) => s.kind).sort()).toEqual(['model_endpoint', 'model_name']);
    expect(summarize(r)).toMatchObject({ is_ai: true, is_agent: false, providers: ['Anthropic'], models: ['claude-sonnet-5-5'] });
    // A model name in a README alone is not AI use.
    expect(summarize(scanText('README.md', 'We compared gpt-4o and gemini-2.5-pro.')).is_ai).toBe(false);
  });

  it('reads cloud settings: key literals are exposures, secret store references are not', () => {
    const r = scanSettings('arn:aws:lambda:us-east-1:1:function:triage', {
      OPENAI_API_KEY: OPENAI_KEY,
      ANTHROPIC_API_KEY: 'arn:aws:secretsmanager:us-east-1:1:secret:anthropic',
      AZURE_OPENAI_KEY: '@Microsoft.KeyVault(SecretUri=https://kv.vault.azure.net/secrets/aoai)',
      AZURE_OPENAI_ENDPOINT: 'https://acme.openai.azure.com/',
      LOG_LEVEL: 'info'
    });
    expect(r.secrets).toHaveLength(1);
    expect(r.secrets[0]).toMatchObject({ provider: 'OpenAI', location: 'arn:aws:lambda:us-east-1:1:function:triage#OPENAI_API_KEY' });
    expect(r.signals.some((s) => s.kind === 'model_endpoint' && s.provider === 'Azure OpenAI')).toBe(true);
    expect(summarize(r).is_ai).toBe(true);
  });

  it('recognises an agent manifest as already registered', () => {
    expect(scanAgentManifest('apiVersion: onetrust/v1\nkind: Agent\nmetadata:\n  name: L1 resolver\n  slug: l1-resolver\n', 'onetrust/v1')).toBe('l1-resolver');
    expect(scanAgentManifest('apiVersion: other/v1\nkind: Agent\nmetadata:\n  slug: x\n', 'onetrust/v1')).toBeUndefined();
  });

  it('names the provider an AI key in a secret store is for', () => {
    expect(aiKeyProvider('prod/anthropic-api-key')).toBe('Anthropic');
    expect(aiKeyProvider('payments/db-password')).toBeUndefined();
  });
});

describe('repository scan', () => {
  it('reads manifests and config first, skips vendored code, and stays inside the budget', () => {
    const files = [
      'node_modules/openai/package.json', 'package.json', 'src/agent/planner.ts', 'src/util/date.ts', '.env', 'docs/logo.png', 'main.py',
      ...Array.from({ length: 50 }, (_, i) => `packages/p${i}/package.json`)
    ].map((path) => ({ path, ref: path }));
    const picked = pickFiles(files, 10).map((f) => f.path);
    expect(picked).toHaveLength(10);
    expect(picked[0]).toBe('package.json');
    expect(picked).toContain('.env');
    expect(picked).toContain('src/agent/planner.ts');
    expect(picked).not.toContain('node_modules/openai/package.json');
    expect(picked).not.toContain('src/util/date.ts');
  });

  it('turns repository evidence into a review-queue finding', async () => {
    const contents: Record<string, string> = {
      'requirements.txt': 'langgraph\nanthropic\n',
      'agent/graph.py': `from langgraph.graph import StateGraph\nfrom anthropic import Anthropic\nKEY = "${ANTHROPIC_KEY}"\n`
    };
    const ev = await scanRepoFiles(Object.keys(contents).map((path) => ({ path, ref: path })), async (f) => contents[f.path], 'onetrust/v1');
    const f = shadowFinding({ platform: 'github', id: '42', name: 'acme/claims-bot', source: 'code', kind: 'repository', location: 'acme/claims-bot@main', evidence: ev })!;
    expect(f.shadow!.summary).toMatchObject({ is_agent: true, frameworks: ['LangGraph'], providers: ['Anthropic'], secret_count: 1 });
    expect(f.description).toContain('built with LangGraph');
    expect(f.description).toContain('1 exposed key');
    expect(shadowFinding({ platform: 'github', id: '43', name: 'acme/site', source: 'code', kind: 'repository', location: 'x', evidence: { signals: [], secrets: [] } })).toBeNull();
  });
});

describe('AWS Signature Version 4', () => {
  it('matches the AWS SDK signer for JSON and query requests', async () => {
    const credentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', sessionToken: 'session-token' };
    class Sha256 {
      private h; constructor(secret?: any) { this.h = secret ? createHmac('sha256', Buffer.from(secret)) : createHash('sha256'); }
      update(d: any) { this.h.update(typeof d === 'string' ? d : Buffer.from(d)); }
      async digest() { return new Uint8Array(this.h.digest()); }
    }
    const now = new Date('2026-12-16T10:00:00Z');
    const reqs: { method: string; url: string; service: string; region: string; body: string; headers: Record<string, string> }[] = [
      { method: 'POST', url: 'https://secretsmanager.eu-west-1.amazonaws.com/', service: 'secretsmanager', region: 'eu-west-1', body: '{"MaxResults":100}', headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'secretsmanager.ListSecrets' } },
      { method: 'GET', url: 'https://lambda.us-east-1.amazonaws.com/2015-03-31/functions/?MaxItems=50&Marker=a%2Fb%3D', service: 'lambda', region: 'us-east-1', body: '', headers: {} }
    ];
    for (const req of reqs) {
      const ours = signAws({ ...req, credentials, now });
      const u = new URL(req.url);
      const sdk = await new SignatureV4({ credentials, region: req.region, service: req.service, sha256: Sha256 as any, applyChecksum: false }).sign({
        method: req.method, protocol: 'https:', hostname: u.hostname, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: { ...req.headers, host: u.host }, body: req.body || undefined
      } as any, { signingDate: now });
      const sig = (h: string) => /Signature=([0-9a-f]+)/.exec(h)![1];
      expect(sig(ours.authorization)).toBe(sig(String((sdk as any).headers.authorization)));
    }
  });
});

function fakeContext(config: Record<string, any>, credential: Record<string, string>, routes: [RegExp, (url: string, init?: RequestInit) => any][]): AdapterContext & { calls: string[] } {
  const calls: string[] = [];
  const respond = (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    const r = routes.find(([re]) => re.test(url));
    if (!r) throw new Error(`unexpected request ${url}`);
    return r[1](url, init);
  };
  const http: HttpClient = { json: async (url, init) => respond(url, init), text: async (url, init) => String(respond(url, init)) };
  return { config, credential: async () => credential, http, highWaterMark: {}, mappings: {}, calls };
}

describe('code and cloud scanners', () => {
  it('GitHub: lists repositories, reads picked files through the API and reports AI repositories only', async () => {
    const b64 = (s: string) => ({ encoding: 'base64', content: Buffer.from(s).toString('base64') });
    const ctx = fakeContext({ org: 'acme', max_files: 10 }, { token: 't' }, [
      [/\/orgs\/acme\/repos/, () => [
        { id: 1, name: 'claims-bot', full_name: 'acme/claims-bot', default_branch: 'main', html_url: 'https://github.com/acme/claims-bot', description: 'Claims helper' },
        { id: 2, name: 'website', full_name: 'acme/website', default_branch: 'main' },
        { id: 3, name: 'old', full_name: 'acme/old', default_branch: 'main', archived: true }
      ]],
      [/claims-bot\/git\/trees/, () => ({ tree: [{ type: 'blob', path: 'package.json', sha: 's1', size: 100 }, { type: 'blob', path: '.env', sha: 's2', size: 100 }] })],
      [/website\/git\/trees/, () => ({ tree: [{ type: 'blob', path: 'package.json', sha: 's3', size: 100 }] })],
      [/blobs\/s1/, () => b64(JSON.stringify({ dependencies: { openai: '5', '@openai/agents': '1' } }))],
      [/blobs\/s2/, () => b64(`OPENAI_API_KEY=${OPENAI_KEY}\n`)],
      [/blobs\/s3/, () => b64(JSON.stringify({ dependencies: { react: '19' } }))]
    ]);
    const found = await github.discover!(ctx);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ platform: 'github', platform_agent_id: '1', name: 'acme/claims-bot' });
    expect(found[0].shadow).toMatchObject({ source: 'code', kind: 'repository', url: 'https://github.com/acme/claims-bot', summary: { is_agent: true, secret_count: 1 } });
    expect(ctx.calls.some((c) => c.includes('acme/old'))).toBe(false);
  });

  it('AWS: Lambda settings, SageMaker endpoints and AI keys in Secrets Manager, tolerating a denied service', async () => {
    const ctx = fakeContext({ regions: 'us-east-1' }, { access_key_id: 'AKID', secret_access_key: 'secret' }, [
      [/lambda\.us-east-1/, () => ({ Functions: [
        { FunctionName: 'triage', FunctionArn: 'arn:aws:lambda:us-east-1:1:function:triage', Environment: { Variables: { ANTHROPIC_API_KEY: ANTHROPIC_KEY } } },
        { FunctionName: 'resize', FunctionArn: 'arn:aws:lambda:us-east-1:1:function:resize', Environment: { Variables: { BUCKET: 'x' } } }
      ] })],
      [/api\.sagemaker/, () => { throw Object.assign(new (class extends Error {})('denied'), {}); }],
      [/secretsmanager/, (_u, init) => {
        expect((init?.headers as any)['x-amz-target']).toBe('secretsmanager.ListSecrets');
        expect((init?.headers as any).authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKID\//);
        return { SecretList: [{ ARN: 'arn:aws:secretsmanager:us-east-1:1:secret:prod/openai-key', Name: 'prod/openai-key' }, { ARN: 'arn:x', Name: 'db-password' }] };
      }]
    ]);
    // A non-HTTP failure is a real error; denied services are skipped only on 400/403/404.
    await expect(awsScan.discover!(ctx)).rejects.toThrow('denied');
    const { ConnectorHttpError } = await import('../src/domain/integrations/http.js');
    const ctx2 = fakeContext({ regions: 'us-east-1' }, { access_key_id: 'AKID', secret_access_key: 'secret' }, [
      [/lambda\.us-east-1/, () => ({ Functions: [{ FunctionName: 'triage', FunctionArn: 'arn:aws:lambda:us-east-1:1:function:triage', Environment: { Variables: { ANTHROPIC_API_KEY: ANTHROPIC_KEY } } }] })],
      [/api\.sagemaker/, () => { throw new ConnectorHttpError(403, 'denied'); }],
      [/secretsmanager/, () => ({ SecretList: [{ ARN: 'arn:aws:secretsmanager:us-east-1:1:secret:prod/openai-key', Name: 'prod/openai-key' }] })]
    ]);
    const found = await awsScan.discover!(ctx2);
    expect(found.map((f) => [f.shadow!.kind, f.name])).toEqual([['compute', 'Lambda triage'], ['ai_key', 'Secret prod/openai-key']]);
    expect(found[0].shadow!.secrets[0]).toMatchObject({ provider: 'Anthropic', last4: ANTHROPIC_KEY.slice(-4) });
    expect(JSON.stringify(found)).not.toContain(ANTHROPIC_KEY);
  });

  it('Azure: OpenAI accounts with deployments and app settings, honouring the registry tag', async () => {
    const sub = '00000000-0000-0000-0000-000000000001';
    const ctx = fakeContext({ entra_tenant_id: 'contoso.onmicrosoft.com', subscription_ids: sub }, { client_id: 'c', client_secret: 's' }, [
      [/CognitiveServices\/accounts\/aoai\/deployments/, () => ({ value: [{ id: 'd1', properties: { model: { name: 'gpt-4.1' } } }] })],
      [/CognitiveServices\/accounts\?/, () => ({ value: [
        { id: `/subscriptions/${sub}/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/aoai`, name: 'aoai', kind: 'OpenAI', location: 'swedencentral', properties: { disableLocalAuth: false } },
        { id: `/subscriptions/${sub}/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/ocr`, name: 'ocr', kind: 'FormRecognizer' }
      ] })],
      [/MachineLearningServices/, () => ({ value: [] })],
      [/Microsoft\.Web\/sites\?/, () => ({ value: [{ id: `/subscriptions/${sub}/resourceGroups/rg/providers/Microsoft.Web/sites/helpdesk`, name: 'helpdesk', kind: 'app', tags: { 'onetrust-agent-id': 'helpdesk-agent' } }] })],
      [/appsettings\/list/, () => ({ properties: { AZURE_OPENAI_ENDPOINT: 'https://aoai.openai.azure.com/' } })]
    ]);
    // Token acquisition is outside the fake HTTP client; stub fetch for the token endpoint only.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 })) as any;
    try {
      const found = await azureScan.discover!(ctx);
      expect(found.map((f) => f.name)).toEqual(['OpenAI aoai', 'Web app helpdesk']);
      expect(found[0].models).toEqual(['gpt-4.1']);
      expect(found[1].explicit_agent_id).toBe('helpdesk-agent');
    } finally { globalThis.fetch = realFetch; }
  });
});
