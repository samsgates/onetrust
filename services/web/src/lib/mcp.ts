// MCP registry helpers shared by the console screens (kept pure so they are unit-tested).

export const MCP_STATES = ['Discovered', 'Intake', 'Approved', 'Restricted', 'Suspended', 'Rejected', 'Retired'] as const;
export type McpState = (typeof MCP_STATES)[number];

export interface McpAction { to: McpState | 'submit'; label: string; danger?: boolean; needsApprover?: boolean; confirm?: string }

/** Lifecycle actions offered for a server in a given state (mirrors the control plane's rules). */
export function mcpActions(status: string): McpAction[] {
  const out: McpAction[] = [];
  if (status === 'Discovered' || status === 'Rejected') out.push({ to: 'submit', label: 'Submit for approval' });
  if (status === 'Approved') {
    out.push({ to: 'Restricted', label: 'Restrict to read-only', needsApprover: true });
    out.push({ to: 'Suspended', label: 'Suspend', danger: true, needsApprover: true, confirm: 'Every call to this server stops at the next gateway refresh (within a minute).' });
  }
  if (status === 'Restricted') {
    out.push({ to: 'Approved', label: 'Lift restriction', needsApprover: true });
    out.push({ to: 'Suspended', label: 'Suspend', danger: true, needsApprover: true, confirm: 'Every call to this server stops at the next gateway refresh (within a minute).' });
  }
  if (status === 'Suspended') out.push({ to: 'Approved', label: 'Reinstate', needsApprover: true });
  if (status !== 'Retired') out.push({ to: 'Retired', label: 'Retire', danger: true, confirm: 'The server leaves the gateway bundle and cannot be changed afterwards.' });
  return out;
}

/** Whether the gateway lets calls through to a server in this state. */
export const callable = (status: string) => status === 'Approved' || status === 'Restricted';

/** One-line plain-language explanation of a server's state. */
export function statusSentence(s: { status: string; tools_pending?: number; tools_changed?: number; unlisted_tools?: string }): string {
  switch (s.status) {
    case 'Discovered': return 'Registered but not yet submitted. Agents cannot call it through the gateway.';
    case 'Intake': return 'Waiting for approval. Agents cannot call it until it is approved.';
    case 'Rejected': return 'Approval was refused. Change it and submit again, or retire it.';
    case 'Suspended': return 'Suspended: the gateway refuses every call to this server.';
    case 'Retired': return 'Retired.';
    case 'Restricted': return 'Restricted: agents may call approved read-only tools only.';
  }
  const pending = (s.tools_pending ?? 0) + (s.tools_changed ?? 0);
  return pending > 0
    ? `Approved. ${pending} tool${pending === 1 ? '' : 's'} wait${pending === 1 ? 's' : ''} for review and cannot be called yet.`
    : `Approved. Agents may call its approved tools${s.unlisted_tools === 'allow' ? ', and tools not in the catalogue' : ''}.`;
}

export const SOURCE_LABELS: Record<string, string> = { gateway: 'Gateway traffic', telemetry: 'Agent telemetry', agent_declaration: 'Agent declaration', manifest: 'Manifest' };

/** Tone for a catalogue tool status. */
export const toolTone = (status: string): 'pos' | 'warn' | 'neg' | undefined => (status === 'Approved' ? 'pos' : status === 'Pending' ? 'warn' : status === 'Blocked' ? 'neg' : undefined);
