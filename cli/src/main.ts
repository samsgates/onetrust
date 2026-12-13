#!/usr/bin/env node
import { createReadStream, existsSync, readFileSync, realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Api, loadConfig, saveConfig } from './client.js';
import { parseManifest, parseMcpManifest } from './manifest.js';
import { connect, writeSecretFile } from './connect.js';

const here = dirname(fileURLToPath(import.meta.url));
const brandFile = join(here, 'brand.json');
const brand = existsSync(brandFile) ? JSON.parse(readFileSync(brandFile, 'utf8')) : { name: 'Control tower', slug: 'onetrust', cliName: 'ctl', manifestApiVersion: 'controltower/v1' };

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

const BOOL_FLAGS = new Set(['help', 'json', 'check', 'submit']);
const SHORT_FLAGS: Record<string, string> = { f: 'f', o: 'o', h: 'help', n: 'namespace' };

export function args(argv: string[]) {
  const pos: string[] = [];
  const opt: Record<string, string | boolean> = {};
  let afterDash = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (afterDash) { pos.push(a); continue; }
    if (a === '--') { afterDash = true; continue; }
    if (a.startsWith('--')) {
      const raw = a.slice(2);
      const eq = raw.indexOf('=');
      if (eq !== -1) {
        const k = raw.slice(0, eq);
        const v = raw.slice(eq + 1);
        opt[k] = BOOL_FLAGS.has(k) ? v !== 'false' && v !== '0' : v;
      } else if (BOOL_FLAGS.has(raw)) {
        opt[raw] = true;
      } else {
        const n = argv[i + 1];
        if (n === undefined) throw new Error(`Flag --${raw} requires a value`);
        opt[raw] = n;
        i++;
      }
    } else if (a.startsWith('-') && a.length >= 2 && SHORT_FLAGS[a[1]] && (a.length === 2 || a[2] === '=')) {
      const k = SHORT_FLAGS[a[1]];
      if (a.length > 2) {
        const v = a.slice(3);
        opt[k] = BOOL_FLAGS.has(k) ? v !== 'false' && v !== '0' : v;
      } else if (BOOL_FLAGS.has(k)) {
        opt[k] = true;
      } else {
        const n = argv[i + 1];
        if (n === undefined) throw new Error(`Flag ${a} requires a value`);
        opt[k] = n;
        i++;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, opt };
}

const enc = encodeURIComponent;
const need = (v: unknown, what: string): string => { if (typeof v !== 'string' || !v) throw new Error(`Missing ${what}`); return v; };
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
const parseNum = (v: unknown, flag: string, min = 0): number => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) throw new Error(`${flag} must be a number >= ${min}`);
  return n;
};

function table(rows: Record<string, unknown>[], cols: string[]) {
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length)));
  const line = (vals: string[]) => vals.map((v, i) => v.padEnd(w[i])).join('  ');
  console.log(line(cols.map((c) => c.toUpperCase())));
  for (const r of rows) console.log(line(cols.map((c) => String(r[c] ?? ''))));
}

async function policyByKey(api: Api, key: string) {
  const res = await api.get(`/v1/policies/${enc(key)}`);
  if (res?.policy_id) return res;
  const p = res?.items?.find((x: any) => x.key === key);
  if (!p) throw new Error(`No policy with key ${key}`);
  return p;
}

