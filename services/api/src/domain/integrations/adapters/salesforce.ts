import type { Adapter, AdapterContext } from '../types.js';
import { clientCredentialsToken } from '../http.js';

async function sf(ctx: AdapterContext) {
  const c = await ctx.credential();
  const domain = String(ctx.config.my_domain_url).replace(/\/+$/, '');
  const t = c.client_id && c.client_secret ? await clientCredentialsToken(`${domain}/services/oauth2/token`, c.client_id, c.client_secret) : c.access_token;
  if (!t) throw new Error('Salesforce credential needs client_id and client_secret, or an access_token');
  return { domain, headers: { authorization: `Bearer ${t}` } };
}
const API = 'v62.0';

async function soqlAll(ctx: AdapterContext, domain: string, headers: Record<string, string>, soql: string) {
  const rows: any[] = [];
  let next: string | undefined = `${domain}/services/data/${API}/query?q=${encodeURIComponent(soql)}`;
  for (let page = 0; next && page < 500; page++) {
    const j: any = await ctx.http.json(next, { headers });
    rows.push(...(j.records ?? []));
    next = j.nextRecordsUrl ? `${domain}${j.nextRecordsUrl}` : undefined;
  }
  return rows;
}
const SF_ID = /^[a-zA-Z0-9]{15,18}$/;

/**
 * Salesforce Agentforce: agents from BotDefinition (SOQL) with their active version, closed cases as evidence.
 * Act: pause/kill/retire deactivate the active bot version; resume activates the latest version.
 */
export const salesforce: Adapter = {
  kind: 'salesforce', title: 'Salesforce Agentforce', vendor: 'Salesforce', category: 'agent_platform', maturity: 'preview', functions: ['discover', 'evidence', 'act'],
  scopes: { read: ['api', 'BotDefinition (read)', 'BotVersion (read)', 'Case (read)'], act: ['Manage bots (activate and deactivate bot versions)'] },
  configFields: [{ key: 'my_domain_url', label: 'My Domain URL', required: true, example: 'https://acme.my.salesforce.com' }],
  async test(ctx) { const { domain, headers } = await sf(ctx); await ctx.http.json(`${domain}/services/data/${API}/limits`, { headers }); return { ok: true, detail: 'Connected app authorised' }; },
  async discover(ctx) {
    const { domain, headers } = await sf(ctx);
    const bots = await soqlAll(ctx, domain, headers, 'SELECT Id, DeveloperName, MasterLabel, Description, Type, CreatedBy.Email FROM BotDefinition');
    // Version status tells us whether the agent is live. Older orgs may not expose BotVersion; discovery still works without it.
    const active = new Set<string>();
    let versionsKnown = true;
    try {
      for (const v of await soqlAll(ctx, domain, headers, "SELECT BotDefinitionId FROM BotVersion WHERE Status = 'Active'")) active.add(v.BotDefinitionId);
    } catch { versionsKnown = false; }
    return bots.map((b) => ({ platform: 'salesforce', platform_agent_id: b.Id, name: b.MasterLabel, description: b.Description ?? b.DeveloperName, creator: b.CreatedBy?.Email,
      ...(versionsKnown ? { status: active.has(b.Id) ? 'active' : 'inactive' } : {}), raw: { type: b.Type, developer_name: b.DeveloperName } }));
  },
  async act(ctx, req) {
    if (!['pause', 'resume', 'kill', 'retire'].includes(req.action_type)) throw new Error(`Agentforce cannot ${req.action_type} an agent`);
    const botId = req.agent.platform_agent_id ?? '';
    if (!SF_ID.test(botId)) throw new Error('Agent has no Salesforce BotDefinition id');
    const { domain, headers } = await sf(ctx);
    const h = { ...headers, 'content-type': 'application/json' };
    const resume = req.action_type === 'resume';
    const versions = await soqlAll(ctx, domain, headers, `SELECT Id, Status, VersionNumber FROM BotVersion WHERE BotDefinitionId = '${botId}' ORDER BY VersionNumber DESC`);
    const targets = resume ? versions.slice(0, 1) : versions.filter((v) => v.Status === 'Active');
    for (const v of targets) {
      if (!SF_ID.test(String(v.Id))) continue;
      await ctx.http.json(`${domain}/services/data/${API}/connect/bot-versions/${v.Id}/activation`, { method: 'POST', headers: h, body: JSON.stringify({ status: resume ? 'Active' : 'Inactive' }) });
    }
    return { external_ref: botId, external_status: resume ? (targets.length ? `version ${targets[0].VersionNumber} activated` : 'no version to activate') : `${targets.length} version(s) deactivated` };
  },
  async evidence(ctx, object) {
    const { domain, headers } = await sf(ctx);
    const since = String(ctx.highWaterMark[object] ?? new Date(Date.now() - 7 * 86400_000).toISOString());
    const soql = ctx.config.soql?.[object] ?? `SELECT Id, CaseNumber, ClosedDate, Origin, Priority, LastModifiedDate FROM Case WHERE IsClosed = true AND LastModifiedDate >= ${since.slice(0, 19)}Z ORDER BY LastModifiedDate`;
    const records = [];
    let hwm = since;
    let next: string | undefined = `${domain}/services/data/${API}/query?q=${encodeURIComponent(soql)}`;
    while (next) {
      const j: any = await ctx.http.json(next, { headers });
      for (const r of j.records ?? []) {
        records.push({ system: 'salesforce', object, record_id: r.CaseNumber ?? r.Id, event_type: 'closed', ts: new Date(r.ClosedDate ?? r.LastModifiedDate).toISOString(), fields: { origin: r.Origin, priority: r.Priority, id: r.Id } });
        const u = new Date(r.LastModifiedDate).toISOString(); if (u > hwm) hwm = u;
      }
      next = j.nextRecordsUrl ? `${domain}${j.nextRecordsUrl}` : undefined;
    }
    return { records, highWaterMark: { ...ctx.highWaterMark, [object]: hwm } };
  }
};
