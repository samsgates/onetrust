import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Bar, Card, Chips, Combobox, Empty, ErrorBox, Loading, Modal, Stat, StatusPill, type SelectOption } from '../components/ui';
import { LineChart } from '../components/charts';
import { Page } from '../components/Layout';
import { SessionsTable } from '../components/SessionView';
import { QualityPanel } from '../components/Quality';
import { DatasetsPanel } from '../components/Datasets';
import { TraceView, traceUrl } from '../components/TraceView';
import { qs } from '../lib/api';
import { compact, money, ms, num, pct, platformLabel, time } from '../lib/format';
import { useApi } from '../lib/useApi';

const change = (v: number | null | undefined) => (v === null || v === undefined ? undefined : `${v > 0 ? '+' : ''}${pct(v)} vs previous window`);

export default function Observe() {
  const [hours, setHours] = useState('24');
  const [agentId, setAgentId] = useState('');
  const [status, setStatus] = useState('');
  const [trace, setTrace] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  const view = (['sessions', 'quality', 'datasets'] as const).find((v) => v === params.get('view')) ?? 'runs';
  const bucket = Number(hours) > 48 ? 'day' : 'hour';
  const allAgents = useApi<any>('/v1/agents?limit=200&sort=name');
  const s = useApi<any>(`/v1/telemetry/summary${qs({ hours, agent_id: agentId || undefined })}`, [hours, agentId]);
  const ts = useApi<any>(`/v1/telemetry/timeseries${qs({ hours, bucket, agent_id: agentId || undefined })}`, [hours, agentId]);
  const cov = useApi<any>('/v1/telemetry/coverage');
  const ag = useApi<any>(`/v1/telemetry/agents${qs({ hours, agent_id: agentId || undefined })}`, [hours, agentId]);
  const runs = useApi<any>(`/v1/telemetry/runs${qs({ hours, limit: 50, status: status || undefined, agent_id: agentId || undefined })}`, [hours, status, agentId]);
  const d = s.data;
  const items = ts.data?.items ?? [];

  const agentOptions = useMemo<SelectOption[]>(() => (allAgents.data?.items ?? []).map((a: any) => ({
    value: a.agent_id,
    label: a.name,
    hint: platformLabel(a.platform),
  })), [allAgents.data]);

  return (
    <Page title="Observe" sub="Runs, latency, tokens and quality from OpenTelemetry traces across every platform"
      actions={<>
        <div style={{ width: 220 }}>
          <Combobox value={agentId} onChange={setAgentId} options={agentOptions} placeholder="Agent: All" ariaLabel="Filter telemetry by agent" />
        </div>
        <Chips value={hours} onChange={setHours} options={[{ key: '1', label: '1 h' }, { key: '24', label: '24 h' }, { key: '168', label: '7 days' }, { key: '720', label: '30 days' }]} />
      </>}>
      <ErrorBox error={s.error} onRetry={s.reload} />
      {d && !d.telemetry_available && <div className="banner warn">Telemetry storage is not reachable or has no data yet. Point your agents' OpenTelemetry exporter at the ingest endpoint to see runs here.</div>}
      <div className="grid g4">
        <Stat label="Runs" value={d ? compact(d.runs) : '—'} note={change(d?.runs_change)} />
        <Stat label="Success rate" value={d ? pct(d.success_rate, 1) : '—'} note={d?.previous_success_rate != null ? `was ${pct(d.previous_success_rate, 1)}` : undefined} />
        <Stat label="p95 latency" value={d ? ms(d.p95_ms) : '—'} note={d?.previous_p95_ms != null ? `was ${ms(d.previous_p95_ms)}` : undefined} />
        <Stat label="Tokens" value={d ? compact(d.tokens) : '—'} note={d ? `${money(d.cost)} model cost` : undefined} />
      </div>
      <div className="grid g-2-1">
        <Card title="Runs and errors">
          {!ts.data ? <Loading /> : items.length === 0 ? <Empty>No runs in this window.</Empty> : (
            <LineChart ariaLabel="Runs and errors over time" labels={items.map((i: any) => String(i.t).slice(bucket === 'day' ? 5 : 11, bucket === 'day' ? 10 : 16))}
              series={[{ name: 'Runs', values: items.map((i: any) => i.runs), area: true }, { name: 'Errors', values: items.map((i: any) => i.errors), color: 'var(--neg)' }]} />
          )}
        </Card>
        <Card title="Signal coverage" actions={cov.data && <span className="muted small">{cov.data.active_agents} active agents</span>}>
          {!cov.data ? <Loading /> : <div className="stack">{cov.data.signals.map((x: any) => (
            <div key={x.signal} className="stack" style={{ gap: 4 }}><div className="row small"><span className="grow">{x.signal}</span><strong>{x.agents}</strong><span className="muted">{pct(x.share)}</span></div><Bar value={x.share} tone={x.share >= 0.8 ? 'pos' : x.share >= 0.4 ? 'warn' : 'neg'} /></div>
          ))}</div>}
        </Card>
      </div>
      <Card flush title="By agent">
        {!ag.data ? <div style={{ padding: 20 }}><Loading /></div> : ag.data.items.length === 0 ? <Empty>No agent telemetry in this window.</Empty> : (
          <div className="table-wrap"><table className="t">
            <thead><tr><th>Agent</th><th className="right">Runs</th><th className="right">Error rate</th><th className="right">p95</th><th className="right">Tokens</th><th className="right">Cost</th><th className="right">Quality</th></tr></thead>
            <tbody>{ag.data.items.map((a: any) => (
              <tr key={a.agent_id}><td><Link to={`/agents/${a.agent_id}?tab=telemetry`}>{a.name ?? a.agent_id.slice(0, 8)}</Link></td><td className="right num">{num(a.runs)}</td>
                <td className="right num">{pct(a.success_rate == null ? null : 1 - a.success_rate, 1)}</td><td className="right num">{ms(a.p95_ms)}</td><td className="right num">{compact(a.tokens)}</td><td className="right num">{money(a.cost)}</td><td className="right num">{a.quality == null ? '—' : num(a.quality, 2)}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </Card>
      <div className="row"><Chips value={view} onChange={(v) => setParams(v === 'runs' ? {} : { view: v })} options={[{ key: 'runs', label: 'Runs' }, { key: 'sessions', label: 'Sessions' }, { key: 'quality', label: 'Quality' }, { key: 'datasets', label: 'Datasets' }]} /></div>
      {view === 'datasets' && <DatasetsPanel agentId={agentId || undefined} />}
      {view === 'quality' && <QualityPanel hours={hours} agentId={agentId || undefined} />}
      {view === 'sessions' && <SessionsTable hours={hours} agentId={agentId || undefined} />}
      {view === 'runs' && <Card flush title="Recent runs" actions={<Chips value={status} onChange={setStatus} options={[{ key: '', label: 'All' }, { key: 'ok', label: 'OK' }, { key: 'error', label: 'Errors' }]} />}>
        {!runs.data ? <div style={{ padding: 20 }}><Loading /></div> : runs.data.items.length === 0 ? <Empty>No runs.</Empty> : (
          <div className="table-wrap"><table className="t">
            <thead><tr><th>Start</th><th>Status</th><th>Model</th><th className="right">Duration</th><th className="right">Tokens</th><th className="right">Tool calls</th><th className="right">Cost</th><th>Outcome</th><th>Session</th></tr></thead>
            <tbody>{runs.data.items.map((r: any) => (
              <tr key={r.run_id} className="clickable" onClick={() => setTrace(r.trace_id)}><td className="mono small">{time(r.start_ts)}</td><td><StatusPill status={r.status === 'ok' ? 'healthy' : 'error'} label={r.status === 'ok' ? 'OK' : r.error_type || 'Error'} /></td>
                <td className="mono small">{r.model || '—'}</td><td className="right num">{ms(r.duration_ms)}</td><td className="right num">{compact(r.total_tokens)}</td><td className="right num">{num(r.tool_calls)}</td><td className="right num">{money(r.cost, 'USD')}</td><td className="mono small">{r.outcome_ref || '—'}</td><td className="mono small" title={r.session_id || undefined}>{r.session_id ? r.session_id.slice(0, 12) : '—'}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </Card>}
      {trace && <Modal wide title="Trace" onClose={() => setTrace(null)}><TraceView traceId={trace} /><div className="row" style={{ marginTop: 8 }}><Link className="btn sm" to={traceUrl(trace)}>Open as page</Link></div></Modal>}
    </Page>
  );
}
