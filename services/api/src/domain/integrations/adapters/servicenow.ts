import type { Adapter, AdapterContext, EvidenceRecord, VendorGuardrail, VendorGuardrailEvent } from '../types.js';
import { applyMapping } from '../types.js';

/**
 * ServiceNow: AI Agent Fabric discovery, ITSM evidence (Table API), change/incident actions, and
 * Now Assist Guardian guardrails (offensiveness, prompt injection, sensitive topics) with their logs.
 */
async function auth(ctx: AdapterContext): Promise<Record<string, string>> {
  const c = await ctx.credential();
  if (c.username && c.password) return { authorization: `Basic ${Buffer.from(`${c.username}:${c.password}`).toString('base64')}` };
  return { authorization: `Bearer ${c.token ?? c.access_token}` };
}
const safeTable = (name: unknown): string => {
  const s = String(name ?? '').trim();
  if (!/^[a-zA-Z0-9_]{1,128}$/.test(s)) throw new Error(`Invalid ServiceNow table name '${s}'`);
  return s;
};
const base = (ctx: AdapterContext) => String(ctx.config.instance_url).replace(/\/+$/, '');
const snTime = (d: Date) => d.toISOString().replace('T', ' ').slice(0, 19);

const DEFAULT_MAPPINGS: Record<string, Record<string, unknown>> = {
  incident: { record_id: 'number', ts: 'resolved_at', event_type: { const: 'resolved' }, 'fields.priority': 'priority', 'fields.reassignment_count': 'reassignment_count',
    'fields.category': 'category', 'fields.assignment_group': 'assignment_group', 'fields.time_worked': 'time_worked', 'fields.resolved_by': 'resolved_by', 'fields.sys_id': 'sys_id' },
  sc_req_item: { record_id: 'number', ts: 'closed_at', event_type: { const: 'fulfilled' }, 'fields.cat_item': 'cat_item', 'fields.sys_id': 'sys_id' },
  change_request: { record_id: 'number', ts: 'closed_at', event_type: { const: 'closed' }, 'fields.type': 'type', 'fields.close_code': 'close_code', 'fields.sys_id': 'sys_id' }
};
/**
 * Now Assist Guardian: table and column names differ between releases, so both tables are configured
 * on the connector and their columns can be remapped with field mappings 'guardian_config' and 'guardian_log'.
 */
const GUARDIAN_CONFIG_MAP = { id: 'sys_id', name: 'name', guardrail: 'guardrail', mode: 'mode', active: 'active', agent: 'agent' };
const GUARDIAN_LOG_MAP = { id: 'sys_id', guardrail: 'guardrail', action: 'action', agent: 'agent', ts: 'sys_created_on', title: 'short_description', severity: 'severity' };
const field = (row: Record<string, any>, col: unknown): any => {
  if (typeof col !== 'string' || !col || !Object.hasOwn(row, col)) return undefined;
  const v = row[col];
  return v && typeof v === 'object' && Object.hasOwn(v, 'value') ? v.value : v;
};
export function guardianControl(guardrail: unknown): string | null {
  const g = String(guardrail ?? '').toLowerCase();
  if (/inject|jailbreak/.test(g)) return 'prompt_injection';
  if (/offens|toxic|harm/.test(g)) return 'content_safety';
  if (/sensitive.?topic|topic/.test(g)) return 'sensitive_topics';
  if (/pii|privacy|mask|personal/.test(g)) return 'pii';
  return null;
}
export function guardianGuardrails(rows: any[], map: Record<string, any>): VendorGuardrail[] {
  const out: VendorGuardrail[] = [];
  for (const r of rows) {
    const control = guardianControl(field(r, map.guardrail) ?? field(r, map.name));
    if (!control) continue;
    const agent = field(r, map.agent);
    const active = field(r, map.active);
    out.push({
      provider: 'servicenow_guardian', external_id: String(field(r, map.id) ?? `${control}:${agent ?? 'all'}`), name: `Now Assist Guardian: ${field(r, map.name) ?? control}`,
      controls: [control], enforcement: /block/i.test(String(field(r, map.mode) ?? '')) ? 'block' : 'detect',
      applies_to: agent ? { platform_agent_ids: [String(agent)] } : { platforms: ['servicenow'] },
      enabled: active === undefined ? true : active === true || active === 'true' || active === '1', raw: r
    });
  }
  return out;
}
export function guardianEvents(rows: any[], map: Record<string, any>): VendorGuardrailEvent[] {
  return rows.flatMap((r): VendorGuardrailEvent[] => {
    const raw = String(field(r, map.ts) ?? '').trim();
    const ts = new Date(raw.replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? '' : 'Z'));
    const id = field(r, map.id);
    if (!id || Number.isNaN(ts.getTime())) return [];
    return [{
      provider: 'servicenow_guardian', external_id: String(id), agent_hint: field(r, map.agent) ?? null, control: guardianControl(field(r, map.guardrail)),
      action: /block/i.test(String(field(r, map.action) ?? '')) ? 'blocked' : 'flagged', severity: field(r, map.severity) ?? null,
      title: String(field(r, map.title) ?? field(r, map.guardrail) ?? 'Guardian detection'), ts: ts.toISOString(), raw: { sys_id: id }
    }];
  });
}

