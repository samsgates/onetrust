/** Labels and wording for shadow AI findings (code and cloud scanners). */

export const FINDING_KIND_LABELS: Record<string, string> = {
  repository: 'Code repository',
  compute: 'Cloud workload',
  ai_resource: 'AI resource',
  ai_key: 'Stored AI key',
};

export const SECRET_STATUS_LABELS: Record<string, string> = {
  open: 'Open',
  revoked: 'Revoked',
  false_positive: 'False positive',
  accepted_risk: 'Risk accepted',
};

export const SCANNER_KINDS = ['github', 'gitlab', 'aws_scan', 'azure_scan', 'gcp_scan'];

export function findingWhere(m: { platform: string; payload?: any }): string {
  const kind = FINDING_KIND_LABELS[m.payload?.shadow?.kind] ?? 'Finding';
  const where: Record<string, string> = { github: 'GitHub', gitlab: 'GitLab', aws: 'AWS', azure: 'Azure', gcp: 'Google Cloud' };
  return `${kind} · ${where[m.platform] ?? m.platform}`;
}

/** What the finding uses, in a few words: "LangGraph on Anthropic, OpenAI". */
export function findingUses(summary: any): string {
  if (!summary) return '—';
  const fw: string[] = summary.frameworks ?? [];
  const prov: string[] = summary.providers ?? [];
  const parts = [fw.length ? fw.join(', ') : '', prov.length ? `${fw.length ? 'on ' : ''}${prov.join(', ')}` : ''].filter(Boolean);
  let out = parts.join(' ') || '—';
  if (summary.mcp) out += ' · MCP';
  return out;
}

export const maskedKey = (s: { last4: string }) => `••••${s.last4}`;

/** Signals grouped by kind for the detail view. */
export function groupSignals(signals: { kind: string; value: string; provider?: string; location: string }[]) {
  const label: Record<string, string> = {
    agent_framework: 'Agent frameworks', model_sdk: 'Model SDKs', mcp: 'MCP', model_endpoint: 'Model endpoints', model_name: 'Models',
    key_reference: 'AI key settings', ai_resource: 'AI resources', manifest: 'Manifests',
  };
  const out = new Map<string, { value: string; provider?: string; location: string }[]>();
  for (const s of signals ?? []) {
    const k = label[s.kind] ?? s.kind;
    if (!out.has(k)) out.set(k, []);
    out.get(k)!.push(s);
  }
  return [...out.entries()].map(([group, items]) => ({ group, items }));
}
