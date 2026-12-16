import type { Adapter, AdapterContext, DiscoveredAgent } from '../types.js';
import { httpsBase, oauthClientCredentials, MAX_PAGES } from './cloud-auth.js';

/**
 * Databricks Mosaic AI: agents deployed to Model Serving (endpoints whose task is agent/...) and,
 * optionally, Genie spaces. Credential: OAuth M2M service principal {"client_id","client_secret"} or a token.
 */
const workspace = (ctx: AdapterContext) => httpsBase(ctx.config.workspace_url, 'workspace_url');
const flag = (v: unknown, dflt: boolean) => (v === undefined || v === '' ? dflt : v === true || v === 'true');

async function headers(ctx: AdapterContext) {
  const c = await ctx.credential();
  const token = c.client_id && c.client_secret
    ? await oauthClientCredentials(ctx.http, `${workspace(ctx)}/oidc/v1/token`, c.client_id, c.client_secret, { scope: 'all-apis', basicAuth: true })
    : c.token ?? c.access_token;
  if (!token) throw new Error('Databricks credential needs client_id and client_secret, or a token');
  return { authorization: `Bearer ${token}` };
}

/** An endpoint is an agent when its task is agent/* or it carries the configured tag. */
export function isDatabricksAgentEndpoint(e: any, agentTag?: string): boolean {
  if (typeof e?.task === 'string' && e.task.startsWith('agent/')) return true;
  if (agentTag && Array.isArray(e?.tags) && e.tags.some((t: any) => t?.key === agentTag)) return true;
  return false;
}

export const databricks: Adapter = {
  kind: 'databricks', title: 'Databricks Mosaic AI agents', vendor: 'Databricks', category: 'agent_platform', maturity: 'preview',
  functions: ['discover'],
  scopes: { read: ['serving-endpoints (CAN_VIEW)', 'genie spaces (CAN_VIEW)'], act: [] },
  configFields: [
    { key: 'workspace_url', label: 'Workspace URL', required: true, example: 'https://adb-1234567890123456.7.azuredatabricks.net' },
    { key: 'agent_tag', label: 'Endpoint tag that marks an agent (besides agent/* tasks)', required: false, example: 'agent' },
    { key: 'include_genie', label: 'Include Genie spaces (true/false)', required: false, example: 'false' }
  ],
  async test(ctx) {
    await ctx.http.json(`${workspace(ctx)}/api/2.0/serving-endpoints`, { headers: await headers(ctx) });
    return { ok: true, detail: 'Listed Model Serving endpoints' };
  },
  async discover(ctx) {
    const base = workspace(ctx);
    const env = new URL(base).hostname;
    const out: DiscoveredAgent[] = [];
    const j: any = await ctx.http.json(`${base}/api/2.0/serving-endpoints`, { headers: await headers(ctx) });
    for (const e of j.endpoints ?? []) {
      if (!isDatabricksAgentEndpoint(e, ctx.config.agent_tag)) continue;
      const entities = e.config?.served_entities ?? [];
      const models = entities.map((s: any) => s.foundation_model?.name ?? s.external_model?.name ?? (s.entity_name ? `${s.entity_name}${s.entity_version ? `@${s.entity_version}` : ''}` : null)).filter(Boolean);
      const tags = Object.fromEntries((e.tags ?? []).map((t: any) => [t.key, t.value ?? '']));
      out.push({ platform: 'databricks', platform_agent_id: e.id ?? e.name, name: e.name, description: tags.description ?? `Model Serving endpoint (${e.task})`,
        creator: e.creator, environment: env, endpoint: `${base}/serving-endpoints/${e.name}/invocations`, models,
        status: e.state?.ready === 'READY' ? 'active' : String(e.state?.ready ?? '').toLowerCase() || undefined,
        explicit_agent_id: tags.control_tower_agent_id || undefined,
        raw: { kind: 'serving_endpoint', task: e.task, tags, created: e.creation_timestamp } });
    }
    if (flag(ctx.config.include_genie, false)) {
      let pageToken: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const qs = new URLSearchParams({ page_size: '100', ...(pageToken ? { page_token: pageToken } : {}) });
        const g: any = await ctx.http.json(`${base}/api/2.0/genie/spaces?${qs}`, { headers: await headers(ctx) });
        for (const s of g.spaces ?? []) out.push({ platform: 'databricks', platform_agent_id: `genie:${s.space_id}`, name: s.title, description: s.description ?? 'Genie space', environment: env, status: 'active', raw: { kind: 'genie_space' } });
        pageToken = g.next_page_token || undefined;
        if (!pageToken) break;
      }
    }
    return out;
  }
};
