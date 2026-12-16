import type { Adapter, AdapterContext, VendorGuardrail, VendorGuardrailEvent } from '../types.js';
import { clientCredentialsToken } from '../http.js';

/**
 * Microsoft: Entra Agent ID identities (Graph), Copilot Studio agents (Dataverse bots table).
 * Act: disable the agent identity (servicePrincipal.accountEnabled=false) and deactivate the bot.
 * Guardrails: Microsoft Purview protection scopes for each agent's app id (DLP on prompts and
 * responses), Defender for Cloud AI threat protection per subscription, and the DLP and Defender
 * alerts that name a known agent (Graph alerts_v2).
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
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const csv = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : String(v ?? '').split(',')).map((x) => x.trim()).filter(Boolean);

async function arm(ctx: AdapterContext) {
  const c = await ctx.credential();
  const t = await clientCredentialsToken(`https://login.microsoftonline.com/${tenantIdSegment(ctx)}/oauth2/v2.0/token`, c.client_id, c.client_secret, 'https://management.azure.com/.default');
  return { authorization: `Bearer ${t}`, 'content-type': 'application/json' };
}

/**
 * Purview protection scopes say, per app and activity, whether Purview evaluates content inline
 * (before the prompt or response goes through, so DLP can block it) or offline (audit after the fact).
 * Scopes are computed for one representative user, because Purview policies are scoped to users.
 */
export function purviewGuardrails(scopes: any[], appIds: Set<string>): VendorGuardrail[] {
  const byApp = new Map<string, { inline: string[]; offline: string[]; block: boolean; raw: any[] }>();
  for (const s of scopes ?? []) {
    const activities = csv(s.activities).filter((a) => /text|file/i.test(a));
    if (!activities.length) continue;
    const inline = s.executionMode === 'evaluateInline';
    const block = (s.policyActions ?? []).some((a: any) => a?.restrictionAction === 'block');
    for (const loc of s.locations ?? []) {
      const app = String(loc?.value ?? '');
      if (!appIds.has(app)) continue;
      const cur = byApp.get(app) ?? { inline: [], offline: [], block: false, raw: [] };
      (inline ? cur.inline : cur.offline).push(...activities);
      cur.block ||= block;
      cur.raw.push(s);
      byApp.set(app, cur);
    }
  }
  return [...byApp.entries()].map(([app, v]) => ({
    provider: 'microsoft_purview', external_id: `protection-scope:${app}`,
    name: v.inline.length ? `Purview DLP, inline (${[...new Set(v.inline)].join(', ')})` : `Purview DLP, audit only (${[...new Set(v.offline)].join(', ')})`,
    controls: ['pii', 'secrets', 'audit_logging'],
    // Inline evaluation lets Purview stop the prompt or response before it is sent; offline only records it.
    enforcement: v.inline.length || v.block ? 'block' : 'audit',
    applies_to: { platform_agent_ids: [app] }, raw: { scopes: v.raw }
  }));
}

/** Pick the agent an alert is about: the first evidence id that matches a known platform or identity id. */
function alertHint(alert: any, known: Set<string>): string | null {
  const ids: string[] = [];
  for (const e of alert.evidence ?? []) for (const k of ['appId', 'objectId', 'resourceId', 'resourceName', 'applicationId']) if (e?.[k]) ids.push(String(e[k]));
  for (const id of ids) if (known.has(id)) return id;
  for (const id of ids) { const tail = id.split('/').pop() ?? ''; if (known.has(tail)) return tail; }
  return null;
}