export async function run(argv: string[], api?: Api, fetchImpl: typeof fetch = fetch): Promise<number> {
  const { pos, opt } = args(argv);
  const [group, cmd, arg] = pos;
  const out = (v: unknown) => console.log(JSON.stringify(v, null, 2));
  if (!group || group === 'help' || opt.help) { console.log(HELP); return 0; }
  if (group === 'login') {
    const cfg = { url: need(opt.url, '--url').replace(/\/+$/, ''), apiKey: need(opt['api-key'], '--api-key') };
    const a = new Api(cfg, fetchImpl);
    const me = await a.get('/v1/me');
    const p = saveConfig(brand.slug, cfg);
    console.log(`Logged in as ${me.display_name ?? me.name ?? me.email ?? me.id}. Saved to ${p}`);
    return 0;
  }
  const a = api ?? new Api(loadConfig(brand.slug), fetchImpl);
  switch (`${group} ${cmd ?? ''}`.trim()) {
    case 'agents list': {
      const q = optStr(opt.q);
      const items: any[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 50; page++) {
        const qs = new URLSearchParams({ limit: '500' });
        if (q) qs.set('q', q);
        if (cursor) qs.set('cursor', cursor);
        const r = await a.get(`/v1/agents?${qs.toString()}`);
        items.push(...(r.items ?? []));
        if (!r.next_cursor || !(r.items?.length)) break;
        cursor = r.next_cursor;
      }
      if (opt.json) out(items); else table(items, ['agent_id', 'name', 'platform', 'lifecycle_state', 'risk_tier']);
      return 0;
    }
    case 'agents get': out(await a.get(`/v1/agents/${enc(need(arg, 'agent id'))}`)); return 0;
    case 'agents apply': {
      const body = parseManifest(readFileSync(need(opt.f, '-f file'), 'utf8'), brand.manifestApiVersion);
      const slug = typeof body.slug === 'string' ? body.slug : undefined;
      const existing = slug ? await a.get(`/v1/agents/${enc(slug)}`).catch((e: Error) => (/^404\b/.test(e.message) ? null : Promise.reject(e))) : null;
      if (existing) {
        const { slug: _s, intake_channel: _ic, ...fields } = body;
        const r = await a.patch(`/v1/agents/${enc(existing.agent_id)}`, fields);
        console.log(`Updated ${r.name} (${r.agent_id}), state ${r.lifecycle_state}`);
        return 0;
      }
      const r = await a.post('/v1/agents', body);
      console.log(`Registered ${r.name} (${r.agent_id}), state ${r.lifecycle_state}`);
      return 0;
    }
    case 'agents connect': {
      const manifest = typeof opt.f === 'string' ? parseManifest(readFileSync(opt.f, 'utf8'), brand.manifestApiVersion) : undefined;
      const format = optStr(opt.format) ?? 'env';
      const mode = optStr(opt.mode) ?? 'env';
      if (!['env', 'json', 'k8s'].includes(format)) throw new Error('--format must be env, json or k8s');
      if (!['env', 'sidecar'].includes(mode)) throw new Error('--mode must be env or sidecar');
      const waitSeconds = opt.wait !== undefined ? parseNum(opt.wait, '--wait', 0) : undefined;
      const outPath = optStr(opt.out) ?? optStr(opt.o);
      const r = await connect(a, {
        agent: arg, manifest, format: format as any, mode: mode as any,
        gatewayUrl: optStr(opt['gateway-url']),
        otlpUrl: optStr(opt['otlp-url']),
        secretName: optStr(opt['secret-name']),
        namespace: optStr(opt.namespace),
        check: !!opt.check, waitSeconds
      }, fetchImpl, brand.slug);
      if (outPath) {
        writeSecretFile(outPath, r.output);
        console.error(`Connected ${r.agent.name} (${r.agent.slug}, ${r.agent.lifecycle_state}). Key ${r.keyPrefix} written to ${outPath}; expires ${r.expiresAt ?? 'in 90 days'}.`);
      } else {
        process.stdout.write(r.output);
        console.error(`Connected ${r.agent.name} (${r.agent.slug}). The output holds the agent key ${r.keyPrefix}; it is not shown again.`);
      }
      if (r.check) console.error(r.check.ok ? `Check: ${r.check.detail}` : `Check failed: ${r.check.detail}`);
      return r.check && !r.check.ok ? 3 : 0;
    }
    case 'agents import': {
      const f = need(opt.f, '-f file');
      const mode = optStr(opt.mode) ?? 'upsert';
      if (!['create', 'upsert'].includes(mode)) throw new Error('--mode must be create or upsert');
      const text = readFileSync(f, 'utf8');
      let r: unknown;
      if (f.toLowerCase().endsWith('.csv')) {
        r = await a.post(`/v1/agents/import?mode=${enc(mode)}`, text, 'text/csv');
      } else {
        const parsed = JSON.parse(text);
        const body = Array.isArray(parsed) ? { items: parsed } : parsed;
        r = await a.post(`/v1/agents/import?mode=${enc(mode)}`, body);
      }
      out(r);
      return 0;
    }
    case 'agents pause': {
      const id = need(arg, 'agent id');
      const reason = need(opt.reason, '--reason');
      const ag = await a.get(`/v1/agents/${enc(id)}`);
      out(await a.post(`/v1/agents/${enc(ag.agent_id)}/kill`, { confirm_name: ag.name, reason }));
      return 0;
    }
    case 'policies list': {
      const r = await a.get('/v1/policies');
      if (opt.json) out(r.items); else table(r.items, ['key', 'mode', 'active_version', 'latest_version', 'latest_status', 'hits_7d']);
      return 0;
    }
    case 'policies push': {
      const key = need(arg, 'policy key');
      const rego = readFileSync(need(opt.f, '-f file'), 'utf8');
      const tests = typeof opt.tests === 'string' ? readFileSync(opt.tests, 'utf8') : undefined;
      const p = await policyByKey(a, key);
      const v = await a.post(`/v1/policies/${enc(p.policy_id)}/versions`, { rego, ...(tests !== undefined ? { tests_rego: tests } : {}) });
      const t = await a.post(`/v1/policies/${enc(p.policy_id)}/versions/${v.version}/test`);
      console.log(`Version ${v.version}: ${t.passed} passed, ${t.failed} failed`);
      for (const e of t.compile_errors ?? []) console.log(`  compile error: ${e}`);
      for (const r of (t.results ?? []).filter((x: any) => !x.pass)) console.log(`  FAIL ${r.name}${r.error ? `: ${r.error}` : ''}`);
      return t.failed === 0 && t.passed > 0 ? 0 : 1;
    }
    case 'policies activate': {
      const key = need(arg, 'policy key');
      const mode = need(opt.mode, '--mode');
      if (!['monitor', 'enforce', 'off'].includes(mode)) throw new Error('--mode must be monitor, enforce or off');
      const verOpt = opt.version !== undefined ? parseNum(opt.version, '--version', 1) : undefined;
      const reason = optStr(opt.reason);
      const p = await policyByKey(a, key);
      const version = verOpt ?? p.latest_version;
      out(await a.post(`/v1/policies/${enc(p.policy_id)}/versions/${version}/activate`, { mode, ...(reason ? { reason } : {}) }));
      return 0;
    }
    case 'events send': {
      const f = need(opt.f, '-f file');
      const rl = createInterface({ input: createReadStream(f, { encoding: 'utf8' }), crlfDelay: Infinity });
      let batch: unknown[] = [];
      let sent = 0;
      let lineNo = 0;
      for await (const raw of rl) {
        lineNo++;
        const trimmed = raw.trim();
        if (!trimmed) continue;
        try { batch.push(JSON.parse(trimmed)); }
        catch (err) { throw new Error(`Invalid JSON at ${f}:${lineNo}: ${(err as Error).message}`); }
        if (batch.length >= 5000) {
          await a.post('/v1/events', { events: batch });
          sent += batch.length;
          batch = [];
        }
      }
      if (batch.length > 0) {
        await a.post('/v1/events', { events: batch });
        sent += batch.length;
      }
      console.log(`Sent ${sent} events`);
      return 0;
    }
    case 'costs import': {
      const f = need(opt.f, '-f file');
      const source = optStr(opt.source) ?? 'focus';
      out(await a.post(`/v1/costs/imports?source=${enc(source)}&file_name=${enc(basename(f))}`, readFileSync(f, 'utf8'), 'text/csv'));
      return 0;
    }
    case 'audit verify': {
      const r = await a.post('/v1/audit/verify', {});
      console.log(r.ok ? `Hash chain intact across ${r.checked} records` : `Chain BROKEN at record ${r.broken_at}`);
      return r.ok ? 0 : 2;
    }
    case 'audit export': {
      const outPath = need(optStr(opt.o) ?? optStr(opt.out), '-o file');
      const chunks: string[] = [];
      let fromSeq = 1;
      let total = 0;
      const limit = 100_000;
      for (let page = 0; page < 1000; page++) {
        const text = await a.get<string>(`/v1/audit/export?from_seq=${fromSeq}&limit=${limit}`);
        const lines = text.split('\n').filter(Boolean);
        if (lines.length === 0) break;
        chunks.push(lines.join('\n') + '\n');
        total += lines.length;
        if (lines.length < limit) break;
        const last = JSON.parse(lines[lines.length - 1]);
        const nextSeq = Number(last.seq) + 1;
        if (!Number.isFinite(nextSeq) || nextSeq <= fromSeq) break;
        fromSeq = nextSeq;
      }
      writeSecretFile(outPath, chunks.join(''));
      console.log(`Wrote ${total} records to ${outPath}`);
      return 0;
    }
    case 'bundles rebuild': out(await a.post('/v1/bundles/rebuild')); return 0;
    case 'mcp list': {
      const st = optStr(opt.status);
      const r = await a.get(`/v1/mcp-servers${st ? `?status=${enc(st)}` : ''}`);
      if (opt.json) out(r.items); else table(r.items, ['slug', 'name', 'status', 'risk_tier', 'tools_approved', 'tools_pending', 'owner_name']);
      return 0;
    }
    case 'mcp get': out(await a.get(`/v1/mcp-servers/${enc(need(arg, 'server id or slug'))}`)); return 0;
    case 'mcp apply': {
      const m = parseMcpManifest(readFileSync(need(opt.f, '-f file'), 'utf8'), brand.manifestApiVersion);
      const note = optStr(opt.note);
      const existing = m.slug ? await a.get(`/v1/mcp-servers/${enc(m.slug)}`).catch((e: Error) => { if (/^404\b/.test(e.message)) return null; throw e; }) : null;
      if (!existing) {
        const r = await a.post('/v1/mcp-servers', { ...m, ...(opt.submit ? { submit: true } : {}), ...(note ? { note } : {}) });
        console.log(`Registered ${r.name} (${r.slug}), status ${r.status}. Gateway path /mcp/${r.slug}`);
        return 0;
      }
      const { tools, slug: _slug, ...fields } = m;
      await a.patch(`/v1/mcp-servers/${enc(existing.server_id)}`, fields);
      if (tools.length) await a.put(`/v1/mcp-servers/${enc(existing.server_id)}/tools`, { tools });
      const r = opt.submit && ['Discovered', 'Rejected'].includes(existing.status)
        ? await a.post(`/v1/mcp-servers/${enc(existing.server_id)}/submit`, note ? { note } : {})
        : await a.get(`/v1/mcp-servers/${enc(existing.server_id)}`);
      console.log(`Updated ${r.name} (${r.slug}), status ${r.status}`);
      return 0;
    }
    case 'mcp submit': {
      const note = optStr(opt.note);
      const r = await a.post(`/v1/mcp-servers/${enc(need(arg, 'server id or slug'))}/submit`, note ? { note } : {});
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
      const note = optStr(opt.note);
      const r = await a.post(`/v1/mcp-servers/${enc(need(arg, 'server id or slug'))}/tools/${enc(tool)}/decision`,
        { status: cmd === 'approve-tool' ? 'Approved' : 'Blocked', ...(note ? { note } : {}) });
      console.log(`${tool}: ${r.status}`);
      return 0;
    }
    case 'mcp sightings': {
      const st = optStr(opt.status) ?? 'open';
      const r = await a.get(`/v1/mcp/sightings?status=${enc(st)}`);
      if (opt.json) out(r.items);
      else table(r.items.map((s: any) => ({ ...s, agents: (s.agent_names ?? []).join(', '), tools: (s.tools ?? []).length })), ['sighting_id', 'server_key', 'source', 'calls', 'tools', 'agents', 'status']);
      return 0;
    }
    case 'mcp scan': out(await a.post('/v1/mcp/discovery/scan', {})); return 0;
    case 'mcp usage': {
      const id = need(arg, 'server id or slug');
      const hours = opt.hours !== undefined ? parseNum(opt.hours, '--hours', 1) : 168;
      out(await a.get(`/v1/mcp-servers/${enc(id)}/usage?hours=${hours}`));
      return 0;
    }
    default:
      console.error(`Unknown command "${pos.join(' ')}"\n\n${HELP}`);
      return 64;
  }
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1];
  }
}

if (isDirectEntry()) {
  run(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(`Error: ${(e as Error).message}`); process.exit(1); });
}
