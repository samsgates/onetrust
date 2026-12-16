const nfCache = new Map<string, Intl.NumberFormat>();
const nf = (opts: Intl.NumberFormatOptions) => {
  const key = JSON.stringify(opts);
  let f = nfCache.get(key);
  if (!f) { f = new Intl.NumberFormat(undefined, opts); nfCache.set(key, f); }
  return f;
};

function parseTs(v: string): Date {
  return new Date(v.includes('T') || v.endsWith('Z') ? v : v.replace(' ', 'T') + 'Z');
}

export function money(v: number | null | undefined, currency = 'USD', compact = false): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  if (compact && abs >= 1000) {
    const s = nf({ style: 'currency', currency, notation: 'compact', maximumFractionDigits: abs >= 1e6 ? 2 : 1 }).format(abs);
    return v < 0 ? `−${s}` : s;
  }
  const s = nf({ style: 'currency', currency, maximumFractionDigits: abs >= 100 ? 0 : 2 }).format(abs);
  return v < 0 ? `−${s}` : s;
}
export const signedMoney = (v: number | null | undefined, currency = 'USD') => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${money(v, currency)}`);
export function num(v: number | null | undefined, digits = 0): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return nf({ maximumFractionDigits: digits }).format(v);
}
export function compact(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return nf({ notation: 'compact', maximumFractionDigits: 1 }).format(v);
}
export function pct(v: number | null | undefined, digits = 0): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${(v * 100).toFixed(digits)}%`;
}
export function ms(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`;
}
export function date(v: string | null | undefined): string {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? v : d.toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' });
}
export function dateTime(v: string | null | undefined): string {
  if (!v) return '—';
  const d = parseTs(v);
  return Number.isNaN(d.getTime()) ? v : d.toLocaleString(undefined, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}
export function time(v: string | null | undefined): string {
  if (!v) return '—';
  const d = parseTs(v);
  return Number.isNaN(d.getTime()) ? v : d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
export function ago(v: string | null | undefined): string {
  if (!v) return '—';
  const t = parseTs(v).getTime();
  if (Number.isNaN(t)) return '—';
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}
export function monthLabel(period: string): string {
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
}
export function currentPeriod(offsetMonths = 0): string {
  const d = new Date();
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offsetMonths, 1));
  return x.toISOString().slice(0, 7);
}
export const titleCase = (s: string) => s.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

export const PLATFORM_LABELS: Record<string, string> = {
  servicenow: 'ServiceNow', salesforce: 'Salesforce', copilot_studio: 'Copilot Studio', microsoft: 'Microsoft 365', m365: 'Microsoft 365', azure_foundry: 'Azure AI Foundry',
  bedrock: 'AWS Bedrock', vertex: 'Google Vertex AI', databricks: 'Databricks', snowflake: 'Snowflake', sap: 'SAP', uipath: 'UiPath', custom: 'Custom code', openai: 'OpenAI', anthropic: 'Anthropic', workday: 'Workday', adobe: 'Adobe'
};
export const platformLabel = (p: string | null | undefined) => (p ? PLATFORM_LABELS[p] ?? titleCase(p) : '—');
export const CATEGORY_LABELS: Record<string, string> = { TASK: 'Task', CONV: 'Assistant', DATA: 'Data', GUARD: 'Guardrail', OBS: 'Observability', ROI: 'Value', GOV: 'Governance', ORCH: 'Orchestrator', CODE: 'Coding', META: 'Meta-agent', AUTO: 'Autonomous', MAS: 'Multi-agent system' };
export const categoryLabel = (c: string | null | undefined) => (c ? CATEGORY_LABELS[c] ?? titleCase(c) : '—');