export function alertEvents(alerts: any[], known: Set<string>): VendorGuardrailEvent[] {
  const out: VendorGuardrailEvent[] = [];
  for (const a of alerts ?? []) {
    const dlp = a.serviceSource === 'microsoftDataLossPrevention';
    const text = `${a.title ?? ''} ${a.description ?? ''} ${a.category ?? ''}`;
    // Defender for Cloud raises many alert kinds; keep the AI workload ones.
    if (!dlp && !/\bAI\b|jailbreak|prompt|LLM|model/i.test(text)) continue;
    const hint = alertHint(a, known);
    if (!hint) continue;
    out.push({
      provider: dlp ? 'microsoft_purview' : 'microsoft_defender', external_id: String(a.id), agent_hint: hint,
      control: dlp ? 'pii' : /jailbreak|prompt injection/i.test(text) ? 'prompt_injection' : /harm|offens|content/i.test(text) ? 'content_safety' : null,
      action: 'flagged', severity: a.severity ?? null, title: String(a.title ?? '').slice(0, 500), ts: a.createdDateTime,
      raw: { id: a.id, serviceSource: a.serviceSource, detectorId: a.detectorId, status: a.status, alertWebUrl: a.alertWebUrl }
    });
  }
  return out;
}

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
  functions: ['discover', 'act', 'guardrails'],
  scopes: { read: ['Application.Read.All', 'Directory.Read.All', 'Dataverse: bot (read)', 'ProtectionScopes.Compute.All', 'SecurityAlert.Read.All', 'Azure: Microsoft.Security/pricings/read'], act: ['Application.ReadWrite.All', 'Dataverse: bot (write)'] },
  configFields: [{ key: 'entra_tenant_id', label: 'Entra tenant id', required: true }, { key: 'dataverse_url', label: 'Dataverse environment URL', required: false, example: 'https://org.crm.dynamics.com' },
    { key: 'identity_filter', label: 'Graph filter for agent identities', required: false, example: "tags/any(t:t eq 'AgentIdentity')" },
    { key: 'purview_scope_user', label: 'User whose Purview protection scopes to read', required: false, example: 'ai-governance@contoso.com' },
    { key: 'defender_subscription_ids', label: 'Azure subscriptions with AI workloads (comma-separated)', required: false },
    { key: 'defender_platforms', label: 'Agent platforms Defender for Cloud protects', required: false, example: 'azure_foundry' }],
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
  async guardrails(ctx, agents) {
    const guardrails: VendorGuardrail[] = [];
    const events: VendorGuardrailEvent[] = [];
    const checked: string[] = [];
    const notes: string[] = [];
    const appIds = new Set(agents.filter((a) => a.platform === 'entra' && GUID.test(a.platform_agent_id)).map((a) => a.platform_agent_id));
    const known = new Set(agents.flatMap((a) => [a.platform_agent_id, a.identity_id ?? ''].filter(Boolean)));
    // Purview: protection scopes for every linked Entra agent app, 50 apps per request.
    if (ctx.config.purview_scope_user) {
      const h = await graph(ctx);
      let user = String(ctx.config.purview_scope_user).trim();
      if (!GUID.test(user)) user = (await ctx.http.json(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}?$select=id`, { headers: h })).id;
      const apps = [...appIds];
      const scopes: any[] = [];
      for (let i = 0; i < apps.length; i += 50) {
        const j: any = await ctx.http.json(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(user)}/dataSecurityAndGovernance/protectionScopes/compute`, {
          method: 'POST', headers: h,
          body: JSON.stringify({ activities: 'uploadText,downloadText', locations: apps.slice(i, i + 50).map((value) => ({ '@odata.type': 'microsoft.graph.policyLocationApplication', value })) })
        });
        scopes.push(...(j.value ?? []));
      }
      guardrails.push(...purviewGuardrails(scopes, appIds));
      checked.push('microsoft_purview');
      if (!apps.length) notes.push('No Entra agent identities are linked yet; run discovery first.');
    } else {
      notes.push('Purview skipped: set purview_scope_user to read protection scopes.');
    }
    // Defender for Cloud: AI threat protection plan per subscription. It detects and alerts; it does not block.
    const subs = csv(ctx.config.defender_subscription_ids);
    if (subs.length) {
      const h = await arm(ctx);
      const platforms = csv(ctx.config.defender_platforms ?? 'azure_foundry');
      for (const sub of subs) {
        if (!GUID.test(sub)) throw new Error(`Invalid Azure subscription id '${sub}'`);
        const p: any = await ctx.http.json(`https://management.azure.com/subscriptions/${sub}/providers/Microsoft.Security/pricings/AI?api-version=2024-01-01`, { headers: h });
        guardrails.push({
          provider: 'microsoft_defender', external_id: `ai-threat-protection:${sub}`, name: `Defender for Cloud AI threat protection (subscription ${sub.slice(0, 8)}…)`,
          controls: ['prompt_injection', 'content_safety'], enforcement: 'detect', applies_to: { platforms }, enabled: p?.properties?.pricingTier === 'Standard',
          raw: { subscription_id: sub, pricingTier: p?.properties?.pricingTier, enablementTime: p?.properties?.enablementTime }
        });
      }
      checked.push('microsoft_defender');
    }
    // Results: DLP and Defender for Cloud alerts since the high-water mark that name a known agent.
    let hwm = String(ctx.highWaterMark.alerts ?? ctx.since?.toISOString() ?? new Date(Date.now() - 7 * 86400_000).toISOString());
    if (known.size && (ctx.config.purview_scope_user || subs.length)) {
      const h = await graph(ctx);
      const filter = `(serviceSource eq 'microsoftDataLossPrevention' or serviceSource eq 'microsoftDefenderForCloud') and createdDateTime gt ${new Date(hwm).toISOString()}`;
      let url: string | undefined = `https://graph.microsoft.com/v1.0/security/alerts_v2?$filter=${encodeURIComponent(filter)}&$top=500`;
      for (let page = 0; url && page < MAX_PAGES; page++) {
        const j: any = await ctx.http.json(url, { headers: h });
        events.push(...alertEvents(j.value ?? [], known));
        for (const a of j.value ?? []) if (a.createdDateTime && a.createdDateTime > hwm) hwm = a.createdDateTime;
        url = sameOriginNext(j['@odata.nextLink'], 'https://graph.microsoft.com');
      }
    }
    return { guardrails, events, checked, notes, highWaterMark: { ...ctx.highWaterMark, alerts: hwm } };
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
