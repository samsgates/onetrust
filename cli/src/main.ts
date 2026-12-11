#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Api, loadConfig, saveConfig } from './client.js';
import { parseManifest, parseMcpManifest } from './manifest.js';
import { connect, writeSecretFile } from './connect.js';

const here = dirname(fileURLToPath(import.meta.url));
const brandFile = join(here, 'brand.json');
const brand = existsSync(brandFile) ? JSON.parse(readFileSync(brandFile, 'utf8')) : { name: 'Control tower', slug: 'controltower', cliName: 'ctl', manifestApiVersion: 'controltower/v1' };

const HELP = `${brand.cliName}: command line for ${brand.name}

  login --url <api url> --api-key <sk.client.secret>
  agents list [--q text]                     List agents
  agents get <id>                            Show one agent as JSON
  agents apply -f agent.yaml                 Register an agent from a manifest (${brand.manifestApiVersion})
  agents connect <id|slug> | -f agent.yaml   One step: register if needed, issue a gateway key, write the
      [--out .env] [--format env|json|k8s]     agent's environment (base URLs, key, OTLP exporter), and
      [--mode env|sidecar] [--check]           check the gateway accepts the key. --mode sidecar keeps the
      [--gateway-url URL] [--otlp-url URL]     key out of the agent container (transparent sidecar).
      [--secret-name n] [--namespace ns] [--wait 30]
  agents import -f agents.csv [--mode upsert]  Bulk import
  agents pause <id> --reason "..."           Kill switch: pause and revoke keys
  policies list
  policies push <key> -f policy.rego [--tests policy_test.rego]   New version, tested on the server
  policies activate <key> --mode monitor|enforce [--version n] [--reason "..."]
  events send -f events.jsonl                Business outcome events, one JSON object per line
  costs import -f focus.csv [--source aws]   FOCUS cost export
  audit verify                               Check the tamper-evident hash chain
  audit export -o audit.jsonl
  bundles rebuild                            Rebuild and sign the policy bundle now
  mcp list [--status Approved]               MCP servers in the registry
  mcp get <id|slug>                          One server with its tools, agents and sightings
  mcp apply -f server.yaml [--submit]        Register or update a server and its tools (kind McpServer)
  mcp submit <id|slug> [--note "..."]        Send for approval; the catalogued tools are approved with it
  mcp suspend|reinstate|restrict|retire <id|slug> --reason "..."
  mcp approve-tool|block-tool <id|slug> <tool> [--note "..."]
  mcp sightings [--status open|all]          MCP servers agents use that are not registered
  mcp scan                                   Look for unregistered MCP servers in telemetry now
  mcp usage <id|slug> [--hours 168]          Calls, blocks, errors, latency and cost per tool

Environment: CT_API_URL and CT_API_KEY override the saved login. Output is JSON when --json is given.`;

export function args(argv: string[]) {
  const pos: string[] = [];
  const opt: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2); const n = argv[i + 1]; if (n === undefined || n.startsWith('-')) opt[k] = true; else { opt[k] = n; i++; } }
    else if (a === '-f' || a === '-o') { opt[a.slice(1)] = argv[++i]; }
    else pos.push(a);
  }
  return { pos, opt };
}

const enc = encodeURIComponent;
const need = (v: unknown, what: string): string => { if (typeof v !== 'string' || !v) throw new Error(`Missing ${what}`); return v; };

function table(rows: Record<string, unknown>[], cols: string[]) {
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length)));
  const line = (vals: string[]) => vals.map((v, i) => v.padEnd(w[i])).join('  ');
  console.log(line(cols.map((c) => c.toUpperCase())));
  for (const r of rows) console.log(line(cols.map((c) => String(r[c] ?? ''))));
}

async function policyByKey(api: Api, key: string) {
  const p = (await api.get('/v1/policies')).items.find((x: any) => x.key === key);
  if (!p) throw new Error(`No policy with key ${key}`);
  return p;
}

