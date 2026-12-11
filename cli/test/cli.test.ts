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
});
