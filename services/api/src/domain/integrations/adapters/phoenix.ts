import { badRequest } from '../../../lib/errors.js';
import type { Adapter, AdapterContext, ExternalEvaluation } from '../types.js';

/**
 * Arize Phoenix evaluations import (TEL-09). Reads span annotations (LLM, code and human
 * evaluations) from the customer's own Phoenix, self-hosted or Phoenix Cloud, through its REST
 * API, and stores them as OneTrust annotations on the same traces. Phoenix is licensed under the
 * Elastic License 2.0, so OneTrust connects to a Phoenix the customer runs and never bundles it.
 *
 * Agents must export the same traces to both (for example through an OpenTelemetry Collector
 * with two exporters) so the trace ids match. Each run rescans the lookback window, because
 * evaluations are often logged hours after the spans; imports are idempotent.
 */

const MAX_SPANS = 10_000;
const ID_CHUNK = 100;

function baseUrl(ctx: AdapterContext): string {
  const raw = String(ctx.config.base_url ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(raw)) throw badRequest('base_url must be the Phoenix URL, e.g. https://app.phoenix.arize.com/s/your-space or https://phoenix.example.com');
  return raw;
}

async function headers(ctx: AdapterContext): Promise<Record<string, string>> {
  if (ctx.config.auth === 'none') return {};
  const c = await ctx.credential();
  const key = c.api_key ?? c.token;
  if (!key) throw badRequest('The credential must hold the Phoenix API key (token or api_key)');
  return { authorization: `Bearer ${key}` };
}

const project = (ctx: AdapterContext) => {
  const p = String(ctx.config.project ?? '').trim();
  if (!p || /[/?#]/.test(p)) throw badRequest('project must be the Phoenix project name or id (no /, ? or #)');
  return encodeURIComponent(p);
};

export const phoenix: Adapter = {
  kind: 'phoenix', title: 'Arize Phoenix evaluations', vendor: 'Arize AI', category: 'telemetry', maturity: 'preview', functions: ['evaluations'],
  scopes: { read: ['Phoenix API key (read spans and annotations); not needed when Phoenix runs without authentication'], act: [] },
  configFields: [
    { key: 'base_url', label: 'Phoenix URL', required: true, example: 'https://app.phoenix.arize.com/s/acme' },
    { key: 'project', label: 'Project name or id', required: true, example: 'helpdesk-agent' },
    { key: 'auth', label: 'Authentication (api_key or none)', required: false, example: 'api_key' },
    { key: 'lookback_hours', label: 'Hours of spans to rescan each run', required: false, example: '24' },
    { key: 'annotation_names', label: 'Only these annotation names (comma separated)', required: false, example: 'correctness,hallucination' },
    { key: 'agent_id', label: 'Agent for traces OneTrust has not seen (optional)', required: false }
  ],
  async test(ctx) {
    const h = await headers(ctx);
    const j: any = await ctx.http.json(`${baseUrl(ctx)}/v1/projects/${project(ctx)}/spans?limit=1`, { headers: h });
    return { ok: true, detail: `Project reachable (${(j.data ?? []).length ? 'spans found' : 'no spans yet'})` };
  },
  async evaluations(ctx) {
    const base = baseUrl(ctx);
    const proj = project(ctx);
    const h = await headers(ctx);
    const hours = Math.min(Math.max(Number(ctx.config.lookback_hours ?? 24) || 24, 1), 24 * 30);
    const end = new Date();
    const start = new Date(end.getTime() - hours * 3600_000);
    // 1. Spans in the window: span id -> trace id.
    const traceOf = new Map<string, string>();
    let cursor: string | null = null;
    do {
      const qs = new URLSearchParams({ start_time: start.toISOString(), end_time: end.toISOString(), limit: '1000' });
      if (cursor) qs.set('cursor', cursor);
      const j: any = await ctx.http.json(`${base}/v1/projects/${proj}/spans?${qs}`, { headers: h });
      for (const s of j.data ?? []) {
        const sid = String(s?.context?.span_id ?? s?.span_id ?? '').toLowerCase();
        const tid = String(s?.context?.trace_id ?? s?.trace_id ?? '').toLowerCase();
        if (/^[0-9a-f]{16}$/.test(sid) && /^[0-9a-f]{32}$/.test(tid)) traceOf.set(sid, tid);
      }
      cursor = j.next_cursor ?? null;
    } while (cursor && traceOf.size < MAX_SPANS);
    // 2. Annotations on those spans.
    const names = String(ctx.config.annotation_names ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const records: ExternalEvaluation[] = [];
    const ids = [...traceOf.keys()];
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      let next: string | null = null;
      do {
        const qs = new URLSearchParams({ limit: '1000' });
        for (const id of ids.slice(i, i + ID_CHUNK)) qs.append('span_ids', id);
        for (const nm of names) qs.append('include_annotation_names', nm);
        if (next) qs.set('cursor', next);
        const j: any = await ctx.http.json(`${base}/v1/projects/${proj}/span_annotations?${qs}`, { headers: h });
        for (const a of j.data ?? []) {
          const sid = String(a.span_id ?? '').toLowerCase();
          const tid = traceOf.get(sid);
          if (!tid || !a.id || !a.name) continue;
          records.push({
            external_id: String(a.id), trace_id: tid, span_id: sid, name: String(a.name),
            label: a.result?.label ?? null, score: typeof a.result?.score === 'number' ? a.result.score : null, explanation: a.result?.explanation ?? null,
            annotator_kind: a.annotator_kind, created_at: a.updated_at ?? a.created_at,
            metadata: { phoenix_source: a.source ?? null, phoenix_identifier: a.identifier || null }
          });
        }
        next = j.next_cursor ?? null;
      } while (next);
    }
    return { records, highWaterMark: { last_window_end: end.toISOString(), spans_scanned: traceOf.size, capped: traceOf.size >= MAX_SPANS } };
  }
};
