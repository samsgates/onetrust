import type { Adapter, AdapterContext, DiscoveredAgent } from '../types.js';
import { awsCredentials, awsRegion, signAwsRequest, MAX_PAGES } from './cloud-auth.js';

/**
 * Amazon Bedrock: Bedrock Agents (bedrock-agent ListAgents) and AgentCore Runtime agents
 * (bedrock-agentcore-control ListAgentRuntimes), across one or more regions.
 * Credential: JSON {"access_key_id","secret_access_key","session_token"?} for an IAM principal with read-only access.
 */
function regions(ctx: AdapterContext): string[] {
  const raw = ctx.config.regions ?? ctx.config.region ?? 'us-east-1';
  const list = (Array.isArray(raw) ? raw : String(raw).split(',')).map((r) => String(r).trim()).filter(Boolean);
  return [...new Set(list.map(awsRegion))].slice(0, 30);
}
const includes = (ctx: AdapterContext, what: 'agents' | 'agentcore') => {
  const v = ctx.config[`include_${what}`];
  return v === undefined || v === '' || v === true || v === 'true';
};

async function call(ctx: AdapterContext, region: string, host: string, service: string, path: string, body?: unknown) {
  const creds = awsCredentials(await ctx.credential());
  const url = `https://${host}.${region}.amazonaws.com${path}`;
  const payload = body === undefined ? '' : JSON.stringify(body);
  const headers = signAwsRequest({ method: 'POST', url, body: payload, headers: { 'content-type': 'application/json' } }, creds, region, service);
  delete headers.host; // fetch sets it
  return ctx.http.json(url, { method: 'POST', headers, body: payload });
}

export const bedrock: Adapter = {
  kind: 'bedrock_agentcore', title: 'Amazon Bedrock Agents and AgentCore', vendor: 'Amazon Web Services', category: 'agent_platform', maturity: 'preview',
  functions: ['discover'],
  scopes: { read: ['bedrock:ListAgents', 'bedrock-agentcore:ListAgentRuntimes'], act: [] },
  configFields: [
    { key: 'regions', label: 'AWS regions (comma separated)', required: true, example: 'us-east-1,eu-west-1' },
    { key: 'account_id', label: 'AWS account id (shown on discovered agents)', required: false, example: '123456789012' },
    { key: 'include_agentcore', label: 'Include AgentCore runtimes (true/false)', required: false, example: 'true' }
  ],
  async test(ctx) {
    const [region] = regions(ctx);
    await call(ctx, region, 'bedrock-agent', 'bedrock', '/agents/', { maxResults: 1 });
    return { ok: true, detail: `Signed request to Bedrock Agents in ${region} succeeded` };
  },
  async discover(ctx) {
    const out: DiscoveredAgent[] = [];
    const env = ctx.config.account_id ? `aws:${ctx.config.account_id}` : undefined;
    for (const region of regions(ctx)) {
      if (includes(ctx, 'agents')) {
        let nextToken: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          const j: any = await call(ctx, region, 'bedrock-agent', 'bedrock', '/agents/', { maxResults: 100, ...(nextToken ? { nextToken } : {}) });
          for (const a of j.agentSummaries ?? []) {
            out.push({ platform: 'bedrock', platform_agent_id: `${region}/${a.agentId}`, name: a.agentName, description: a.description ?? '', environment: env,
              status: a.agentStatus === 'PREPARED' ? 'active' : String(a.agentStatus ?? '').toLowerCase() || undefined,
              raw: { region, agent_id: a.agentId, latest_version: a.latestAgentVersion, guardrail: a.guardrailConfiguration ?? null, updated_at: a.updatedAt, kind: 'bedrock_agent' } });
          }
          nextToken = j.nextToken || undefined;
          if (!nextToken) break;
        }
      }
      if (includes(ctx, 'agentcore')) {
        let nextToken: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          const qs = new URLSearchParams({ maxResults: '100', ...(nextToken ? { nextToken } : {}) });
          const j: any = await call(ctx, region, 'bedrock-agentcore-control', 'bedrock-agentcore', `/runtimes/?${qs}`);
          for (const r of j.agentRuntimes ?? []) {
            out.push({ platform: 'bedrock', platform_agent_id: r.agentRuntimeArn ?? `${region}/${r.agentRuntimeId}`, identity_id: r.agentRuntimeArn, name: r.agentRuntimeName, description: r.description ?? '',
              environment: env, status: r.status === 'READY' ? 'active' : String(r.status ?? '').toLowerCase() || undefined,
              raw: { region, runtime_id: r.agentRuntimeId, version: r.agentRuntimeVersion, updated_at: r.lastUpdatedAt, kind: 'agentcore_runtime' } });
          }
          nextToken = j.nextToken || undefined;
          if (!nextToken) break;
        }
      }
    }
    return out;
  }
};
