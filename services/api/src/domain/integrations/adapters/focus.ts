import type { Adapter } from '../types.js';
import { parseFocusCsv } from '../../cost/service.js';

/**
 * FOCUS cost exports pulled from an HTTPS location (for example a pre-signed or SAS URL that the
 * cloud's scheduled export writes to). Uploads through the API use the same parser.
 */
export const focus: Adapter = {
  kind: 'focus', title: 'Cloud cost export (FOCUS)', vendor: 'FinOps Foundation format', category: 'cost', maturity: 'ga', functions: ['cost'],
  scopes: { read: ['Read access to the export location'], act: [] },
  configFields: [{ key: 'source', label: 'Source label', required: true, example: 'azure' }, { key: 'export_url', label: 'Export file URL (HTTPS)', required: false }],
  async test(ctx) { if (!ctx.config.export_url) return { ok: true, detail: 'Upload mode: send files to POST /v1/costs/imports' }; await ctx.http.text(ctx.config.export_url, { method: 'HEAD' }); return { ok: true, detail: 'Export location reachable' }; },
  async cost(ctx) {
    if (!ctx.config.export_url) return [];
    const c = await ctx.credential().catch(() => ({} as Record<string, string>));
    const csv = await ctx.http.text(ctx.config.export_url, { headers: c.token ? { authorization: `Bearer ${c.token}` } : {} });
    return parseFocusCsv(csv, ctx.config.source ?? 'focus');
  }
};
