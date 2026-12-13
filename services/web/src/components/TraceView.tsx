import { compact, ms } from '../lib/format';
import { useApi } from '../lib/useApi';
import { Card, ErrorBox, Loading } from './ui';

/** Trace waterfall (S11) with link-outs to the source platform. */
export function TraceView({ traceId, title }: { traceId: string; title?: string }) {
  const t = useApi<any>(`/v1/telemetry/traces/${traceId}`);
  const spans: any[] = t.data?.spans ?? [];
  const total = Math.max(1, ...spans.map((s) => s.offset_ms + s.duration_ms));
  const depth = new Map<string, number>();
  for (const s of spans) depth.set(s.span_id, s.parent_span_id && depth.has(s.parent_span_id) ? depth.get(s.parent_span_id)! + 1 : 0);
  const tokens = spans.reduce((a, s) => a + Number(s.input_tokens) + Number(s.output_tokens), 0);
  const cost = spans.reduce((a, s) => a + Number(s.cost), 0);
  const checks = spans.filter((s) => s.kind === 'guardrail').length;
  const safeLinks = (t.data?.links ?? []).filter((l: any) => typeof l?.url === 'string' && /^https?:\/\//i.test(l.url));
  return (
    <Card title={title ?? `Trace ${traceId.slice(0, 8)}`} actions={safeLinks.map((l: any) => <a key={l.url} className="btn sm" href={l.url} target="_blank" rel="noopener noreferrer">Open in {l.platform}</a>)}>
      <ErrorBox error={t.error} />
      {t.loading ? <Loading /> : spans.length === 0 ? <p className="muted">No spans stored for this trace. Spans are sampled per agent; error runs are always kept.</p> : (
        <div className="stack lg">
          <span className="muted small">{ms(total)} · {compact(tokens)} tokens · ${cost.toFixed(3)} · {checks} policy check{checks === 1 ? '' : 's'}</span>
          <div className="waterfall" role="list">
            {spans.map((s) => (
              <div key={s.span_id} className="wf-row" role="listitem">
                <span style={{ paddingLeft: (depth.get(s.span_id) ?? 0) * 14 }} className="mono" title={s.name}>{s.name}</span>
                <div className="wf-track"><span className={`wf-bar ${s.status === 'error' ? 'error' : s.kind}`} style={{ left: `${(Math.max(0, s.offset_ms) / total) * 100}%`, width: `${Math.max(0.5, (Math.max(0, s.duration_ms) / total) * 100)}%` }} /></div>
                <span className="small muted right">{ms(s.duration_ms)}{Number(s.input_tokens) + Number(s.output_tokens) > 0 ? ` · ${compact(Number(s.input_tokens) + Number(s.output_tokens))}` : ''}</span>
              </div>
            ))}
          </div>
          {spans.some((s) => s.content_in || s.content_out) && <p className="small muted">Content capture is on for this agent; content shown here is redacted and expires per the agent's retention.</p>}
        </div>
      )}
    </Card>
  );
}
