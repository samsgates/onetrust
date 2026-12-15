import { useState } from 'react';
import { Link } from 'react-router-dom';
import { del, post, put, qs } from '../lib/api';
import { dateTime, ms, num, pct } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';
import { Card, Empty, ErrorBox, Field, Loading, Modal, Pill, useAction } from './ui';

/** Parses pasted examples: a JSON array, or JSON Lines, of {input, expected_output?, metadata?}. */
export function parseExamples(text: string): { input: unknown; expected_output?: unknown; metadata?: Record<string, unknown> }[] {
  const t = text.trim();
  if (!t) return [];
  const rows: unknown[] = t.startsWith('[') ? JSON.parse(t) : t.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
  return rows.map((r, i) => {
    if (!r || typeof r !== 'object' || !('input' in (r as any))) throw new Error(`Example ${i + 1} has no input`);
    const { input, expected_output, metadata } = r as any;
    return { input, expected_output: expected_output ?? null, metadata: metadata ?? {} };
  });
}

function PassPill({ x }: { x: { status?: string; passed?: boolean | null } }) {
  if (x.status && x.status !== 'completed') return <Pill>{x.status === 'running' ? 'Running' : x.status}</Pill>;
  return x.passed ? <Pill tone="pos">Passed</Pill> : <Pill tone="neg">Failed</Pill>;
}

