import type { Adapter, AdapterContext, DiscoveredAgent } from '../types.js';
import { httpsBase, oauthClientCredentials } from './cloud-auth.js';

/**
 * UiPath Orchestrator (Automation Cloud or Automation Suite): agents and agentic processes published
 * as processes (Releases), across every folder the external application can see.
 * Credential: an external application {"client_id","client_secret"} or a token.
 * Act: pause/resume disable or enable the process triggers; kill also stops running jobs.
 */
const SCOPES = 'OR.Folders.Read OR.Execution.Read OR.Jobs OR.Triggers';
const base = (ctx: AdapterContext) => httpsBase(ctx.config.orchestrator_url, 'orchestrator_url');
const odataQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

async function headers(ctx: AdapterContext, folderId?: number | string): Promise<Record<string, string>> {
  const c = await ctx.credential();
  let token = c.access_token ?? c.token;
  if (c.client_id && c.client_secret) {
    const identity = ctx.config.identity_url ? httpsBase(ctx.config.identity_url, 'identity_url') : `${new URL(base(ctx)).origin}/identity_`;
    token = await oauthClientCredentials(ctx.http, `${identity}/connect/token`, c.client_id, c.client_secret, { scope: ctx.config.scopes ?? SCOPES });
  }
  if (!token) throw new Error('UiPath credential needs client_id and client_secret, or a token');
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(folderId !== undefined ? { 'X-UIPATH-OrganizationUnitId': String(folderId) } : {}) };
}

/** Which process types count as agents. Default: anything whose ProcessType mentions "agent". */
export function isUiPathAgent(release: any, cfg: Record<string, any>): boolean {
  if (cfg.include_all_processes === true || cfg.include_all_processes === 'true') return true;
  const wanted = String(cfg.process_types ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const type = String(release?.ProcessType ?? '').toLowerCase();
  if (wanted.length ? wanted.includes(type) : type.includes('agent')) return true;
  return Array.isArray(release?.Tags) && release.Tags.some((t: any) => String(t?.Name ?? t?.DisplayName ?? '').toLowerCase() === 'agent');
}

async function odataAll(ctx: AdapterContext, path: string, folderId?: number) {
  const out: any[] = [];
  for (let skip = 0; skip < 100_000; skip += 1000) {
    const sep = path.includes('?') ? '&' : '?';
    const j: any = await ctx.http.json(`${base(ctx)}${path}${sep}$top=1000&$skip=${skip}`, { headers: await headers(ctx, folderId) });
    const rows = j.value ?? [];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

function parseId(platformAgentId: string | undefined) {
  const m = /^(\d+)\/(\d+)$/.exec(platformAgentId ?? '');
  if (!m) throw new Error('Agent has no UiPath folder and process id');
  return { folderId: Number(m[1]), releaseId: Number(m[2]) };
}

export const uipath: Adapter = {
  kind: 'uipath', title: 'UiPath Orchestrator agents', vendor: 'UiPath', category: 'agent_platform', maturity: 'preview',
  functions: ['discover', 'act'],
  scopes: { read: ['OR.Folders.Read', 'OR.Execution.Read'], act: ['OR.Triggers', 'OR.Jobs'] },
  configFields: [
    { key: 'orchestrator_url', label: 'Orchestrator URL', required: true, example: 'https://cloud.uipath.com/acme/DefaultTenant/orchestrator_' },
    { key: 'identity_url', label: 'Identity server URL (Automation Suite only)', required: false, example: 'https://uipath.acme.com/identity' },
    { key: 'process_types', label: 'Process types that count as agents (comma separated)', required: false, example: 'Agent' },
    { key: 'include_all_processes', label: 'Report every process, not only agents (true/false)', required: false, example: 'false' }
  ],
  async test(ctx) {
    await ctx.http.json(`${base(ctx)}/odata/Folders?$top=1`, { headers: await headers(ctx) });
    return { ok: true, detail: 'Orchestrator authorised' };
  },
  async discover(ctx) {
    const out: DiscoveredAgent[] = [];
    const folders = await odataAll(ctx, '/odata/Folders?$select=Id,DisplayName,FullyQualifiedName');
    for (const f of folders) {
      const releases = await odataAll(ctx, '/odata/Releases', f.Id);
      for (const r of releases) {
        if (r.IsProcessDeleted || !isUiPathAgent(r, ctx.config)) continue;
        out.push({ platform: 'uipath', platform_agent_id: `${f.Id}/${r.Id}`, name: r.Name, description: r.Description ?? r.ProcessKey ?? '', environment: f.FullyQualifiedName ?? f.DisplayName,
          status: r.IsLatestVersion === false ? 'outdated' : 'active',
          raw: { kind: 'process', process_key: r.ProcessKey, process_version: r.ProcessVersion, process_type: r.ProcessType ?? null, folder: f.FullyQualifiedName, release_key: r.Key } });
      }
    }
    return out;
  },
  async act(ctx, req) {
    if (!['pause', 'resume', 'kill', 'retire'].includes(req.action_type)) throw new Error(`UiPath cannot ${req.action_type} a process`);
    const { folderId, releaseId } = parseId(req.agent.platform_agent_id);
    const h = await headers(ctx, folderId);
    const enable = req.action_type === 'resume';
    const triggers = await odataAll(ctx, `/odata/ProcessSchedules?$filter=${encodeURIComponent(`ReleaseId eq ${releaseId}`)}&$select=Id`, folderId);
    const results: string[] = [];
    if (triggers.length) {
      await ctx.http.json(`${base(ctx)}/odata/ProcessSchedules/UiPath.Server.Configuration.OData.SetEnabled`, { method: 'POST', headers: h, body: JSON.stringify({ enabled: enable, scheduleIds: triggers.map((t) => t.Id) }) });
    }
    results.push(`${triggers.length} trigger(s) ${enable ? 'enabled' : 'disabled'}`);
    if (req.action_type === 'kill' || req.action_type === 'retire') {
      const rel: any = await ctx.http.json(`${base(ctx)}/odata/Releases(${releaseId})?$select=Name`, { headers: h });
      const filter = `ReleaseName eq ${odataQuote(String(rel.Name ?? ''))} and (State eq 'Running' or State eq 'Pending' or State eq 'Resumed' or State eq 'Suspended')`;
      const jobs = await odataAll(ctx, `/odata/Jobs?$filter=${encodeURIComponent(filter)}&$select=Id`, folderId);
      if (jobs.length) {
        await ctx.http.json(`${base(ctx)}/odata/Jobs/UiPath.Server.Configuration.OData.StopJobs`, { method: 'POST', headers: h, body: JSON.stringify({ strategy: req.action_type === 'kill' ? 'Kill' : 'SoftStop', jobIds: jobs.map((j) => j.Id) }) });
      }
      results.push(`${jobs.length} job(s) stopped`);
    }
    return { external_ref: `${folderId}/${releaseId}`, external_status: results.join(', ') };
  }
};
