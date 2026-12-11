import type { Adapter, AdapterContext } from '../types.js';
import { clientCredentialsToken } from '../http.js';

async function sf(ctx: AdapterContext) {
  const c = await ctx.credential();
  const domain = String(ctx.config.my_domain_url).replace(/\/+$/, '');
  const t = await clientCredentialsToken(`${domain}/services/oauth2/token`, c.client_id, c.client_secret);
  return { domain, headers: { authorization: `Bearer ${t}` } };
}
const API = 'v62.0';

/** Salesforce Agentforce: agents from BotDefinition (SOQL), closed cases as evidence. */
export const salesforce: Adapter = {
  kind: 'salesforce', title: 'Salesforce Agentforce', vendor: 'Salesforce', category: 'agent_platform', maturity: 'preview', functions: ['discover', 'evidence'],
  scopes: { read: ['api', 'BotDefinition (read)', 'Case (read)'], act: [] },
  configFields: [{ key: 'my_domain_url', label: 'My Domain URL', required: true, example: 'https://acme.my.salesforce.com' }],
  async test(ctx) { const { domain, headers } = await sf(ctx); await ctx.http.json(`${domain}/services/data/${API}/limits`, { headers }); return { ok: true, detail: 'Connected app authorised' }; },
  async discover(ctx) {
    const { domain, headers } = await sf(ctx);
    const out = [];
    let next: string | undefined = `${domain}/services/data/${API}/query?q=${encodeURIComponent('SELECT Id, DeveloperName, MasterLabel, Description, Type, CreatedBy.Email FROM BotDefinition')}`;
    while (next) {
      const j: any = await ctx.http.json(next, { headers });
      for (const b of j.records ?? []) out.push({ platform: 'salesforce', platform_agent_id: b.Id, name: b.MasterLabel, description: b.Description ?? b.DeveloperName, creator: b.CreatedBy?.Email, raw: { type: b.Type } });
      next = j.nextRecordsUrl ? `${domain}${j.nextRecordsUrl}` : undefined;
    }
    return out;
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
