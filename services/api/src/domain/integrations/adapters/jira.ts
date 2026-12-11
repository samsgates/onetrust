import type { Adapter, AdapterContext } from '../types.js';

async function auth(ctx: AdapterContext) {
  const c = await ctx.credential();
  return { authorization: c.email ? `Basic ${Buffer.from(`${c.email}:${c.api_token ?? c.token}`).toString('base64')}` : `Bearer ${c.token}`, 'content-type': 'application/json' };
}
const base = (ctx: AdapterContext) => String(ctx.config.base_url).replace(/\/+$/, '');

/** Jira Cloud: work items for change actions; resolved issues as evidence through field mappings. */
export const jira: Adapter = {
  kind: 'jira', title: 'Jira', vendor: 'Atlassian', category: 'itsm', maturity: 'ga', functions: ['evidence', 'act'],
  scopes: { read: ['read:jira-work'], act: ['write:jira-work'] },
  configFields: [{ key: 'base_url', label: 'Site URL', required: true, example: 'https://acme.atlassian.net' }, { key: 'project_key', label: 'Project key for change items', required: true }, { key: 'issue_type', label: 'Issue type', required: false, example: 'Task' }],
  async test(ctx) { const me = await ctx.http.json(`${base(ctx)}/rest/api/3/myself`, { headers: await auth(ctx) }); return { ok: true, detail: `Authenticated as ${me.displayName ?? 'service user'}` }; },
  async evidence(ctx, object) {
    const since = String(ctx.highWaterMark[object] ?? new Date(Date.now() - 7 * 86400_000).toISOString());
    const jql = `${ctx.config.jql?.[object] ?? `project = ${ctx.config.project_key} AND statusCategory = Done`} AND updated >= "${since.slice(0, 16).replace('T', ' ')}" ORDER BY updated ASC`;
    const records = [];
    let hwm = since;
    let token: string | undefined;
    do {
      const j: any = await ctx.http.json(`${base(ctx)}/rest/api/3/search/jql`, { method: 'POST', headers: await auth(ctx), body: JSON.stringify({ jql, maxResults: 100, fields: ['resolutiondate', 'updated', 'issuetype', 'priority', 'labels'], nextPageToken: token }) });
      for (const i of j.issues ?? []) {
        records.push({ system: 'jira', object, record_id: i.key, event_type: 'resolved', ts: new Date(i.fields.resolutiondate ?? i.fields.updated).toISOString(), fields: { issue_type: i.fields.issuetype?.name, priority: i.fields.priority?.name, labels: i.fields.labels } });
        const u = new Date(i.fields.updated).toISOString(); if (u > hwm) hwm = u;
      }
      token = j.nextPageToken;
    } while (token);
    return { records, highWaterMark: { ...ctx.highWaterMark, [object]: hwm } };
  },
  async act(ctx, req) {
    const j = await ctx.http.json(`${base(ctx)}/rest/api/3/issue`, { method: 'POST', headers: await auth(ctx), body: JSON.stringify({ fields: {
      project: { key: ctx.config.project_key }, issuetype: { name: ctx.config.issue_type ?? 'Task' }, summary: req.title.slice(0, 250), labels: ['ai-agent-change'],
      description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: req.description.slice(0, 30000) }] }] }
    } }) });
    return { external_ref: j.key, external_status: 'open' };
  }
};
