import type { CostRow } from '../cost/service.js';

export type ConnectorFunction = 'discover' | 'telemetry' | 'cost' | 'evidence' | 'act';

export interface DiscoveredAgent {
  platform: string;
  platform_agent_id: string;
  name: string;
  description?: string;
  identity_id?: string;
  endpoint?: string;
  creator?: string;          // UPN or email of the creator, used to suggest an owner (FR-DSC-04)
  environment?: string;
  models?: string[];
  tools?: string[];
  status?: string;
  explicit_agent_id?: string; // registry id found in the platform record (tag or metadata)
  raw?: Record<string, unknown>;
}

export interface EvidenceRecord {
  system: string; object: string; record_id: string; event_type: string; ts: string;
  fields: Record<string, unknown>; outcome_ref?: string; agent_hint?: string;
}

export interface ActRequest {
  action_type: string;           // pause | resume | restrict | revoke_identity | retire | kill | itsm_ticket | model_route ...
  agent: { agent_id: string; name: string; platform_agent_id?: string; identity_id?: string };
  title: string;
  description: string;
  params: Record<string, unknown>;
}
export interface ActResult { external_ref?: string; external_status: string; detail?: string }

export interface AdapterContext {
  config: Record<string, any>;
  credential(): Promise<Record<string, string>>;
  http: HttpClient;
  since?: Date;
  highWaterMark: Record<string, unknown>;
  mappings: Record<string, any>;  // field mappings by object (FR-INT-04)
}

export interface HttpClient {
  json<T = any>(url: string, init?: RequestInit & { retries?: number }): Promise<T>;
  text(url: string, init?: RequestInit): Promise<string>;
}

export interface Adapter {
  kind: string;
  title: string;
  vendor: string;
  category: 'agent_platform' | 'itsm' | 'identity' | 'cost' | 'model_provider' | 'telemetry' | 'crm' | 'erp' | 'hr' | 'code' | 'chat';
  /** ga: implemented and tested against documented APIs; preview: implemented, limited field coverage; planned: catalogue entry only. */
  maturity: 'ga' | 'preview' | 'planned';
  functions: ConnectorFunction[];
  scopes: { read: string[]; act: string[] };
  configFields: { key: string; label: string; required: boolean; example?: string }[];
  test?(ctx: AdapterContext): Promise<{ ok: boolean; detail: string }>;
  discover?(ctx: AdapterContext): Promise<DiscoveredAgent[]>;
  cost?(ctx: AdapterContext): Promise<CostRow[]>;
  evidence?(ctx: AdapterContext, object: string): Promise<{ records: EvidenceRecord[]; highWaterMark: Record<string, unknown> }>;
  act?(ctx: AdapterContext, req: ActRequest): Promise<ActResult>;
}

/** Apply a no-code field mapping: {"record_id":"number","ts":"resolved_at","event_type":{"const":"resolved"},"fields.x":"y"}. */
export function applyMapping(row: Record<string, any>, mapping: Record<string, any>, defaults: Partial<EvidenceRecord>): EvidenceRecord {
  const get = (path: string) => path.split('.').reduce((o: any, k) => (o == null ? undefined : (typeof o[k] === 'object' && o[k] && 'value' in o[k] ? o[k].value : o[k])), row);
  const out: any = { ...defaults, fields: {} };
  for (const [target, src] of Object.entries(mapping)) {
    const v = typeof src === 'object' && src && 'const' in src ? src.const : get(String(src));
    if (target.startsWith('fields.')) out.fields[target.slice(7)] = v; else out[target] = v;
  }
  if (out.ts) out.ts = new Date(String(out.ts).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(out.ts)) ? '' : 'Z')).toISOString();
  out.record_id = String(out.record_id ?? '');
  return out as EvidenceRecord;
}
