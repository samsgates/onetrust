import { parse } from 'yaml';

function isPlainObject(v: unknown): v is Record<string, any> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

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
  if (!isPlainObject(doc)) throw new Error('Manifest is empty');
  if (doc.apiVersion !== apiVersion) throw new Error(`apiVersion must be ${apiVersion}`);
  if (doc.kind !== 'Agent') throw new Error('kind must be Agent');
  if (!isPlainObject(doc.metadata) || !nonEmptyString(doc.metadata.name)) throw new Error('metadata.name is required');
  const name = doc.metadata.name.trim();
  const slug = nonEmptyString(doc.metadata.slug) ? doc.metadata.slug.trim() : undefined;
  const spec = doc.spec === undefined ? {} : doc.spec;
  if (!isPlainObject(spec)) throw new Error('spec must be a YAML mapping');
  if (!nonEmptyString(spec.category) || !nonEmptyString(spec.platform)) throw new Error('spec.category and spec.platform are required');
  return { ...spec, name, ...(slug ? { slug } : {}), intake_channel: 'developer_registration' };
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
  if (!isPlainObject(doc)) throw new Error('Manifest is empty');
  if (doc.apiVersion !== apiVersion) throw new Error(`apiVersion must be ${apiVersion}`);
  if (doc.kind !== 'McpServer') throw new Error('kind must be McpServer');
  if (!isPlainObject(doc.metadata) || !nonEmptyString(doc.metadata.name)) throw new Error('metadata.name is required');
  const name = doc.metadata.name.trim();
  const slug = nonEmptyString(doc.metadata.slug) ? doc.metadata.slug.trim() : undefined;
  const spec = doc.spec === undefined ? {} : doc.spec;
  if (!isPlainObject(spec)) throw new Error('spec must be a YAML mapping');
  if (spec.tools !== undefined && !Array.isArray(spec.tools)) throw new Error('spec.tools must be a list');
  const tools = (spec.tools ?? []).map((t: unknown) => (typeof t === 'string' ? { name: t } : t));
  for (const t of tools) {
    if (!isPlainObject(t) || !nonEmptyString(t.name)) throw new Error('every spec.tools entry needs a non-empty string name');
  }
  return { ...spec, name, ...(slug ? { slug } : {}), tools };
}
