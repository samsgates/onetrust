import type { Adapter, AdapterContext, DiscoveredAgent } from '../types.js';
import { httpsBase, oauthClientCredentials } from './cloud-auth.js';

/**
 * SAP Business Technology Platform: SAP AI Core deployments (generative AI hub models, orchestration
 * and custom agent services) in the configured resource groups.
 * Credential: the AI Core service key {"clientid","clientsecret","url"} or {"client_id","client_secret"}.
 * Act: stop a running deployment (targetStatus STOPPED). Stopped deployments cannot be resumed in place.
 */
const RG = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
const apiUrl = (ctx: AdapterContext) => httpsBase(ctx.config.ai_api_url, 'ai_api_url');

function resourceGroups(ctx: AdapterContext): string[] {
  const list = String(ctx.config.resource_groups ?? 'default').split(',').map((s) => s.trim()).filter(Boolean);
  for (const g of list) if (!RG.test(g)) throw new Error(`Invalid resource group '${g}'`);
  return [...new Set(list)].slice(0, 50);
}

async function headers(ctx: AdapterContext, resourceGroup: string) {
  const c = await ctx.credential();
  const clientId = c.clientid ?? c.client_id;
  const clientSecret = c.clientsecret ?? c.client_secret;
  let token = c.access_token ?? c.token;
  if (clientId && clientSecret) {
    const authUrl = httpsBase(ctx.config.auth_url ?? c.url, 'auth_url');
    token = await oauthClientCredentials(ctx.http, `${authUrl}/oauth/token`, clientId, clientSecret, { basicAuth: true });
  }
  if (!token) throw new Error('SAP AI Core credential needs clientid and clientsecret (service key), or a token');
  return { authorization: `Bearer ${token}`, 'AI-Resource-Group': resourceGroup, 'content-type': 'application/json' };
}

/** Deployment model name and version from the AI Core deployment details, when present. */
function modelOf(d: any): string | undefined {
  const m = d?.details?.resources?.backendDetails?.model ?? d?.details?.resources?.backend_details?.model;
  return m?.name ? `${m.name}${m.version && m.version !== 'latest' ? `@${m.version}` : ''}` : undefined;
}

export const sap: Adapter = {
  kind: 'sap_joule', title: 'SAP AI Core and generative AI hub', vendor: 'SAP', category: 'agent_platform', maturity: 'preview',
  functions: ['discover', 'act'],
  scopes: { read: ['AI Core: deployments (read)'], act: ['AI Core: deployments (update target status)'] },
  configFields: [
    { key: 'ai_api_url', label: 'AI API URL', required: true, example: 'https://api.ai.prod.eu-central-1.aws.ml.hana.ondemand.com' },
    { key: 'auth_url', label: 'Authentication URL (if not in the service key)', required: false, example: 'https://acme.authentication.eu10.hana.ondemand.com' },
    { key: 'resource_groups', label: 'Resource groups (comma separated)', required: false, example: 'default' },
    { key: 'scenarios', label: 'Only these scenario ids (comma separated)', required: false, example: 'foundation-models,orchestration' }
  ],
  async test(ctx) {
    const [rg] = resourceGroups(ctx);
    await ctx.http.json(`${apiUrl(ctx)}/v2/lm/deployments?$top=1`, { headers: await headers(ctx, rg) });
    return { ok: true, detail: `Listed deployments in resource group ${rg}` };
  },
  async discover(ctx) {
    const out: DiscoveredAgent[] = [];
    const scenarios = new Set(String(ctx.config.scenarios ?? '').split(',').map((s) => s.trim()).filter(Boolean));
    for (const rg of resourceGroups(ctx)) {
      for (let skip = 0; skip < 100_000; skip += 100) {
        const j: any = await ctx.http.json(`${apiUrl(ctx)}/v2/lm/deployments?$top=100&$skip=${skip}`, { headers: await headers(ctx, rg) });
        const items = j.resources ?? [];
        for (const d of items) {
          if (scenarios.size && !scenarios.has(d.scenarioId)) continue;
          const model = modelOf(d);
          out.push({ platform: 'sap', platform_agent_id: `${rg}/${d.id}`, name: d.configurationName || d.id, description: `SAP AI Core deployment (${d.scenarioId ?? 'unknown scenario'})`,
            environment: `sap-ai-core:${rg}`, endpoint: d.deploymentUrl || undefined, models: model ? [model] : undefined,
            status: d.status === 'RUNNING' ? 'active' : String(d.status ?? '').toLowerCase() || undefined,
            raw: { kind: 'ai_core_deployment', resource_group: rg, deployment_id: d.id, scenario_id: d.scenarioId, configuration_id: d.configurationId, executable_id: d.executableId, created_at: d.createdAt } });
        }
        if (items.length < 100) break;
      }
    }
    return out;
  },
  async act(ctx, req) {
    if (!['pause', 'kill', 'retire'].includes(req.action_type)) throw new Error(`SAP AI Core cannot ${req.action_type} a deployment; redeploy it from AI Launchpad`);
    const m = /^([^/]+)\/([A-Za-z0-9]+)$/.exec(req.agent.platform_agent_id ?? '');
    if (!m) throw new Error('Agent has no SAP AI Core deployment id');
    const [, rg, id] = m;
    if (!RG.test(rg)) throw new Error('Invalid resource group');
    await ctx.http.json(`${apiUrl(ctx)}/v2/lm/deployments/${encodeURIComponent(id)}`, { method: 'PATCH', headers: await headers(ctx, rg), body: JSON.stringify({ targetStatus: 'STOPPED' }) });
    return { external_ref: id, external_status: 'stopping' };
  }
};
