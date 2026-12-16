import type { DiscoveredAgent, ShadowFinding } from '../../integrations/types.js';
import { summarize, type ShadowEvidence } from './detectors.js';

const MAX_SIGNALS = 100;
const MAX_SECRETS = 50;

export interface FindingInput {
  platform: string;
  id: string;
  name: string;
  description?: string;
  source: ShadowFinding['source'];
  kind: ShadowFinding['kind'];
  location: string;
  url?: string;
  creator?: string;
  environment?: string;
  evidence: ShadowEvidence;
}

/** One sentence a reviewer can read in the queue: what it uses and what is exposed. */
export function describeFinding(kind: ShadowFinding['kind'], s: ReturnType<typeof summarize>): string {
  const parts: string[] = [];
  const what = kind === 'repository' ? 'Code' : kind === 'compute' ? 'Cloud workload' : kind === 'ai_key' ? 'Stored AI key' : 'AI resource';
  if (s.frameworks.length) parts.push(`${what} built with ${s.frameworks.join(', ')}`);
  if (s.providers.length) parts.push(`${parts.length ? 'calling' : `${what} calling`} ${s.providers.join(', ')}`);
  if (!parts.length) parts.push(what);
  let out = parts.join(', ');
  if (s.mcp) out += '; uses MCP';
  if (s.models.length) out += `; models ${s.models.slice(0, 5).join(', ')}`;
  if (s.secret_count) out += `; ${s.secret_count} exposed key${s.secret_count === 1 ? '' : 's'}`;
  return `${out}. Not registered.`;
}

/** A DiscoveredAgent for the matcher, or null when the evidence does not show AI use. */
export function shadowFinding(i: FindingInput): DiscoveredAgent | null {
  const summary = summarize(i.evidence);
  if (!summary.is_ai) return null;
  const text = describeFinding(i.kind, summary);
  return {
    platform: i.platform,
    platform_agent_id: i.id,
    name: i.name,
    description: i.description ? `${i.description.slice(0, 500)}\n${text}` : text,
    creator: i.creator,
    environment: i.environment,
    endpoint: undefined,
    models: summary.models,
    tools: summary.mcp ? ['mcp'] : undefined,
    explicit_agent_id: i.evidence.explicit_agent_id,
    shadow: {
      source: i.source, kind: i.kind, location: i.location, url: i.url, summary,
      signals: i.evidence.signals.slice(0, MAX_SIGNALS),
      secrets: i.evidence.secrets.slice(0, MAX_SECRETS)
    }
  };
}
