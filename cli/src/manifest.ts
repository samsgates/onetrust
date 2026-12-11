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
