import { parse } from 'yaml';

/**
 * Agent manifest, kept next to the agent's code:
 *
 *   apiVersion: <brand>/v1
 *   kind: Agent
 *   metadata: { name: L1 support resolver, slug: l1-support-resolver }
 *   spec: { category: TASK, platform: servicenow, purpose: ..., autonomy_level: 2, tools: [...], models: [...], data_classes: [...] }
 *
 * Multi-agent systems (category MAS) can also declare their sub-agents and limits; members
 * must already be registered (apply their manifests first):
 *
 *   spec: { category: MAS, ..., members: [{ agent_id: web-researcher, role: researcher }], delegation: { max_depth: 2, max_fan_out: 4 } }
 */
export function parseManifest(text: string, apiVersion: string): Record<string, unknown> {
  const doc = parse(text);
  if (!doc || typeof doc !== 'object') throw new Error('Manifest is empty');
  if (doc.apiVersion !== apiVersion) throw new Error(`apiVersion must be ${apiVersion}`);
  if (doc.kind !== 'Agent') throw new Error('kind must be Agent');
  const name = doc.metadata?.name;
  if (!name) throw new Error('metadata.name is required');
  const spec = doc.spec ?? {};
  if (!spec.category || !spec.platform) throw new Error('spec.category and spec.platform are required');
  return { name, ...(doc.metadata.slug ? { slug: doc.metadata.slug } : {}), ...spec, intake_channel: 'developer_registration' };
}

/**
 * MCP server manifest, kept next to the server's code or in a platform repo:
 *
 *   apiVersion: <brand>/v1
 *   kind: McpServer
 *   metadata: { name: GitHub, slug: github }
 *   spec: { endpoint_url: https://mcp.example.com/github, source: vendor, risk_tier: 2, owner_id: <uuid>,
 *           tools: [{ name: search_issues }, { name: create_issue, operation: write, requires_approval: true }] }
 *
 * Tools may also be listed by name alone. The gateway path is /mcp/<slug>.
 */
export function parseMcpManifest(text: string, apiVersion: string): Record<string, any> {
  const doc = parse(text);
  if (!doc || typeof doc !== 'object') throw new Error('Manifest is empty');
  if (doc.apiVersion !== apiVersion) throw new Error(`apiVersion must be ${apiVersion}`);
  if (doc.kind !== 'McpServer') throw new Error('kind must be McpServer');
  const name = doc.metadata?.name;
  if (!name) throw new Error('metadata.name is required');
  const spec = doc.spec ?? {};
  const tools = Array.isArray(spec.tools) ? spec.tools.map((t: unknown) => (typeof t === 'string' ? { name: t } : t)) : [];
  for (const t of tools) if (!t || typeof t !== 'object' || !(t as any).name) throw new Error('every spec.tools entry needs a name');
  return { name, ...(doc.metadata.slug ? { slug: doc.metadata.slug } : {}), ...spec, tools };
}