/** Observe, Datasets view: datasets of test cases and the experiments run against them. */
export function DatasetsPanel({ agentId }: { agentId?: string }) {
  const { can } = useSession();
  const list = useApi<any>(`/v1/datasets${qs({ agent_id: agentId })}`, [agentId]);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  return (
    <div className="stack lg">
      <ErrorBox error={list.error} onRetry={list.reload} />
      <Card flush title="Datasets" actions={can('datasets:write') && <button className="btn sm primary" onClick={() => setAdding(true)}>New dataset</button>}>
        {!list.data ? <div style={{ padding: 20 }}><Loading /></div> : list.data.items.length === 0 ? <Empty>No datasets yet. Create one from examples, or add runs to a dataset from the span inspector. Run experiments from the SDK with run_experiment.</Empty> : (
          <div className="table-wrap"><table className="t">
            <thead><tr><th>Dataset</th><th>Agent</th><th className="right">Examples</th><th className="right">Version</th><th>Last experiment</th><th className="right">Pass rate</th></tr></thead>
            <tbody>{list.data.items.map((d: any) => (
              <tr key={d.dataset_id} className="clickable" onClick={() => setOpen(d.dataset_id)}>
                <td>{d.name}{d.description && <div className="small muted">{d.description}</div>}</td>
                <td>{d.agent_id ? <Link to={`/agents/${d.agent_id}?tab=versions`} onClick={(e) => e.stopPropagation()}>{d.agent_name}</Link> : '—'}</td>
                <td className="right num">{num(d.examples)}</td><td className="right num">v{d.version}</td>
                <td>{d.last_experiment ? <><PassPill x={{ status: 'completed', passed: d.last_experiment.passed }} /> <span className="small">{d.last_experiment.name}</span></> : <span className="muted small">None</span>}</td>
                <td className="right num">{d.last_experiment?.pass_rate == null ? '—' : pct(Number(d.last_experiment.pass_rate))}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Card>
      {open && <DatasetDetail id={open} onClose={() => { setOpen(null); list.reload(); }} />}
      {adding && <NewDataset agentId={agentId} onClose={() => setAdding(false)} onSaved={(id) => { setAdding(false); list.reload(); setOpen(id); }} />}
    </div>
  );
}

function NewDataset({ agentId, onClose, onSaved }: { agentId?: string; onClose: () => void; onSaved: (id: string) => void }) {
  const [f, setF] = useState({ name: '', description: '', examples: '' });
  const [err, setErr] = useState<string | null>(null);
  const { busy, run } = useAction();
  const save = () => run(async () => {
    const examples = parseExamples(f.examples);
    const d = await post('/v1/datasets', { name: f.name, description: f.description, agent_id: agentId ?? null, examples });
    onSaved(d.dataset_id);
  }, (e) => setErr(e.message));
  return (
    <Modal title="New dataset" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !f.name} onClick={save}>Create</button></>}>
      <div className="stack">
        <Field label="Name"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="helpdesk-regression" /></Field>
        <Field label="Description"><input className="input" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
        <Field label="Examples" hint='JSON array or one JSON object per line: {"input": "...", "expected_output": "..."}. You can add more later.'>
          <textarea className="input mono" rows={8} value={f.examples} onChange={(e) => setF({ ...f, examples: e.target.value })} placeholder={'{"input": "How do I reset my VPN password?", "expected_output": "self-service portal"}'} />
        </Field>
        {err && <div className="small neg">{err}</div>}
      </div>
    </Modal>
  );
}

function DatasetDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const { can } = useSession();
  const toast = useToast();
  const d = useApi<any>(`/v1/datasets/${id}`, [id]);
  const [exp, setExp] = useState<string | null>(null);
  const [more, setMore] = useState('');
  const { busy, run } = useAction();
  const write = can('datasets:write');
  return (
    <Modal wide title={d.data ? `${d.data.name} · v${d.data.version}` : 'Dataset'} onClose={onClose}>
      <ErrorBox error={d.error} onRetry={d.reload} />
      {!d.data ? <Loading /> : exp ? <ExperimentDetail id={exp} onBack={() => setExp(null)} /> : (
        <div className="stack lg">
          <Card flush title={`Experiments (${d.data.experiments.length})`}>
            {d.data.experiments.length === 0 ? <Empty>No experiments yet. Run one with the SDK: cp.run_experiment("{d.data.name}", task, name="v2", evaluators=["contains_expected"]).</Empty> : (
              <div className="table-wrap"><table className="t">
                <thead><tr><th>Experiment</th><th>Agent version</th><th>Result</th><th className="right">Pass rate</th><th className="right">Required</th><th className="right">Vs baseline</th><th>Dataset</th><th>Finished</th></tr></thead>
                <tbody>{d.data.experiments.map((x: any) => (
                  <tr key={x.experiment_id} className="clickable" onClick={() => setExp(x.experiment_id)}>
                    <td>{x.name}<div className="small muted">{x.source}</div></td>
                    <td>{x.agent_name ? `${x.agent_name} v${x.agent_version ?? '?'}` : '—'}</td>
                    <td><PassPill x={x} /></td>
                    <td className="right num">{x.summary?.pass_rate == null ? '—' : pct(x.summary.pass_rate)}</td>
                    <td className="right num">{x.summary?.required_pass_rate == null ? '—' : pct(x.summary.required_pass_rate)}</td>
                    <td className="right num">{x.summary?.baseline ? `${x.summary.baseline.delta >= 0 ? '+' : ''}${pct(x.summary.baseline.delta)}` : '—'}</td>
                    <td className="small">v{x.dataset_version}</td><td className="small">{dateTime(x.completed_at)}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            )}
          </Card>
          <Card flush title={`Examples (${d.data.examples.length})`}>
            {d.data.examples.length === 0 ? <Empty>No examples.</Empty> : (
              <div className="table-wrap" style={{ maxHeight: 360 }}><table className="t">
                <thead><tr><th>Input</th><th>Expected output</th><th>From</th><th /></tr></thead>
                <tbody>{d.data.examples.map((e: any) => (
                  <tr key={e.example_id}>
                    <td className="small wrap">{e.input.length > 300 ? `${e.input.slice(0, 300)}…` : e.input}</td>
                    <td className="small wrap">{e.expected_output ?? <span className="muted">—</span>}</td>
                    <td className="small">{e.source_trace_id ? <Link to={`/observe/traces/${e.source_trace_id}${e.source_span_id ? `?span=${e.source_span_id}` : ''}`}>Trace</Link> : `v${e.added_version}`}</td>
                    <td className="right">{write && <button className="btn sm ghost" disabled={busy} onClick={() => run(async () => { await del(`/v1/datasets/${id}/examples/${e.example_id}`); d.reload(); }, (x) => toast(x.message, true))}>Remove</button>}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            )}
          </Card>
          {write && <Card title="Add examples">
            <div className="stack">
              <textarea className="input mono" rows={4} value={more} onChange={(e) => setMore(e.target.value)} placeholder={'{"input": "…", "expected_output": "…"}'} />
              <div className="row"><button className="btn sm primary" disabled={busy || !more.trim()} onClick={() => run(async () => {
                await post(`/v1/datasets/${id}/examples`, { examples: parseExamples(more) }); setMore(''); toast('Examples added'); d.reload();
              }, (x) => toast(x.message, true))}>Add</button><span className="small muted">Adding or removing examples makes a new dataset version. Experiments keep the version they ran on.</span></div>
            </div>
          </Card>}
        </div>
      )}
    </Modal>
  );
}

function ExperimentDetail({ id, onBack }: { id: string; onBack: () => void }) {
  const x = useApi<any>(`/v1/dataset-experiments/${id}`, [id]);
  const [only, setOnly] = useState<'all' | 'failed' | 'regressed'>('all');
  if (!x.data) return <><ErrorBox error={x.error} onRetry={x.reload} /><Loading /></>;
  const regressed = new Set<string>(x.data.regressions ?? []);
  const rows = (x.data.results ?? []).filter((r: any) => only === 'all' || (only === 'failed' ? !r.passed : regressed.has(r.example_id)));
  const s = x.data.summary ?? {};
  return (
    <div className="stack">
      <div className="row"><button className="btn sm" onClick={onBack}>Back</button><strong>{x.data.name}</strong><PassPill x={x.data} />
        <span className="small muted">{s.passed ?? 0} of {s.examples ?? 0} passed ({pct(s.pass_rate)}, {pct(s.required_pass_rate)} required){s.missing ? `, ${s.missing} without output` : ''}</span></div>
      {s.evaluators && <div className="row small">{Object.entries(s.evaluators).map(([k, v]: [string, any]) => <Pill key={k}>{k}: {pct(v.pass_rate)}{v.mean_score != null ? ` · ${num(v.mean_score, 2)}` : ''}</Pill>)}</div>}
      <div className="row">
        {(['all', 'failed', 'regressed'] as const).map((k) => <button key={k} className={`btn sm ${only === k ? 'primary' : ''}`} onClick={() => setOnly(k)}>{k === 'all' ? 'All' : k === 'failed' ? 'Failed' : `Regressed vs baseline (${regressed.size})`}</button>)}
      </div>
      <div className="table-wrap" style={{ maxHeight: 480 }}><table className="t">
        <thead><tr><th>Input</th><th>Expected</th><th>Output</th><th>Scores</th><th className="right">Latency</th>{x.data.baseline_experiment_id && <th>Baseline</th>}</tr></thead>
        <tbody>{rows.map((r: any) => (
          <tr key={r.example_id}>
            <td className="small wrap">{r.input.length > 200 ? `${r.input.slice(0, 200)}…` : r.input}</td>
            <td className="small wrap">{r.expected_output ?? '—'}</td>
            <td className="small wrap">{r.error ? <span className="neg">{r.error}</span> : (r.output ?? '—')}{r.trace_id && <div><Link to={`/observe/traces/${r.trace_id}`}>Trace</Link></div>}</td>
            <td className="small">{r.passed ? <Pill tone="pos">Pass</Pill> : <Pill tone="neg">Fail</Pill>} {(r.scores ?? []).map((v: any) => `${v.evaluator} ${v.label ?? (v.score == null ? '—' : num(v.score, 2))}`).join(' · ')}</td>
            <td className="right num">{r.latency_ms == null ? '—' : ms(r.latency_ms)}</td>
            {x.data.baseline_experiment_id && <td className="small">{r.baseline ? (r.baseline.passed ? <Pill tone="pos">Pass</Pill> : <Pill tone="neg">Fail</Pill>) : '—'}</td>}
          </tr>
        ))}</tbody>
      </table></div>
    </div>
  );
}

/** Span inspector action: save the run as a dataset example (input, and its output as the expected output). */
export function AddToDataset({ traceId, spanId, agentId }: { traceId: string; spanId?: string; agentId?: string }) {
  const { can } = useSession();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const list = useApi<any>(open ? `/v1/datasets${qs({ agent_id: agentId })}` : null, [open, agentId]);
  const [dataset, setDataset] = useState('');
  const [expected, setExpected] = useState<string>('');
  const { busy, run } = useAction();
  if (!can('datasets:write')) return null;
  return (
    <>
      <button className="btn sm" onClick={() => setOpen(true)}>Add to dataset</button>
      {open && <Modal title="Add to dataset" onClose={() => setOpen(false)} footer={<>
        <button className="btn" onClick={() => setOpen(false)}>Cancel</button>
        <button className="btn primary" disabled={busy || !dataset} onClick={() => run(async () => {
          await post(`/v1/datasets/${dataset}/examples/from-trace`, { trace_id: traceId, span_id: spanId, ...(expected.trim() ? { expected_output: expected } : {}) });
          toast('Added to dataset'); setOpen(false);
        }, (e) => toast(e.message, true))}>Add</button>
      </>}>
        <div className="stack">
          <Field label="Dataset">{!list.data ? <Loading /> : list.data.items.length === 0 ? <span className="small muted">No datasets yet. Create one in Observe, Datasets.</span> : (
            <select className="input" value={dataset} onChange={(e) => setDataset(e.target.value)}><option value="">Choose…</option>{list.data.items.map((d: any) => <option key={d.dataset_id} value={d.dataset_id}>{d.name}</option>)}</select>
          )}</Field>
          <Field label="Expected output" hint="Leave empty to use this run's output as the expected answer. Correct it here when the run got it wrong.">
            <textarea className="input" rows={3} value={expected} onChange={(e) => setExpected(e.target.value)} />
          </Field>
        </div>
      </Modal>}
    </>
  );
}

/** Agent Versions tab: whether the current version has passed the quality gate, and the regression dataset. */
export function QualityGateCard({ ag }: { ag: any }) {
  const { can } = useSession();
  const toast = useToast();
  const g = useApi<any>(`/v1/agents/${ag.agent_id}/quality-gate`, [ag.agent_id]);
  const sets = useApi<any>(can('agents:write') ? '/v1/datasets' : null);
  const { busy, run } = useAction();
  return (
    <Card title="Quality gate" actions={g.data && (g.data.required ? (g.data.passed ? <Pill tone="pos">Passed</Pill> : <Pill tone="neg">Not passed</Pill>) : <Pill>Not required</Pill>)}>
      <ErrorBox error={g.error} onRetry={g.reload} />
      {!g.data ? <Loading /> : (
        <div className="stack">
          <p className="small">{g.data.reason}. {g.data.required && 'Approval and the first production run need a passing experiment for the current version.'}</p>
          {g.data.experiment && <p className="small">Latest: {g.data.experiment.name}, pass rate {pct(Number(g.data.experiment.summary?.pass_rate ?? 0))}, {dateTime(g.data.experiment.completed_at)}.</p>}
          {can('agents:write') && sets.data && (
            <Field label="Regression dataset">
              <select className="input" disabled={busy} value={g.data.dataset_id ?? ''} onChange={(e) => run(async () => {
                await put(`/v1/agents/${ag.agent_id}/regression-dataset`, { dataset_id: e.target.value || null }); toast('Regression dataset saved'); g.reload();
              }, (x) => toast(x.message, true))}>
                <option value="">None</option>{sets.data.items.map((d: any) => <option key={d.dataset_id} value={d.dataset_id}>{d.name}</option>)}
              </select>
            </Field>
          )}
        </div>
      )}
    </Card>
  );
}
