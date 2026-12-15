import { useState } from 'react';
import { Link } from 'react-router-dom';
import { del, patch, post, qs } from '../lib/api';
import { ago, compact, dateTime, ms, num, pct } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';
import { TraceView, traceUrl } from './TraceView';
import { Card, Empty, ErrorBox, Field, Loading, Modal, Pill, StatusPill, useAction } from './ui';

const SOURCE: Record<string, string> = { human: 'Reviewers', end_user: 'End users', evaluator: 'Evaluators', import: 'Imported' };

/** Observe, Quality view: measured quality, the review queue and the evaluators that score live traffic. */
export function QualityPanel({ hours, agentId }: { hours: string; agentId?: string }) {
  const s = useApi<any>(`/v1/quality/summary${qs({ hours, agent_id: agentId })}`, [hours, agentId]);
  const queue = useApi<any>(`/v1/quality/review-queue${qs({ hours: Math.min(Number(hours), 720), agent_id: agentId })}`, [hours, agentId]);
  const [trace, setTrace] = useState<string | null>(null);
  return (
    <div className="stack lg">
      <ErrorBox error={s.error} onRetry={s.reload} />
      <div className="grid g2">
        <Card flush title="Quality measures">
          {!s.data ? <div style={{ padding: 20 }}><Loading /></div> : s.data.metrics.length === 0 ? <Empty>No evaluations, reviews or user feedback in this window. Add an evaluator below, review runs, or send feedback from the SDK.</Empty> : (
            <div className="table-wrap"><table className="t">
              <thead><tr><th>Measure</th><th>From</th><th className="right">Results</th><th className="right">Mean score</th><th className="right">Pass rate</th><th>Labels</th></tr></thead>
              <tbody>{s.data.metrics.map((m: any) => (
                <tr key={`${m.name}/${m.source}`}><td>{m.name}</td><td className="small">{SOURCE[m.source] ?? m.source}</td><td className="right num">{num(m.n)}</td>
                  <td className="right num">{m.mean_score == null ? '—' : num(m.mean_score, 2)}</td><td className="right num">{m.pass_rate == null ? '—' : pct(m.pass_rate)}</td>
                  <td className="small">{Object.entries(m.labels ?? {}).map(([l, c]) => `${l.replace(/_/g, ' ')} ${c}`).join(' · ') || '—'}</td></tr>
              ))}</tbody>
            </table></div>
          )}
        </Card>
        <Card flush title="By agent">
          {!s.data ? <div style={{ padding: 20 }}><Loading /></div> : s.data.agents.length === 0 ? <Empty>No agent has quality results in this window.</Empty> : (
            <div className="table-wrap"><table className="t">
              <thead><tr><th>Agent</th><th className="right">Results</th><th className="right">Mean score</th><th className="right">User score</th><th className="right">Reviewed</th></tr></thead>
              <tbody>{s.data.agents.map((a: any) => (
                <tr key={a.agent_id}><td><Link to={`/agents/${a.agent_id}?tab=telemetry`}>{a.agent_name}</Link></td><td className="right num">{num(a.n)}</td>
                  <td className="right num">{a.mean_score == null ? '—' : num(a.mean_score, 2)}</td><td className="right num">{a.user_score == null ? '—' : num(a.user_score, 2)}</td><td className="right num">{num(a.reviewed)}</td></tr>
              ))}</tbody>
            </table></div>
          )}
        </Card>
      </div>
      <Card flush title="Review queue" actions={<span className="small muted">Sampled runs of tier 1 and 2 agents with no reviewer label yet, errors and low scores first</span>}>
        <ErrorBox error={queue.error} />
        {!queue.data ? <div style={{ padding: 20 }}><Loading /></div> : queue.data.items.length === 0 ? <Empty>Nothing waiting for review.</Empty> : (
          <div className="table-wrap"><table className="t">
            <thead><tr><th>Start</th><th>Agent</th><th>Tier</th><th>Status</th><th className="right">Duration</th><th className="right">Tokens</th><th className="right">Lowest score</th></tr></thead>
            <tbody>{queue.data.items.map((r: any) => (
              <tr key={r.run_id} className="clickable" onClick={() => setTrace(r.trace_id)}><td className="mono small">{dateTime(r.start_ts)}</td><td>{r.agent_name}</td><td>{r.risk_tier}</td>
                <td><StatusPill status={r.status === 'ok' ? 'healthy' : 'error'} label={r.status === 'ok' ? 'OK' : r.error_type || 'Error'} /></td>
                <td className="right num">{ms(r.duration_ms)}</td><td className="right num">{compact(r.total_tokens)}</td><td className="right num">{r.lowest_score == null ? '—' : num(r.lowest_score, 2)}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </Card>
      <Evaluators />
      {trace && <Modal wide title="Review run" onClose={() => { setTrace(null); queue.reload(); s.reload(); }}><TraceView traceId={trace} /><div className="row" style={{ marginTop: 8 }}><Link className="btn sm" to={traceUrl(trace)}>Open as page</Link></div></Modal>}
    </div>
  );
}

function Evaluators() {
  const list = useApi<any>('/v1/evaluators');
  const { can } = useSession();
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const items: any[] = list.data?.items ?? [];
  const act = async (fn: () => Promise<unknown>, msg: string) => { try { await fn(); toast(msg); list.reload(); } catch (e: any) { toast(e.message, true); } };
  return (
    <Card flush title="Evaluators (live scoring)" actions={can('evaluators:write') && <button className="btn sm primary" onClick={() => setAdding(true)}>Add evaluator</button>}>
      <ErrorBox error={list.error} onRetry={list.reload} />
      {!list.data ? <div style={{ padding: 20 }}><Loading /></div> : items.length === 0 ? <Empty>No evaluators yet. An evaluator scores a sample of finished runs or sessions, with code or with a judge model, and stores the result on the trace.</Empty> : (
        <div className="table-wrap"><table className="t">
          <thead><tr><th>Name</th><th>Scores</th><th>Method</th><th className="right">Sample</th><th className="right">Results 24 h</th><th className="right">Mean</th><th className="right">Pass rate</th><th className="right">Lag</th><th>Status</th><th /></tr></thead>
          <tbody>{items.map((e) => (
            <tr key={e.evaluator_id}>
              <td><strong>{e.name}</strong>{e.description && <div className="small muted">{e.description}</div>}</td>
              <td className="small">{e.target === 'session' ? 'Sessions' : 'Runs'}{e.only_errors ? ', errors only' : ''}{e.min_risk_tier ? `, tier ≤ ${e.min_risk_tier}` : ''}{e.agent_ids?.length ? `, ${e.agent_ids.length} agent${e.agent_ids.length === 1 ? '' : 's'}` : ''}</td>
              <td className="small">{e.kind === 'llm_judge' ? `Judge: ${e.template} (${e.judge_model})` : `Code: ${e.template}`}</td>
              <td className="right num">{pct(Number(e.sample_rate))}</td><td className="right num">{num(e.results_24h)}</td>
              <td className="right num">{e.mean_score_24h == null ? '—' : num(Number(e.mean_score_24h), 2)}</td><td className="right num">{e.pass_rate_24h == null ? '—' : pct(Number(e.pass_rate_24h))}</td>
              <td className="right num">{e.lag_seconds ? `${Math.round(e.lag_seconds / 60)} min` : '—'}</td>
              <td className="small">{!e.enabled ? <Pill>Paused</Pill> : e.last_error ? <span title={e.last_error}><Pill tone="neg">Errors</Pill></span> : <Pill tone="pos">Running</Pill>}{e.last_run_at && <div className="muted">ran {ago(e.last_run_at)}</div>}</td>
              <td className="right">{can('evaluators:write') && <div className="row" style={{ justifyContent: 'flex-end' }}>
                <button className="btn sm" onClick={() => act(() => post(`/v1/evaluators/${e.evaluator_id}/run`), `${e.name} queued`)}>Run now</button>
                <button className="btn sm" onClick={() => act(() => patch(`/v1/evaluators/${e.evaluator_id}`, { enabled: !e.enabled }), e.enabled ? 'Paused' : 'Resumed')}>{e.enabled ? 'Pause' : 'Resume'}</button>
                <button className="btn sm ghost" onClick={() => act(() => del(`/v1/evaluators/${e.evaluator_id}`), 'Deleted')}>Delete</button>
              </div>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {adding && <AddEvaluator onClose={() => setAdding(false)} onSaved={() => { setAdding(false); list.reload(); }} />}
    </Card>
  );
}

function AddEvaluator({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const lib = useApi<any>('/v1/evaluators/library');
  const { can } = useSession();
  const keys = useApi<any>(can('admin:tenant') ? '/v1/admin/model-keys' : null);
  const [f, setF] = useState<any>({ name: '', kind: 'builtin', template: 'error_free', target: 'trace', sample_rate: 0.1, delay_seconds: 300, min_risk_tier: '', only_errors: false, judge_key_id: '', judge_model: '', rubric: '', threshold_ms: '10000', pattern: '' });
  const [preview, setPreview] = useState<any>(null);
  const [sample, setSample] = useState({ input: 'How do I reset my VPN password?', output: 'Open the self-service portal and choose Reset password.' });
  const { busy, run } = useAction();
  const toast = useToast();
  const set = (k: string, v: unknown) => setF((x: any) => ({ ...x, [k]: v }));
  const templates: any[] = ((f.kind === 'builtin' ? lib.data?.builtin : lib.data?.llm_judge) ?? []).filter((t: any) => t.targets.includes(f.target) && !t.needsExpected);
  const params = () => (f.template === 'latency_slo' ? { threshold_ms: Number(f.threshold_ms) } : f.template === 'regex_match' ? { pattern: f.pattern } : {});
  const body = () => ({
    name: f.name, kind: f.kind, template: f.template, target: f.target, sample_rate: Number(f.sample_rate), delay_seconds: Number(f.delay_seconds),
    min_risk_tier: f.min_risk_tier ? Number(f.min_risk_tier) : null, only_errors: f.only_errors, params: params(), rubric: f.rubric || null,
    judge_key_id: f.kind === 'llm_judge' ? f.judge_key_id || null : null, judge_model: f.kind === 'llm_judge' ? f.judge_model || null : null
  });
  return (
    <Modal title="Add evaluator" onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={busy || !f.name} onClick={() => run(async () => { await post('/v1/evaluators', body()); toast('Evaluator added'); onSaved(); }, (e) => toast(e.message, true))}>Add evaluator</button>
    </>}>
      <div className="stack">
        <Field label="Name" hint="Lowercase, used as the annotation name on each result"><input className="input" value={f.name} onChange={(e) => set('name', e.target.value.toLowerCase().replace(/[^a-z0-9_.-]/g, '-'))} placeholder="helpdesk-correctness" /></Field>
        <div className="grid g2">
          <Field label="Scores"><select className="input" value={f.target} onChange={(e) => { set('target', e.target.value); set('template', ''); }}><option value="trace">Each run (trace)</option><option value="session">Each session</option></select></Field>
          <Field label="Method"><select className="input" value={f.kind} onChange={(e) => { set('kind', e.target.value); set('template', ''); }}><option value="builtin">Code (no model call)</option><option value="llm_judge">Judge model</option></select></Field>
        </div>
        <Field label="Evaluator"><select className="input" value={f.template} onChange={(e) => set('template', e.target.value)}>
          <option value="">Choose…</option>{templates.map((t) => <option key={t.key} value={t.key}>{t.title}</option>)}
        </select></Field>
        {templates.find((t) => t.key === f.template) && <p className="small muted">{templates.find((t) => t.key === f.template).description}</p>}
        {f.template === 'latency_slo' && <Field label="Threshold (ms)"><input className="input" type="number" value={f.threshold_ms} onChange={(e) => set('threshold_ms', e.target.value)} /></Field>}
        {f.template === 'regex_match' && <Field label="Pattern"><input className="input" value={f.pattern} onChange={(e) => set('pattern', e.target.value)} /></Field>}
        {f.kind === 'llm_judge' && <>
          <div className="grid g2">
            <Field label="Model API key" hint="Admin, Model API keys">{keys.data ? <select className="input" value={f.judge_key_id} onChange={(e) => set('judge_key_id', e.target.value)}>
              <option value="">Choose…</option>{(keys.data.items ?? []).filter((k: any) => k.enabled && (k.style === 'openai' || k.style === 'anthropic')).map((k: any) => <option key={k.key_id} value={k.key_id}>{k.display_name}</option>)}
            </select> : <input className="input" placeholder="Key id" value={f.judge_key_id} onChange={(e) => set('judge_key_id', e.target.value)} />}</Field>
            <Field label="Judge model"><input className="input" value={f.judge_model} onChange={(e) => set('judge_model', e.target.value)} placeholder="gpt-4.1-mini" /></Field>
          </div>
          <Field label="Extra rubric (optional)"><textarea className="input" rows={3} value={f.rubric} onChange={(e) => set('rubric', e.target.value)} /></Field>
        </>}
        <div className="grid g2">
          <Field label="Sample rate" hint="Share of finished runs scored, 0.01 to 1"><input className="input" type="number" step="0.05" min="0.01" max="1" value={f.sample_rate} onChange={(e) => set('sample_rate', e.target.value)} /></Field>
          <Field label="Wait after the last activity (seconds)"><input className="input" type="number" min="0" value={f.delay_seconds} onChange={(e) => set('delay_seconds', e.target.value)} /></Field>
          <Field label="Only agents at risk tier"><select className="input" value={f.min_risk_tier} onChange={(e) => set('min_risk_tier', e.target.value)}><option value="">All tiers</option><option value="1">Tier 1</option><option value="2">Tier 1 and 2</option><option value="3">Tier 1 to 3</option></select></Field>
          <Field label="Runs"><label className="row small"><input type="checkbox" checked={f.only_errors} onChange={(e) => set('only_errors', e.target.checked)} /> Errors only</label></Field>
        </div>
        {f.template && f.target === 'trace' && <div className="stack" style={{ gap: 6 }}>
          <span className="small muted">Try it on a sample</span>
          <input className="input" value={sample.input} onChange={(e) => setSample({ ...sample, input: e.target.value })} aria-label="Sample question" />
          <input className="input" value={sample.output} onChange={(e) => setSample({ ...sample, output: e.target.value })} aria-label="Sample answer" />
          <div className="row"><button className="btn sm" disabled={busy} onClick={() => run(async () => setPreview(await post('/v1/evaluators/preview', { ...body(), ...sample })), (e) => toast(e.message, true))}>Preview</button>
            {preview && <span className="small"><Pill tone={preview.result.score >= 0.5 ? 'pos' : 'neg'}>{preview.result.label}</Pill> {preview.result.explanation}</span>}</div>
        </div>}
      </div>
    </Modal>
  );
}
