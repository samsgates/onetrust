import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Api } from '../src/client.js';
import { dotenv, k8sSecret } from '../src/connect.js';
import { parseManifest, parseMcpManifest } from '../src/manifest.js';
import { args, run } from '../src/main.js';

describe('CLI hardening', () => {
  it('parses --key=val, -k=val, and boolean flags before positional args', () => {
    expect(args(['--json', 'agents', 'list', '--limit=25', '-o=out.txt'])).toEqual({
      pos: ['agents', 'list'],
      opt: { json: true, limit: '25', o: 'out.txt' },
    });
  });

  it('escapes shell metacharacters in dotenv and validates DNS-1123 names in k8sSecret', () => {
    const env = dotenv({ KEY: 'val$HOME`id`"q"' });
    expect(env).toContain('KEY="val\\$HOME\\`id\\`\\"q\\""');
    expect(() => k8sSecret('Bad_Name!', undefined, { K: 'V' }, {})).toThrow(/DNS-1123/);
    const yaml = k8sSecret('my-agent', 'prod', { TOKEN: 'abc' }, { 'app.kubernetes.io/part-of': 'test' });
    expect(yaml).toContain('name: my-agent');
    expect(yaml).toContain('namespace: prod');
  });

  it('rejects malformed manifests and preserves metadata.name over spec.name', () => {
    expect(() => parseManifest('- just\n- a\n- list\n', 'x/v1')).toThrow(/empty|object/i);
    const m = parseManifest('apiVersion: x/v1\nkind: Agent\nmetadata: { name: RealName }\nspec: { name: ShadowName, category: TASK, platform: custom }\n', 'x/v1');
    expect(m.name).toBe('RealName');
    const mcp = parseMcpManifest('apiVersion: x/v1\nkind: McpServer\nmetadata: { name: GH, slug: gh }\nspec: { slug: evil, tools: [read_repo] }\n', 'x/v1');
    expect(mcp.slug).toBe('gh');
    expect(mcp.name).toBe('GH');
  });

  it('supports NDJSON audit export without throwing JSON parse error', async () => {
    const ndjson = '{"seq":1,"action":"agent.created"}\n{"seq":2,"action":"policy.activated"}\n';
    const outFile = join(mkdtempSync(join(tmpdir(), 'cli-audit-')), 'audit.jsonl');
    const f = vi.fn().mockResolvedValue(new Response(ndjson, { status: 200, headers: { 'content-type': 'application/x-ndjson' } }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await run(['audit', 'export', '--from', '1', '-o', outFile], new Api({ url: 'https://api', apiKey: 'k' }, f));
    expect(code).toBe(0);
    expect(readFileSync(outFile, 'utf8')).toBe(ndjson);
    log.mockRestore();
  });
});
