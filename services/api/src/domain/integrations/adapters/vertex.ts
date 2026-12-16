import type { Adapter, AdapterContext, DiscoveredAgent } from '../types.js';
import { googleAccessToken, sameOrigin, MAX_PAGES } from './cloud-auth.js';

/**
 * Google Cloud Vertex AI: Agent Engine deployments (reasoningEngines) and Conversational Agents
 * (Dialogflow CX agents built in Agent Builder), per project and location.
 * Credential: a service account key JSON with roles/aiplatform.viewer and roles/dialogflow.reader.
 */
const PROJECT = /^[a-z][a-z0-9-]{4,61}[a-z0-9]$/;
const LOCATION = /^(global|[a-z]+-[a-z]+\d+)$/;

function projects(ctx: AdapterContext): string[] {
  const list = String(ctx.config.project_ids ?? ctx.config.project_id ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const p of list) if (!PROJECT.test(p)) throw new Error(`Invalid Google Cloud project id '${p}'`);
  return [...new Set(list)].slice(0, 50);
}
function locations(ctx: AdapterContext): string[] {
  const list = String(ctx.config.locations ?? 'us-central1').split(',').map((s) => s.trim()).filter(Boolean);
  for (const l of list) if (!LOCATION.test(l)) throw new Error(`Invalid Google Cloud location '${l}'`);
  return [...new Set(list)].slice(0, 20);
}
const host = (service: 'aiplatform' | 'dialogflow', location: string) => (location === 'global' ? `https://${service}.googleapis.com` : `https://${location}-${service}.googleapis.com`);
const flag = (v: unknown, dflt: boolean) => (v === undefined || v === '' ? dflt : v === true || v === 'true');
const lastSegment = (name: string) => String(name ?? '').split('/').pop() ?? '';

async function headers(ctx: AdapterContext) {
  return { authorization: `Bearer ${await googleAccessToken(ctx.http, await ctx.credential())}` };
}

async function list(ctx: AdapterContext, url: string, field: string, each: (item: any) => void) {
  const origin = new URL(url).origin;
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const u = new URL(url);
    u.searchParams.set('pageSize', '100');
    if (pageToken) u.searchParams.set('pageToken', pageToken);
    const j: any = await ctx.http.json(sameOrigin(u.toString(), origin)!, { headers: await headers(ctx) });
    for (const item of j[field] ?? []) each(item);
    pageToken = j.nextPageToken || undefined;
    if (!pageToken) break;
  }
}

export const vertex: Adapter = {
  kind: 'vertex_agent_builder', title: 'Google Vertex AI Agent Engine and Agent Builder', vendor: 'Google Cloud', category: 'agent_platform', maturity: 'preview',
  functions: ['discover'],
  scopes: { read: ['aiplatform.reasoningEngines.list', 'dialogflow.agents.list'], act: [] },
  configFields: [
    { key: 'project_ids', label: 'Project ids (comma separated)', required: true, example: 'acme-ai-prod' },
    { key: 'locations', label: 'Locations (comma separated)', required: false, example: 'us-central1,europe-west4' },
    { key: 'include_conversational_agents', label: 'Include Agent Builder conversational agents (true/false)', required: false, example: 'true' }
  ],
  async test(ctx) {
    const [p] = projects(ctx);
    if (!p) throw new Error('Configure at least one project id');
    const [l] = locations(ctx);
    await ctx.http.json(`${host('aiplatform', l)}/v1/projects/${p}/locations/${l}/reasoningEngines?pageSize=1`, { headers: await headers(ctx) });
    return { ok: true, detail: `Listed Agent Engine in ${p}/${l}` };
  },
  async discover(ctx) {
    const out: DiscoveredAgent[] = [];
    const conversational = flag(ctx.config.include_conversational_agents, true);
    for (const p of projects(ctx)) {
      for (const l of locations(ctx)) {
        await list(ctx, `${host('aiplatform', l)}/v1/projects/${p}/locations/${l}/reasoningEngines`, 'reasoningEngines', (r) => out.push({
          platform: 'vertex', platform_agent_id: r.name, name: r.displayName || lastSegment(r.name), description: r.description ?? '', environment: `gcp:${p}`, status: 'active',
          identity_id: r.spec?.serviceAccount || undefined,
          raw: { kind: 'agent_engine', location: l, create_time: r.createTime, update_time: r.updateTime, framework: r.spec?.agentFramework ?? null }
        }));
        if (conversational) {
          await list(ctx, `${host('dialogflow', l)}/v3/projects/${p}/locations/${l}/agents`, 'agents', (a) => out.push({
            platform: 'vertex', platform_agent_id: a.name, name: a.displayName || lastSegment(a.name), description: a.description ?? '', environment: `gcp:${p}`, status: 'active',
            raw: { kind: 'conversational_agent', location: l, language: a.defaultLanguageCode, time_zone: a.timeZone }
          }));
        }
      }
    }
    return out;
  }
};
