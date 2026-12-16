import type { CostRow } from '../cost/service.js';
import type { EvidenceSummary, ExposedSecret, ShadowSignal } from '../discovery/shadow/detectors.js';

export type ConnectorFunction = 'discover' | 'telemetry' | 'cost' | 'evidence' | 'act' | 'evaluations';

/** An evaluation result read from an external tool (TEL-09), keyed by its id in that tool. */
export interface ExternalEvaluation {
  external_id: string; trace_id: string; span_id?: string | null; name: string; label?: string | null; score?: number | null;
  explanation?: string | null; annotator_kind?: string; created_at?: string; metadata?: Record<string, unknown>;
}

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
  /**
   * Set by the shadow AI scanners (code repositories and cloud accounts). An unmatched shadow finding
   * goes to the review queue instead of being registered straight away, because it is evidence of AI
   * use rather than an agent record from an agent platform.
   */
  shadow?: ShadowFinding;
}

export interface ShadowFinding {
  source: 'code' | 'cloud';
  /** repository: code that calls models; compute: a function or service holding AI keys or calling model endpoints;
   *  ai_resource: a model endpoint or AI account; ai_key: an AI key stored in a secret store or key service. */
  kind: 'repository' | 'compute' | 'ai_resource' | 'ai_key';
  location: string;
  url?: string;
  summary: EvidenceSummary;
  signals: ShadowSignal[];
  secrets: ExposedSecret[];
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
  category: 'agent_platform' | 'itsm' | 'identity' | 'cost' | 'model_provider' | 'telemetry' | 'crm' | 'erp' | 'hr' | 'code' | 'cloud' | 'chat';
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
  /** TEL-09: evaluation results and annotations recorded in an external tool since the high-water mark. */
  evaluations?(ctx: AdapterContext): Promise<{ records: ExternalEvaluation[]; highWaterMark: Record<string, unknown> }>;
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Apply a no-code field mapping: {"record_id":"number","ts":"resolved_at","event_type":{"const":"resolved"},"fields.x":"y"}. */
export function applyMapping(row: Record<string, any>, mapping: Record<string, any>, defaults: Partial<EvidenceRecord>): EvidenceRecord {
  const get = (path: string) => path.split('.').reduce((o: any, k) => {
    if (o == null || UNSAFE_KEYS.has(k) || !Object.hasOwn(o, k)) return undefined;
    const val = o[k];
    return typeof val === 'object' && val && Object.hasOwn(val, 'value') ? val.value : val;
  }, row);
  const out: any = { ...defaults, fields: {} };
  for (const [target, src] of Object.entries(mapping)) {
    if (UNSAFE_KEYS.has(target)) continue;
    const v = typeof src === 'object' && src && 'const' in src ? src.const : get(String(src));
    if (target.startsWith('fields.')) {
      const fk = target.slice(7);
      if (!UNSAFE_KEYS.has(fk)) out.fields[fk] = v;
    } else {
      out[target] = v;
    }
  }
  if (out.ts) {
    const raw = String(out.ts).trim();
    const d = new Date(raw.replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? '' : 'Z'));
    out.ts = Number.isNaN(d.getTime()) ? 'Invalid Date' : d.toISOString();
  }
  out.record_id = String(out.record_id ?? '');
  return out as EvidenceRecord;
}
