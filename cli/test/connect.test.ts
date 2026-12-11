import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Api } from '../src/client.js';
import { connect, dotenv } from '../src/connect.js';
import { run } from '../src/main.js';

const res = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });
const agent = { agent_id: '00000000-0000-4000-8000-0000000000a1', slug: 'access-bot', name: 'Access bot', lifecycle_state: 'Registered' };
const info = { gateway_url: 'https://gw.example.com', otlp_url: 'https://otlp.example.com', brand_slug: 'onetrust', agent_id_attribute: 'onetrust.agent.id' };
const key = { prefix: 'ak_abc', api_key: 'ak_abc.secret', expires_at: '2027-03-01T00:00:00Z' };

function api(routes: Record<string, unknown>) {
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.replace('https://api', '');
    const k = `${init?.method ?? 'GET'} ${path.split('?')[0]}`;
    if (!(k in routes)) return res({ title: 'not found' }, 404);
    return res(routes[k], init?.method === 'POST' ? 201 : 200);
  });
  return { f, api: new Api({ url: 'https://api', apiKey: 'sk.a.b' }, f as any) };
}

describe('agents connect', () => {
  it('issues a key and writes base URLs, SDK variables and the OTLP exporter', async () => {
    const { api: a, f } = api({ 'GET /v1/connect-info': info, 'GET /v1/agents/access-bot': agent, [`POST /v1/agents/${agent.agent_id}/keys`]: key });
    const r = await connect(a, { agent: 'access-bot' });
    expect(r.env).toMatchObject({
      CT_GATEWAY_URL: 'https://gw.example.com', CT_AGENT_KEY: 'ak_abc.secret', OPENAI_BASE_URL: 'https://gw.example.com/v1', OPENAI_API_KEY: 'ak_abc.secret',
      ANTHROPIC_BASE_URL: 'https://gw.example.com', OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example.com', OTEL_EXPORTER_OTLP_HEADERS: 'x-agent-key=ak_abc.secret',
      OTEL_RESOURCE_ATTRIBUTES: `service.name=access-bot,onetrust.agent.id=${agent.agent_id}`
    });
    expect(r.output).toContain('OPENAI_BASE_URL=https://gw.example.com/v1\n');
    expect(f.mock.calls.map((c) => `${(c[1] as any)?.method} ${c[0]}`)).toContain(`POST https://api/v1/agents/${agent.agent_id}/keys`);
  });

  it('registers from a manifest only when no agent with that name exists', async () => {
    const created = api({ 'GET /v1/connect-info': info, 'GET /v1/agents': { items: [] }, 'POST /v1/agents': agent, [`POST /v1/agents/${agent.agent_id}/keys`]: key });
    await connect(created.api, { manifest: { name: 'Access bot', category: 'TASK' } });
    expect(created.f.mock.calls.some((c) => c[0] === 'https://api/v1/agents' && (c[1] as any)?.method === 'POST')).toBe(true);

    const existing = api({ 'GET /v1/connect-info': info, 'GET /v1/agents': { items: [agent] }, [`GET /v1/agents/${agent.agent_id}`]: agent, [`POST /v1/agents/${agent.agent_id}/keys`]: key });
    await connect(existing.api, { manifest: { name: 'Access bot' } });
    expect(existing.f.mock.calls.some((c) => c[0] === 'https://api/v1/agents' && (c[1] as any)?.method === 'POST')).toBe(false);
  });

  it('sidecar mode keeps the key out of the agent and renders a Kubernetes secret', async () => {
    const { api: a } = api({ 'GET /v1/connect-info': info, 'GET /v1/agents/access-bot': agent, [`POST /v1/agents/${agent.agent_id}/keys`]: key });
    const r = await connect(a, { agent: 'access-bot', mode: 'sidecar', format: 'k8s', namespace: 'agents' });
    expect(Object.values(r.env).join(' ')).not.toContain('ak_abc.secret');
    expect(r.env.HTTPS_PROXY).toBe('http://127.0.0.1:15001');
    expect(r.sidecarEnv).toEqual({ CT_GATEWAY_URL: 'https://gw.example.com', CT_AGENT_KEY: 'ak_abc.secret' });
    expect(r.output).toContain('kind: Secret');
    expect(r.output).toContain('name: access-bot-gateway-key');
    expect(r.output).toContain('namespace: agents');
    expect(r.output).toContain('agent-key: "ak_abc.secret"');
  });

  it('checks the gateway until it accepts the new key', async () => {
    const { api: a } = api({ 'GET /v1/connect-info': info, 'GET /v1/agents/access-bot': agent, [`POST /v1/agents/${agent.agent_id}/keys`]: key });
    const gw = vi.fn().mockResolvedValueOnce(res({ error: 'unknown key' }, 401)).mockResolvedValueOnce(res({ decision: 'allow', bundle_revision: 12 }));
    const r = await connect(a, { agent: 'access-bot', check: true, waitSeconds: 5 }, gw as any);
    expect(r.check).toEqual({ ok: true, detail: 'gateway accepted the key (decision allow, bundle revision 12)' });
    expect(gw.mock.calls[0][0]).toBe('https://gw.example.com/v1/decide');
    expect((gw.mock.calls[0][1] as any).headers['x-agent-key']).toBe('ak_abc.secret');
  });

  it('fails clearly without a gateway URL', async () => {
    const { api: a } = api({ 'GET /v1/connect-info': {}, 'GET /v1/agents/x': agent });
    const prev = process.env.CT_GATEWAY_URL;
    delete process.env.CT_GATEWAY_URL;
    await expect(connect(a, { agent: 'x' })).rejects.toThrow(/Gateway URL unknown/);
    if (prev !== undefined) process.env.CT_GATEWAY_URL = prev;
  });

  it('writes the env file with owner-only permissions from the command line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'connect-'));
    const out = join(dir, 'agent.env');
    const { api: a } = api({ 'GET /v1/connect-info': info, 'GET /v1/agents/access-bot': agent, [`POST /v1/agents/${agent.agent_id}/keys`]: key });
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const code = await run(['agents', 'connect', 'access-bot', '--out', out], a);
    err.mockRestore();
    expect(code).toBe(0);
    expect(readFileSync(out, 'utf8')).toContain('CT_AGENT_KEY=ak_abc.secret');
    expect(statSync(out).mode & 0o777).toBe(0o600);
  });

  it('quotes values that need it in dotenv output', () => {
    expect(dotenv({ A: 'plain', B: 'has space' })).toBe('A=plain\nB="has space"\n');
  });
});

