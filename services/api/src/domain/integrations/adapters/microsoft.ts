import type { Adapter, AdapterContext } from '../types.js';
import { clientCredentialsToken } from '../http.js';

/**
 * Microsoft: Entra Agent ID identities (Graph), Copilot Studio agents (Dataverse bots table).
 * Act: disable the agent identity (servicePrincipal.accountEnabled=false) and deactivate the bot.
 */
function tenantIdSegment(ctx: AdapterContext): string {
  const id = String(ctx.config.entra_tenant_id ?? '').trim();
  if (!/^[0-9a-zA-Z.-]{1,128}$/.test(id)) throw new Error('Invalid entra_tenant_id');
  return encodeURIComponent(id);
}
function sameOriginNext(nextLink: unknown, expectedOrigin: string): string | undefined {
  if (typeof nextLink !== 'string' || !nextLink) return undefined;
  const u = new URL(nextLink);
  if (u.origin !== expectedOrigin) throw new Error('Pagination link pointed to an unexpected origin');
  return u.toString();
}
const MAX_PAGES = 500;

async function graph(ctx: AdapterContext) {
  const c = await ctx.credential();
  const t = await clientCredentialsToken(`https://login.microsoftonline.com/${tenantIdSegment(ctx)}/oauth2/v2.0/token`, c.client_id, c.client_secret, 'https://graph.microsoft.com/.default');
  return { authorization: `Bearer ${t}`, 'content-type': 'application/json' };
}
async function dataverse(ctx: AdapterContext) {
  const c = await ctx.credential();
  const org = String(ctx.config.dataverse_url).replace(/\/+$/, '');
  const t = await clientCredentialsToken(`https://login.microsoftonline.com/${tenantIdSegment(ctx)}/oauth2/v2.0/token`, c.client_id, c.client_secret, `${org}/.default`);
  return { authorization: `Bearer ${t}`, 'content-type': 'application/json', 'OData-Version': '4.0', 'OData-MaxVersion': '4.0' };
}

export const microsoft: Adapter = {
  kind: 'microsoft', title: 'Microsoft Agent 365, Copilot Studio and Entra Agent ID', vendor: 'Microsoft', category: 'agent_platform', maturity: 'preview',
  functions: ['discover', 'act'],
  scopes: { read: ['Application.Read.All', 'Directory.Read.All', 'Dataverse: bot (read)'], act: ['Application.ReadWrite.All', 'Dataverse: bot (write)'] },
  configFields: [{ key: 'entra_tenant_id', label: 'Entra tenant id', required: true }, { key: 'dataverse_url', label: 'Dataverse environment URL', required: false, example: 'https://org.crm.dynamics.com' },
    { key: 'identity_filter', label: 'Graph filter for agent identities', required: false, example: "tags/any(t:t eq 'AgentIdentity')" }],
  async test(ctx) {
    await ctx.http.json('https://graph.microsoft.com/v1.0/organization?$select=id', { headers: await graph(ctx) });
    return { ok: true, detail: 'Microsoft Graph token acquired' };
  },
  async discover(ctx) {
    const out = [];
    const filter = ctx.config.identity_filter ?? "tags/any(t:t eq 'AgentIdentity')";
    let url: string | undefined = `https://graph.microsoft.com/v1.0/servicePrincipals?$filter=${encodeURIComponent(filter)}&$select=id,appId,displayName,description,accountEnabled,tags,createdDateTime&$count=true&$top=999`;
    for (let page = 0; url && page < MAX_PAGES; page++) {
      const j: any = await ctx.http.json(url, { headers: { ...(await graph(ctx)), ConsistencyLevel: 'eventual' } });
      for (const sp of j.value ?? []) out.push({ platform: 'entra', platform_agent_id: sp.appId, identity_id: sp.id, name: sp.displayName, description: sp.description ?? '', status: sp.accountEnabled ? 'active' : 'disabled', raw: sp });
      url = sameOriginNext(j['@odata.nextLink'], 'https://graph.microsoft.com');
    }
    if (ctx.config.dataverse_url) {
      const org = String(ctx.config.dataverse_url).replace(/\/+$/, '');
      const orgOrigin = new URL(org).origin;
      let next: string | undefined = `${org}/api/data/v9.2/bots?$select=botid,name,schemaname,statecode,createdon,_ownerid_value&$expand=createdby($select=internalemailaddress)`;
      for (let page = 0; next && page < MAX_PAGES; page++) {
        const j: any = await ctx.http.json(next, { headers: await dataverse(ctx) });
        for (const b of j.value ?? []) out.push({ platform: 'copilot_studio', platform_agent_id: b.botid, name: b.name, description: b.schemaname, creator: b.createdby?.internalemailaddress, status: b.statecode === 0 ? 'active' : 'inactive', raw: b });
        next = sameOriginNext(j['@odata.nextLink'], orgOrigin);
      }
    }
    return out;
  },
  async act(ctx, req) {
    const results: string[] = [];
    if (['revoke_identity', 'kill', 'retire', 'pause', 'resume'].includes(req.action_type) && req.agent.identity_id) {
      await ctx.http.json(`https://graph.microsoft.com/v1.0/servicePrincipals/${encodeURIComponent(req.agent.identity_id)}`, { method: 'PATCH', headers: await graph(ctx), body: JSON.stringify({ accountEnabled: req.action_type === 'resume' }) });
      results.push(`identity ${req.action_type === 'resume' ? 'enabled' : 'disabled'}`);
    }
    if (['pause', 'resume', 'kill', 'retire'].includes(req.action_type) && ctx.config.dataverse_url && req.agent.platform_agent_id && /^[0-9a-f-]{36}$/i.test(req.agent.platform_agent_id)) {
      const org = String(ctx.config.dataverse_url).replace(/\/+$/, '');
      await ctx.http.json(`${org}/api/data/v9.2/bots(${req.agent.platform_agent_id})`, { method: 'PATCH', headers: await dataverse(ctx), body: JSON.stringify(req.action_type === 'resume' ? { statecode: 0, statuscode: 1 } : { statecode: 1, statuscode: 2 }) });
      results.push(`bot ${req.action_type === 'resume' ? 'activated' : 'deactivated'}`);
    }
    if (!results.length) throw new Error('Nothing to do: the agent has no linked identity or bot id');
    return { external_ref: req.agent.identity_id ?? req.agent.platform_agent_id, external_status: results.join(', ') };
  }
};
