import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { compact, ms, num, time } from '../lib/format';
import { parseMessages, retrievalDocuments, type ChatMessage } from '../lib/messages';
import { useApi } from '../lib/useApi';
import { Card, CopyButton, ErrorBox, Loading, Pill, StatusPill, Tabs } from './ui';
import { Annotations } from './Annotations';
import { AddToDataset } from './Datasets';

/** Save a JSON value as a file download (trace and session exports). */
export function downloadJson(filename: string, value: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const traceUrl = (traceId: string, spanId?: string) => `/observe/traces/${traceId}${spanId ? `?span=${spanId}` : ''}`;
export const sessionUrl = (sessionId: string, agentId?: string) => `/observe/sessions/${encodeURIComponent(sessionId)}${agentId ? `?agent_id=${agentId}` : ''}`;

/**
 * Trace waterfall (S11) with a span inspector: click a span to see its messages, tool calls,
 * retrieved documents, guardrail decisions and attributes. Link-outs to the source platform,
 * a shareable link and a JSON download sit in the header.
 */
export function TraceView({ traceId, title, initialSpan, extra }: { traceId: string; title?: string; initialSpan?: string; extra?: (ctx: { trace: any; span: any | null }) => ReactNode }) {
  const t = useApi<any>(`/v1/telemetry/traces/${traceId}`, [traceId]);
  const spans: any[] = t.data?.spans ?? [];
  const [selected, setSelected] = useState<string | null>(initialSpan ?? null);
  const total = Math.max(1, ...spans.map((s) => s.offset_ms + s.duration_ms));
  const depth = useMemo(() => {
    const d = new Map<string, number>();
    for (const s of spans) d.set(s.span_id, s.parent_span_id && d.has(s.parent_span_id) ? d.get(s.parent_span_id)! + 1 : 0);
    return d;
  }, [spans]);
  useEffect(() => {
    if (!spans.length || (selected && spans.some((s) => s.span_id === selected))) return;
    // Open on the first model call with content, else the root span.
    setSelected((spans.find((s) => s.kind === 'llm' && (s.content_in || s.content_out)) ?? spans[0]).span_id);
  }, [spans, selected]);
  const tokens = spans.reduce((a, s) => a + Number(s.input_tokens) + Number(s.output_tokens), 0);
  const cost = spans.reduce((a, s) => a + Number(s.cost), 0);
  const checks = (t.data?.decisions ?? []).length || spans.filter((s) => s.kind === 'guardrail').length;
  const safeLinks = (t.data?.links ?? []).filter((l: any) => typeof l?.url === 'string' && /^https?:\/\//i.test(l.url));
  const span = spans.find((s) => s.span_id === selected) ?? null;
  const shareUrl = `${window.location.origin}${traceUrl(traceId, selected ?? undefined)}`;
  return (
    <Card title={title ?? `Trace ${traceId.slice(0, 8)}`} actions={<div className="row">
      {safeLinks.map((l: any) => <a key={l.url} className="btn sm" href={l.url} target="_blank" rel="noopener noreferrer">Open in {l.platform}</a>)}
      <CopyButton text={shareUrl} label="Copy link" />
      <button className="btn sm" disabled={!t.data} onClick={() => downloadJson(`trace-${traceId}.json`, t.data)}>Download JSON</button>
    </div>}>
      <ErrorBox error={t.error} />
      {t.loading && !t.data ? <Loading /> : spans.length === 0 ? <p className="muted">No spans stored for this trace. Spans are sampled per agent; error runs are always kept.</p> : (
        <div className="stack lg">
          <div className="row small muted">
            <span>{ms(total)} · {compact(tokens)} tokens · ${cost.toFixed(3)} · {checks} policy check{checks === 1 ? '' : 's'}</span>
            {t.data?.session_id && <Link to={sessionUrl(t.data.session_id)}>Session {String(t.data.session_id).slice(0, 24)}</Link>}
          </div>
          <div className="waterfall" role="listbox" aria-label="Spans">
            {spans.map((s) => (
              <div key={s.span_id} className={`wf-row clickable${s.span_id === selected ? ' selected' : ''}`} role="option" aria-selected={s.span_id === selected} tabIndex={0}
                onClick={() => setSelected(s.span_id)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelected(s.span_id); } }}>
                <span style={{ paddingLeft: (depth.get(s.span_id) ?? 0) * 14 }} className="mono" title={s.name}>{s.name}</span>
                <div className="wf-track"><span className={`wf-bar ${s.status === 'error' ? 'error' : s.kind}`} style={{ left: `${(Math.max(0, s.offset_ms) / total) * 100}%`, width: `${Math.max(0.5, (Math.max(0, s.duration_ms) / total) * 100)}%` }} /></div>
                <span className="small muted right">{ms(s.duration_ms)}{Number(s.input_tokens) + Number(s.output_tokens) > 0 ? ` · ${compact(Number(s.input_tokens) + Number(s.output_tokens))}` : ''}</span>
              </div>
            ))}
          </div>
          {span && <SpanDetail span={span} decisions={t.data?.decisions ?? []} extra={<>
            <Annotations traceId={traceId} spanId={span.span_id} agentId={span.agent_id && span.agent_id !== '00000000-0000-0000-0000-000000000000' ? span.agent_id : undefined} />
            <div className="row"><AddToDataset traceId={traceId} spanId={span.span_id} agentId={span.agent_id && span.agent_id !== '00000000-0000-0000-0000-000000000000' ? span.agent_id : undefined} /></div>
            {extra?.({ trace: t.data, span })}
          </>} />}
          {spans.some((s) => s.content_in || s.content_out) && <p className="small muted">Content capture is on for this agent; content shown here is redacted and expires per the agent's retention.</p>}
        </div>
      )}
    </Card>
  );
}

type DetailTab = 'messages' | 'attributes' | 'guardrails';

/** Span inspector: what a span did, in the order an investigator needs it. */
export function SpanDetail({ span, decisions, extra }: { span: any; decisions: any[]; extra?: ReactNode }) {
  const input = useMemo(() => parseMessages(span.content_in, 'input'), [span.content_in]);
  const output = useMemo(() => parseMessages(span.content_out, 'output'), [span.content_out]);
  const docs = useMemo(() => retrievalDocuments(span.attributes), [span.attributes]);
  const attrs = Object.entries((span.attributes ?? {}) as Record<string, string>).sort(([a], [b]) => a.localeCompare(b));
  const related = span.kind === 'guardrail' ? decisions : decisions.filter((d) => (span.tool_name && d.tool === span.tool_name) || (span.model && d.model === span.model));
  const [tab, setTab] = useState<DetailTab>('messages');
  const tabs: { key: DetailTab; label: string }[] = [
    { key: 'messages', label: span.kind === 'retrieval' ? 'Documents' : 'Input and output' },
    { key: 'attributes', label: `Attributes (${attrs.length})` },
    { key: 'guardrails', label: `Guardrails (${related.length})` }
  ];
  return (
    <div className="span-detail stack" aria-label="Span detail">
      <div className="row between">
        <div className="stack" style={{ gap: 2 }}>
          <strong className="mono">{span.name}</strong>
          <span className="small muted">{span.kind}{span.operation ? ` · ${span.operation}` : ''} · started {time(span.start_ts)} · {ms(span.duration_ms)}</span>
        </div>
        <StatusPill status={span.status === 'error' ? 'error' : 'healthy'} label={span.status === 'error' ? span.status_message || 'Error' : 'OK'} />
      </div>
      <div className="kv-grid small">
        {span.provider && <KV k="Provider" v={span.provider} />}
        {span.model && <KV k="Model" v={span.model} />}
        {span.tool_name && <KV k="Tool" v={span.tool_name} />}
        {Number(span.input_tokens) + Number(span.output_tokens) > 0 && <KV k="Tokens" v={`${num(Number(span.input_tokens))} in · ${num(Number(span.output_tokens))} out`} />}
        {Number(span.cost) > 0 && <KV k="Cost" v={`$${Number(span.cost).toFixed(4)}`} />}
        <KV k="Span" v={<span className="mono">{span.span_id}</span>} />
      </div>
      {extra}
      <Tabs tabs={tabs} value={tab} onChange={setTab} />
      {tab === 'messages' && (
        <div className="stack">
          {docs.length > 0 && <div className="stack"><span className="small muted">Retrieved documents</span>{docs.map((d, i) => (
            <div key={i} className="doc-card"><div className="row small muted"><span className="grow mono">{d.id ?? `#${i + 1}`}</span>{d.score !== undefined && Number.isFinite(d.score) && <span>score {d.score.toFixed(3)}</span>}</div><pre className="content">{d.content}</pre></div>
          ))}</div>}
          {input.length > 0 && <Messages label="Input" messages={input} />}
          {output.length > 0 && <Messages label="Output" messages={output} />}
          {input.length === 0 && output.length === 0 && docs.length === 0 && <p className="small muted">No content stored for this span. Turn on content capture for the agent to keep redacted inputs and outputs.</p>}
        </div>
      )}
      {tab === 'attributes' && (attrs.length === 0 ? <p className="small muted">No attributes.</p> : (
        <div className="table-wrap"><table className="t compact"><tbody>{attrs.map(([k, v]) => <tr key={k}><td className="mono small" style={{ width: '38%' }}>{k}</td><td className="mono small wrap">{v}</td></tr>)}</tbody></table></div>
      ))}
      {tab === 'guardrails' && (related.length === 0 ? <p className="small muted">No gateway decisions linked to this span.</p> : (
        <div className="table-wrap"><table className="t compact"><thead><tr><th>Decision</th><th>Phase</th><th>Policy</th><th>Reason</th><th className="right">Time</th></tr></thead>
          <tbody>{related.map((d: any) => (
            <tr key={d.decision_id}><td><Pill tone={d.decision === 'allow' ? 'pos' : d.decision === 'deny' || d.decision === 'throttle' ? 'neg' : 'warn'}>{d.decision}</Pill>{d.mode !== 'enforce' && <span className="small muted"> {d.mode}</span>}</td>
              <td className="small">{d.phase}</td><td className="small">{d.policy ? <Link to={`/guardrails?policy=${encodeURIComponent(d.policy)}`}>{d.policy}{d.rule ? ` · ${d.rule}` : ''}</Link> : '—'}</td>
              <td className="small">{d.reason || '—'}</td><td className="right num small">{ms(d.latency_ms)}</td></tr>
          ))}</tbody></table></div>
      ))}
    </div>
  );
}

function KV({ k, v }: { k: string; v: ReactNode }) {
  return <div className="kv"><span className="muted">{k}</span><span>{v}</span></div>;
}

export function Messages({ label, messages }: { label?: string; messages: ChatMessage[] }) {
  return (
    <div className="stack" style={{ gap: 6 }}>
      {label && <span className="small muted">{label}</span>}
      {messages.map((m, i) => (
        <div key={i} className={`msg msg-${m.role === 'user' || m.role === 'human' ? 'user' : m.role === 'assistant' || m.role === 'ai' ? 'assistant' : m.role === 'system' ? 'system' : 'tool'}`}>
          <span className="msg-role small">{m.role}{m.toolCallId ? ` · ${m.toolCallId}` : ''}</span>
          {m.text && <pre className="content">{m.text}</pre>}
          {m.toolCalls.map((c, j) => <div key={j} className="tool-call"><span className="small"><strong>Tool call</strong> <span className="mono">{c.name}</span></span>{c.args && <pre className="content mono">{c.args}</pre>}</div>)}
        </div>
      ))}
    </div>
  );
}
