import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Api } from '../src/client.js';
import { parseManifest } from '../src/manifest.js';
import { args, run } from '../src/main.js';

const res = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });

describe('cli', () => {
  it('parses options', () => {
    expect(args(['policies', 'push', 'k', '-f', 'a.rego', '--tests', 't.rego', '--json'])).toEqual({ pos: ['policies', 'push', 'k'], opt: { f: 'a.rego', tests: 't.rego', json: true } });
  });
  it('validates manifests', () => {
    const m = parseManifest('apiVersion: x/v1\nkind: Agent\nmetadata: { name: Bot }\nspec: { category: TASK, platform: servicenow, autonomy_level: 2 }\n', 'x/v1');
    expect(m).toMatchObject({ name: 'Bot', category: 'TASK', platform: 'servicenow', autonomy_level: 2 });
    expect(() => parseManifest('apiVersion: y/v1\nkind: Agent', 'x/v1')).toThrow(/apiVersion/);
  });
  it('pushes a policy version and returns non-zero when tests fail', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-'));
    writeFileSync(join(dir, 'p.rego'), 'package platform.policies.k');
    const f = vi.fn()
      .mockResolvedValueOnce(res({ items: [{ key: 'k', policy_id: 'p1' }] }))
      .mockResolvedValueOnce(res({ version: 3 }, 201))
      .mockResolvedValueOnce(res({ passed: 1, failed: 1, results: [{ name: 'test_x', pass: false }] }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await run(['policies', 'push', 'k', '-f', join(dir, 'p.rego')], new Api({ url: 'https://api', apiKey: 'sk.a.b' }, f));
    expect(code).toBe(1);
    expect(f.mock.calls[1][0]).toBe('https://api/v1/policies/p1/versions');
    expect(f.mock.calls[2][0]).toBe('https://api/v1/policies/p1/versions/3/test');
    log.mockRestore();
  });
  it('fails audit verify with exit code 2 on a broken chain', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await run(['audit', 'verify'], new Api({ url: 'https://api', apiKey: 'k' }, vi.fn().mockResolvedValue(res({ ok: false, broken_at: 9 }))));
    expect(code).toBe(2);
    log.mockRestore();
  });
  it('applies an MCP server manifest: registers when new, updates and re-catalogues when it exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-'));
    const file = join(dir, 'gh.yaml');
    writeFileSync(file, 'apiVersion: controltower/v1\nkind: McpServer\nmetadata: { name: GitHub, slug: github }\nspec:\n  endpoint_url: https://mcp.example.com/github\n  tools: [search_issues, { name: create_issue, operation: write }]\n');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const fresh = vi.fn()
      .mockResolvedValueOnce(res({ type: 'about:blank', title: 'Not found' }, 404))
      .mockResolvedValueOnce(res({ server_id: 's1', name: 'GitHub', slug: 'github', status: 'Intake' }, 201));
    expect(await run(['mcp', 'apply', '-f', file, '--submit'], new Api({ url: 'https://api', apiKey: 'k' }, fresh))).toBe(0);
    const created = JSON.parse(fresh.mock.calls[1][1].body);
    expect(created).toMatchObject({ name: 'GitHub', slug: 'github', submit: true, tools: [{ name: 'search_issues' }, { name: 'create_issue', operation: 'write' }] });

    const existing = vi.fn()
      .mockResolvedValueOnce(res({ server_id: 's1', slug: 'github', status: 'Approved' }))
      .mockResolvedValueOnce(res({ server_id: 's1' }))
      .mockResolvedValueOnce(res({ tools: [] }))
      .mockResolvedValueOnce(res({ server_id: 's1', name: 'GitHub', slug: 'github', status: 'Approved' }));
    expect(await run(['mcp', 'apply', '-f', file, '--submit'], new Api({ url: 'https://api', apiKey: 'k' }, existing))).toBe(0);
    expect(existing.mock.calls.map((c) => `${c[1].method} ${c[0]}`)).toEqual([
      'GET https://api/v1/mcp-servers/github', 'PATCH https://api/v1/mcp-servers/s1', 'PUT https://api/v1/mcp-servers/s1/tools', 'GET https://api/v1/mcp-servers/s1'
    ]);
    expect(JSON.parse(existing.mock.calls[1][1].body)).not.toHaveProperty('tools');
    log.mockRestore();
  });
  it('suspends a server and decides on a tool', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const f = vi.fn().mockResolvedValueOnce(res({ name: 'GitHub', status: 'Suspended' })).mockResolvedValueOnce(res({ status: 'Blocked' }));
    const api = new Api({ url: 'https://api', apiKey: 'k' }, f);
    expect(await run(['mcp', 'suspend', 'github', '--reason', 'incident 42'], api)).toBe(0);
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({ to: 'Suspended', reason: 'incident 42' });
    expect(await run(['mcp', 'block-tool', 'github', 'delete_repo'], api)).toBe(0);
    expect(f.mock.calls[1][0]).toBe('https://api/v1/mcp-servers/github/tools/delete_repo/decision');
    await expect(run(['mcp', 'suspend', 'github'], api)).rejects.toThrow(/--reason/);
    log.mockRestore();
  });
});