const DEFAULT_QUERY: Record<string, string> = { incident: 'stateIN6,7^resolved_atISNOTEMPTY', sc_req_item: 'stateIN3', change_request: 'stateIN3' };

export const servicenow: Adapter = {
  kind: 'servicenow', title: 'ServiceNow', vendor: 'ServiceNow', category: 'itsm', maturity: 'ga',
  functions: ['discover', 'evidence', 'act', 'guardrails'],
  scopes: { read: ['sn_aia_agent (read)', 'incident (read)', 'sc_req_item (read)', 'change_request (read)', 'Now Assist Guardian configuration and log tables (read)'], act: ['change_request (create)', 'incident (create)', 'sn_aia_agent (write active)'] },
  configFields: [{ key: 'instance_url', label: 'Instance URL', required: true, example: 'https://acme.service-now.com' }, { key: 'agent_table', label: 'Agent table', required: false, example: 'sn_aia_agent' },
    { key: 'change_assignment_group', label: 'Assignment group for changes', required: false },
    { key: 'guardian_config_table', label: 'Now Assist Guardian configuration table', required: false },
    { key: 'guardian_log_table', label: 'Now Assist Guardian log table', required: false }],
  async test(ctx) {
    await ctx.http.json(`${base(ctx)}/api/now/table/sys_user?sysparm_limit=1&sysparm_fields=sys_id`, { headers: await auth(ctx) });
    return { ok: true, detail: 'Authenticated to the Table API' };
  },
  async discover(ctx) {
    const table = safeTable(ctx.config.agent_table ?? 'sn_aia_agent');
    const out = [];
    for (let offset = 0; offset < 250_000; offset += 500) {
      const j = await ctx.http.json(`${base(ctx)}/api/now/table/${table}?sysparm_limit=500&sysparm_offset=${offset}&sysparm_display_value=false&sysparm_fields=sys_id,name,description,active,sys_created_by,sys_updated_on,role,proficiency`, { headers: await auth(ctx) });
      for (const r of j.result ?? []) out.push({ platform: 'servicenow', platform_agent_id: r.sys_id, name: r.name, description: r.description || r.role || '', creator: r.sys_created_by, status: r.active === 'true' ? 'active' : 'inactive', raw: r });
      if ((j.result ?? []).length < 500) break;
    }
    return out;
  },
  async evidence(ctx, object) {
    const table = safeTable(object);
    const mapping = ctx.mappings[object] ?? DEFAULT_MAPPINGS[object];
    if (!mapping) throw new Error(`No field mapping for ${object}; configure one in Integrations`);
    const since = new Date(String(ctx.highWaterMark[object] ?? ctx.since?.toISOString() ?? new Date(Date.now() - 7 * 86400_000).toISOString()));
    const q = `${ctx.config.queries?.[object] ?? DEFAULT_QUERY[object] ?? ''}^sys_updated_on>=${snTime(since)}^ORDERBYsys_updated_on`;
    const records: EvidenceRecord[] = [];
    let hwm = since.toISOString();
    for (let offset = 0; offset < 200_000; offset += 1000) {
      const j = await ctx.http.json(`${base(ctx)}/api/now/table/${table}?sysparm_query=${encodeURIComponent(q)}&sysparm_limit=1000&sysparm_offset=${offset}&sysparm_display_value=false&sysparm_exclude_reference_link=true`, { headers: await auth(ctx) });
      const rows = j.result ?? [];
      for (const r of rows) {
        const rec = applyMapping(r, mapping, { system: 'servicenow', object });
        if (!rec.record_id || !rec.ts || rec.ts === 'Invalid Date') continue;
        // Agent hint: work notes or a custom field may carry the agent's platform id.
        rec.agent_hint = r.u_ai_agent || r.sys_updated_by;
        records.push(rec);
        const updDate = new Date(String(r.sys_updated_on ?? '').replace(' ', 'T') + 'Z');
        if (!Number.isNaN(updDate.getTime())) {
          const upd = updDate.toISOString();
          if (upd > hwm) hwm = upd;
        }
      }
      if (rows.length < 1000) break;
    }
    return { records, highWaterMark: { ...ctx.highWaterMark, [object]: hwm } };
  },
  async guardrails(ctx) {
    const guardrails: VendorGuardrail[] = [];
    const events: VendorGuardrailEvent[] = [];
    const checked: string[] = [];
    const notes: string[] = [];
    let hwm = String(ctx.highWaterMark.guardian_log ?? ctx.since?.toISOString() ?? new Date(Date.now() - 7 * 86400_000).toISOString());
    if (ctx.config.guardian_config_table) {
      const table = safeTable(ctx.config.guardian_config_table);
      const map = { ...GUARDIAN_CONFIG_MAP, ...(ctx.mappings.guardian_config ?? {}) };
      const rows: any[] = [];
      for (let offset = 0; offset < 50_000; offset += 1000) {
        const j = await ctx.http.json(`${base(ctx)}/api/now/table/${table}?sysparm_limit=1000&sysparm_offset=${offset}&sysparm_display_value=false&sysparm_exclude_reference_link=true`, { headers: await auth(ctx) });
        rows.push(...(j.result ?? []));
        if ((j.result ?? []).length < 1000) break;
      }
      guardrails.push(...guardianGuardrails(rows, map));
      checked.push('servicenow_guardian');
    } else {
      notes.push('Guardian skipped: set guardian_config_table to read Now Assist Guardian settings.');
    }
    if (ctx.config.guardian_log_table) {
      const table = safeTable(ctx.config.guardian_log_table);
      const map = { ...GUARDIAN_LOG_MAP, ...(ctx.mappings.guardian_log ?? {}) };
      const tsCol = safeTable(map.ts);
      const q = `${tsCol}>${snTime(new Date(hwm))}^ORDERBY${tsCol}`;
      for (let offset = 0; offset < 200_000; offset += 1000) {
        const j = await ctx.http.json(`${base(ctx)}/api/now/table/${table}?sysparm_query=${encodeURIComponent(q)}&sysparm_limit=1000&sysparm_offset=${offset}&sysparm_display_value=false&sysparm_exclude_reference_link=true`, { headers: await auth(ctx) });
        const batch = guardianEvents(j.result ?? [], map);
        events.push(...batch);
        for (const e of batch) if (e.ts > hwm) hwm = e.ts;
        if ((j.result ?? []).length < 1000) break;
      }
    }
    return { guardrails, events, checked, notes, highWaterMark: { ...ctx.highWaterMark, guardian_log: hwm } };
  },
  async act(ctx, req) {
    const h = { ...(await auth(ctx)), 'content-type': 'application/json' };
    if (['pause', 'resume', 'kill', 'retire'].includes(req.action_type) && req.agent.platform_agent_id) {
      const table = safeTable(ctx.config.agent_table ?? 'sn_aia_agent');
      await ctx.http.json(`${base(ctx)}/api/now/table/${table}/${encodeURIComponent(req.agent.platform_agent_id)}`, { method: 'PATCH', headers: h, body: JSON.stringify({ active: req.action_type === 'resume' }) });
      return { external_ref: req.agent.platform_agent_id, external_status: req.action_type === 'resume' ? 'active' : 'inactive' };
    }
    const table = req.params.ticket_type === 'incident' ? 'incident' : 'change_request';
    const j = await ctx.http.json(`${base(ctx)}/api/now/table/${table}`, { method: 'POST', headers: h, body: JSON.stringify({
      short_description: req.title.slice(0, 160), description: req.description, ...(ctx.config.change_assignment_group ? { assignment_group: ctx.config.change_assignment_group } : {}),
      ...(table === 'change_request' ? { type: 'normal' } : { urgency: '3', impact: '3' })
    }) });
    return { external_ref: j.result?.number, external_status: 'open', detail: j.result?.sys_id };
  }
};
export { DEFAULT_MAPPINGS as SERVICENOW_DEFAULT_MAPPINGS };
