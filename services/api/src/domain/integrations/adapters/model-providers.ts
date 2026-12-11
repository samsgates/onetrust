import type { Adapter } from '../types.js';
import type { CostRow } from '../../cost/service.js';

const dayIso = (s: number | string) => new Date(typeof s === 'number' ? s * 1000 : s).toISOString();

/** OpenAI organization costs API (admin key). Project ids become tags for allocation rules. */
export const openai: Adapter = {
  kind: 'openai', title: 'OpenAI usage and costs', vendor: 'OpenAI', category: 'model_provider', maturity: 'ga', functions: ['cost'],
  scopes: { read: ['Admin API key (organization costs read)'], act: [] },
  configFields: [{ key: 'lookback_days', label: 'Initial lookback (days)', required: false, example: '35' }],
  async test(ctx) {
    const c = await ctx.credential();
    await ctx.http.json(`https://api.openai.com/v1/organization/costs?start_time=${Math.floor(Date.now() / 1000) - 86400}&limit=1`, { headers: { authorization: `Bearer ${c.token}` } });
    return { ok: true, detail: 'Costs API reachable' };
  },
  async cost(ctx) {
    const c = await ctx.credential();
    const start = Math.floor((ctx.since?.getTime() ?? Date.now() - Number(ctx.config.lookback_days ?? 35) * 86400_000) / 1000 / 86400) * 86400;
    const rows: CostRow[] = [];
    let page: string | undefined;
    do {
      const qs = new URLSearchParams({ start_time: String(start), bucket_width: '1d', limit: '180' });
      qs.append('group_by', 'project_id'); qs.append('group_by', 'line_item');
      if (page) qs.set('page', page);
      const j: any = await ctx.http.json(`https://api.openai.com/v1/organization/costs?${qs}`, { headers: { authorization: `Bearer ${c.token}` } });
      for (const b of j.data ?? []) for (const r of b.results ?? []) {
        const v = Number(r.amount?.value ?? 0);
        if (!v) continue;
        rows.push({ source: 'openai', account: ctx.config.organization_id, service: 'OpenAI', usage_type: r.line_item ?? 'usage', model: r.line_item?.split(',')[0],
          billed_cost: v, effective_cost: v, currency: String(r.amount?.currency ?? 'usd').toUpperCase(), charge_period_start: dayIso(b.start_time), charge_period_end: dayIso(b.end_time),
          tags: r.project_id ? { openai_project: r.project_id } : {}, component: 'model' });
      }
      page = j.has_more ? j.next_page : undefined;
    } while (page);
    return rows;
  }
};

/** Anthropic Admin API cost report. Amounts are decimal strings in cents. Workspace ids become tags. */
export const anthropic: Adapter = {
  kind: 'anthropic', title: 'Anthropic usage and costs', vendor: 'Anthropic', category: 'model_provider', maturity: 'ga', functions: ['cost'],
  scopes: { read: ['Admin API key (cost report read)'], act: [] },
  configFields: [{ key: 'lookback_days', label: 'Initial lookback (days)', required: false, example: '35' }],
  async test(ctx) {
    const c = await ctx.credential();
    await ctx.http.json(`https://api.anthropic.com/v1/organizations/cost_report?starting_at=${encodeURIComponent(new Date(Date.now() - 86400_000).toISOString())}&limit=1`, { headers: { 'x-api-key': c.token, 'anthropic-version': '2023-06-01' } });
    return { ok: true, detail: 'Cost report reachable' };
  },
  async cost(ctx) {
    const c = await ctx.credential();
    const start = new Date(ctx.since?.getTime() ?? Date.now() - Number(ctx.config.lookback_days ?? 35) * 86400_000);
    start.setUTCHours(0, 0, 0, 0);
    const rows: CostRow[] = [];
    let page: string | undefined;
    do {
      const qs = new URLSearchParams({ starting_at: start.toISOString(), bucket_width: '1d', limit: '31' });
      qs.append('group_by[]', 'workspace_id'); qs.append('group_by[]', 'description');
      if (page) qs.set('page', page);
      const j: any = await ctx.http.json(`https://api.anthropic.com/v1/organizations/cost_report?${qs}`, { headers: { 'x-api-key': c.token, 'anthropic-version': '2023-06-01' } });
      for (const b of j.data ?? []) for (const r of b.results ?? []) {
        const v = Number(r.amount ?? 0) / 100;
        if (!v) continue;
        rows.push({ source: 'anthropic', service: 'Anthropic', usage_type: r.description ?? r.cost_type ?? 'usage', model: r.model ?? undefined,
          billed_cost: v, effective_cost: v, currency: String(r.currency ?? 'USD').toUpperCase(), charge_period_start: dayIso(b.starting_at), charge_period_end: dayIso(b.ending_at),
          tags: r.workspace_id ? { anthropic_workspace: r.workspace_id } : {}, component: 'model' });
      }
      page = j.has_more ? j.next_page : undefined;
    } while (page);
    return rows;
  }
};