export async function run(argv: string[], api?: Api, fetchImpl: typeof fetch = fetch): Promise<number> {
  const { pos, opt } = args(argv);
  const [group, cmd, arg] = pos;
  const out = (v: unknown) => console.log(JSON.stringify(v, null, 2));
  if (!group || group === 'help' || opt.help) { console.log(HELP); return 0; }
  if (group === 'login') {
    const p = saveConfig(brand.slug, { url: need(opt.url, '--url').replace(/\/$/, ''), apiKey: need(opt['api-key'], '--api-key') });
    const a = new Api(loadConfig(brand.slug));
    const me = await a.get('/v1/me');
    console.log(`Logged in as ${me.display_name ?? me.email}. Saved to ${p}`);
    return 0;
  }
  const a = api ?? new Api(loadConfig(brand.slug));
  switch (`${group} ${cmd ?? ''}`.trim()) {
    case 'agents list': {
      const r = await a.get(`/v1/agents?limit=500${opt.q ? `&q=${encodeURIComponent(String(opt.q))}` : ''}`);
      if (opt.json) out(r.items); else table(r.items, ['agent_id', 'name', 'platform', 'lifecycle_state', 'risk_tier']);
      return 0;
    }
    case 'agents get': out(await a.get(`/v1/agents/${need(arg, 'agent id')}`)); return 0;
    case 'agents apply': {
      const body = parseManifest(readFileSync(need(opt.f, '-f file'), 'utf8'), brand.manifestApiVersion);
      const r = await a.post('/v1/agents', body);
      console.log(`Registered ${r.name} (${r.agent_id}), state ${r.lifecycle_state}`);
      return 0;
    }
    case 'agents connect': {
      const manifest = typeof opt.f === 'string' ? parseManifest(readFileSync(opt.f, 'utf8'), brand.manifestApiVersion) : undefined;
      const format = String(opt.format ?? 'env');
      const mode = String(opt.mode ?? 'env');
      if (!['env', 'json', 'k8s'].includes(format)) throw new Error('--format must be env, json or k8s');
      if (!['env', 'sidecar'].includes(mode)) throw new Error('--mode must be env or sidecar');
      const r = await connect(a, {
        agent: arg, manifest, format: format as any, mode: mode as any,
        gatewayUrl: typeof opt['gateway-url'] === 'string' ? opt['gateway-url'] : undefined,
        otlpUrl: typeof opt['otlp-url'] === 'string' ? opt['otlp-url'] : undefined,
        secretName: typeof opt['secret-name'] === 'string' ? opt['secret-name'] : undefined,
        namespace: typeof opt.namespace === 'string' ? opt.namespace : undefined,
        check: !!opt.check, waitSeconds: opt.wait ? Number(opt.wait) : undefined
      }, fetchImpl, brand.slug);
      if (typeof opt.out === 'string') {
        writeSecretFile(opt.out, r.output);
        console.error(`Connected ${r.agent.name} (${r.agent.slug}, ${r.agent.lifecycle_state}). Key ${r.keyPrefix} written to ${opt.out}; expires ${r.expiresAt ?? 'in 90 days'}.`);
      } else {
        process.stdout.write(r.output);
        console.error(`Connected ${r.agent.name} (${r.agent.slug}). The output holds the agent key ${r.keyPrefix}; it is not shown again.`);
      }
      if (r.check) console.error(r.check.ok ? `Check: ${r.check.detail}` : `Check failed: ${r.check.detail}`);
      return r.check && !r.check.ok ? 3 : 0;
    }
    case 'agents import': {
      const f = need(opt.f, '-f file');
      const text = readFileSync(f, 'utf8');
      const mode = String(opt.mode ?? 'upsert');
      const r = f.endsWith('.csv') ? await a.post(`/v1/agents/import?mode=${mode}`, text, 'text/csv') : await a.post(`/v1/agents/import?mode=${mode}`, { items: JSON.parse(text) });
      out(r);
      return 0;
    }
    case 'agents pause': {
      const ag = await a.get(`/v1/agents/${need(arg, 'agent id')}`);
      out(await a.post(`/v1/agents/${ag.agent_id}/kill`, { confirm_name: ag.name, reason: need(opt.reason, '--reason') }));
      return 0;
    }
    case 'policies list': {
      const r = await a.get('/v1/policies');
      if (opt.json) out(r.items); else table(r.items, ['key', 'mode', 'active_version', 'latest_version', 'latest_status', 'hits_7d']);
      return 0;
    }
    case 'policies push': {
      const p = await policyByKey(a, need(arg, 'policy key'));
      const rego = readFileSync(need(opt.f, '-f file'), 'utf8');
      const tests = typeof opt.tests === 'string' ? readFileSync(opt.tests, 'utf8') : undefined;
      const v = await a.post(`/v1/policies/${p.policy_id}/versions`, { rego, ...(tests !== undefined ? { tests_rego: tests } : {}) });
      const t = await a.post(`/v1/policies/${p.policy_id}/versions/${v.version}/test`);
      console.log(`Version ${v.version}: ${t.passed} passed, ${t.failed} failed`);
      for (const e of t.compile_errors ?? []) console.log(`  compile error: ${e}`);
      for (const r of (t.results ?? []).filter((x: any) => !x.pass)) console.log(`  FAIL ${r.name}${r.error ? `: ${r.error}` : ''}`);
      return t.failed === 0 && t.passed > 0 ? 0 : 1;
    }
    case 'policies activate': {
      const p = await policyByKey(a, need(arg, 'policy key'));
      const version = opt.version ? Number(opt.version) : p.latest_version;
      out(await a.post(`/v1/policies/${p.policy_id}/versions/${version}/activate`, { mode: need(opt.mode, '--mode'), ...(opt.reason ? { reason: opt.reason } : {}) }));
      return 0;
    }
    case 'events send': {
      const lines = readFileSync(need(opt.f, '-f file'), 'utf8').split('\n').filter((l) => l.trim());
      let sent = 0;
      for (let i = 0; i < lines.length; i += 5000) {
        const events = lines.slice(i, i + 5000).map((l) => JSON.parse(l));
        await a.post('/v1/events', { events });
        sent += events.length;
      }
      console.log(`Sent ${sent} events`);
      return 0;
    }
    case 'costs import': {
      const f = need(opt.f, '-f file');
      out(await a.post(`/v1/costs/imports?source=${encodeURIComponent(String(opt.source ?? 'focus'))}&file_name=${encodeURIComponent(basename(f))}`, readFileSync(f, 'utf8'), 'text/csv'));
      return 0;
    }
    case 'audit verify': {
      const r = await a.post('/v1/audit/verify', {});
      console.log(r.ok ? `Hash chain intact across ${r.checked} records` : `Chain BROKEN at record ${r.broken_at}`);
      return r.ok ? 0 : 2;
    }
    case 'audit export': {
      const text = await a.get<string>('/v1/audit/export?from_seq=1&limit=100000');
      writeFileSync(need(opt.o, '-o file'), text);
      console.log(`Wrote ${text.split('\n').filter(Boolean).length} records to ${opt.o}`);
      return 0;
    }
    case 'bundles rebuild': out(await a.post('/v1/bundles/rebuild')); return 0;
    case 'mcp list': {
      const r = await a.get(`/v1/mcp-servers${opt.status ? `?status=${encodeURIComponent(String(opt.status))}` : ''}`);
      if (opt.json) out(r.items); else table(r.items, ['slug', 'name', 'status', 'risk_tier', 'tools_approved', 'tools_pending', 'owner_name']);
      return 0;
    }
    case 'mcp get': out(await a.get(`/v1/mcp-servers/${enc(need(arg, 'server id or slug'))}`)); return 0;
    case 'mcp apply': {
      const m = parseMcpManifest(readFileSync(need(opt.f, '-f file'), 'utf8'), brand.manifestApiVersion);
      const existing = m.slug ? await a.get(`/v1/mcp-servers/${enc(m.slug)}`).catch((e: Error) => { if (/^404/.test(e.message)) return null; throw e; }) : null;
      if (!existing) {
        const r = await a.post('/v1/mcp-servers', { ...m, ...(opt.submit ? { submit: true } : {}) });
        console.log(`Registered ${r.name} (${r.slug}), status ${r.status}. Gateway path /mcp/${r.slug}`);
        return 0;
      }
      const { tools, slug: _slug, ...fields } = m;
      await a.patch(`/v1/mcp-servers/${existing.server_id}`, fields);
      if (tools.length) await a.put(`/v1/mcp-servers/${existing.server_id}/tools`, { tools });
      const r = opt.submit && ['Discovered', 'Rejected'].includes(existing.status) ? await a.post(`/v1/mcp-servers/${existing.server_id}/submit`, {}) : await a.get(`/v1/mcp-servers/${existing.server_id}`);
      console.log(`Updated ${r.name} (${r.slug}), status ${r.status}`);
      return 0;
    }
    case 'mcp submit': {
      const r = await a.post(`/v1/mcp-servers/${enc(need(arg, 'server id or slug'))}/submit`, opt.note ? { note: opt.note } : {});
      console.log(`${r.name} is ${r.status}${r.approval_request_id ? `; approval request ${r.approval_request_id}` : ''}`);
      return 0;
    }
    case 'mcp suspend': case 'mcp reinstate': case 'mcp restrict': case 'mcp retire': {
      const to = { suspend: 'Suspended', reinstate: 'Approved', restrict: 'Restricted', retire: 'Retired' }[cmd as 'suspend'];
      const r = await a.post(`/v1/mcp-servers/${enc(need(arg, 'server id or slug'))}/transitions`, { to, reason: need(opt.reason, '--reason') });
      console.log(`${r.name ?? arg} is ${r.status ?? to}`);
      return 0;
    }
    case 'mcp approve-tool': case 'mcp block-tool': {
      const tool = need(pos[3], 'tool name');
      const r = await a.post(`/v1/mcp-servers/${enc(need(arg, 'server id or slug'))}/tools/${enc(tool)}/decision`,
        { status: cmd === 'approve-tool' ? 'Approved' : 'Blocked', ...(opt.note ? { note: opt.note } : {}) });
      console.log(`${tool}: ${r.status}`);
      return 0;
    }
    case 'mcp sightings': {
      const r = await a.get(`/v1/mcp/sightings?status=${encodeURIComponent(String(opt.status ?? 'open'))}`);
      if (opt.json) out(r.items);
      else table(r.items.map((s: any) => ({ ...s, agents: (s.agent_names ?? []).join(', '), tools: (s.tools ?? []).length })), ['sighting_id', 'server_key', 'source', 'calls', 'tools', 'agents', 'status']);
      return 0;
    }
    case 'mcp scan': out(await a.post('/v1/mcp/discovery/scan', {})); return 0;
    case 'mcp usage': out(await a.get(`/v1/mcp-servers/${enc(need(arg, 'server id or slug'))}/usage?hours=${Number(opt.hours ?? 168)}`)); return 0;
    default:
      console.error(`Unknown command "${pos.join(' ')}"\n\n${HELP}`);
      return 64;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  run(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(`Error: ${(e as Error).message}`); process.exit(1); });
}
