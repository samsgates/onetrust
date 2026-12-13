import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Card, Empty, ErrorBox, Field, Loading, Modal, Pill, Stat, StatusPill, Tabs } from '../components/ui';
import { LineChart, Quadrant } from '../components/charts';
import { Page } from '../components/Layout';
import { PeriodSelect } from '../components/PeriodSelect';
import { download, post } from '../lib/api';
import { currentPeriod, date, money, num, pct, platformLabel } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

type TabKey = 'matrix' | 'waves' | 'duplicates' | 'forecast' | 'chargeback';
const QUADRANTS = ['Scale', 'Govern closely', 'Fix or retire', 'Retire candidates'];

export default function Portfolio() {
  const [tab, setTab] = useState<TabKey>('matrix');
  const [buFilter, setBuFilter] = useState('');
  const [platFilter, setPlatFilter] = useState('');
  const [quadFilter, setQuadFilter] = useState('');
  const matrix = useApi<any>('/v1/portfolio/matrix');
  const nav = useNavigate();
  const allItems: any[] = matrix.data?.items ?? [];

  const buNames = useMemo(() => Array.from(new Set(allItems.map((i) => i.business_unit).filter(Boolean))).sort() as string[], [allItems]);
  const platforms = useMemo(() => Array.from(new Set(allItems.map((i) => i.platform).filter(Boolean))).sort() as string[], [allItems]);
  const items = useMemo(() => allItems.filter((i) => {
    if (buFilter && i.business_unit !== buFilter) return false;
    if (platFilter && i.platform !== platFilter) return false;
    if (quadFilter && i.quadrant !== quadFilter) return false;
    return true;
  }), [allItems, buFilter, platFilter, quadFilter]);
  const count = (q: string) => items.filter((i: any) => i.quadrant === q).length;
  const hasMatrixFilters = Boolean(buFilter || platFilter || quadFilter);

  return (
    <Page title="Portfolio" sub="Value against cost and risk for every agent, onboarding waves, duplicates and forecasts">
      <ErrorBox error={matrix.error} onRetry={matrix.reload} />
      <div className="grid g4">
        <Stat label="Scale" value={matrix.data ? num(count('Scale')) : '—'} note="Positive value, low risk" tone="pos" />
        <Stat label="Govern closely" value={matrix.data ? num(count('Govern closely')) : '—'} note="Positive value, high risk" />
        <Stat label="Fix or retire" value={matrix.data ? num(count('Fix or retire')) : '—'} note="Low risk, value not proven" tone={count('Fix or retire') ? 'warn' : undefined} />
        <Stat label="Retire candidates" value={matrix.data ? num(count('Retire candidates')) : '—'} note="High risk without value" tone={count('Retire candidates') ? 'neg' : undefined} />
      </div>
      <Tabs value={tab} onChange={setTab} tabs={[{ key: 'matrix', label: 'Value matrix' }, { key: 'waves', label: 'Waves' }, { key: 'duplicates', label: 'Duplicates' }, { key: 'forecast', label: 'Forecast' }, { key: 'chargeback', label: 'Chargeback' }]} />
      {tab === 'matrix' && (
        <>
          <Card title="Net value against risk" actions={
            <div className="row" style={{ gap: 8 }}>
              <select className="input" style={{ width: 165 }} value={buFilter} onChange={(e) => setBuFilter(e.target.value)} aria-label="Business unit">
                <option value="">Unit: All</option>
                {buNames.map((b) => <option key={b} value={b}>{b}</option>)}
              </select>
              <select className="input" style={{ width: 160 }} value={platFilter} onChange={(e) => setPlatFilter(e.target.value)} aria-label="Platform">
                <option value="">Platform: All</option>
                {platforms.map((p) => <option key={p} value={p}>{platformLabel(p)}</option>)}
              </select>
              <select className="input" style={{ width: 170 }} value={quadFilter} onChange={(e) => setQuadFilter(e.target.value)} aria-label="Quadrant">
                <option value="">Quadrant: All</option>
                {QUADRANTS.map((q) => <option key={q} value={q}>{q}</option>)}
              </select>
              {hasMatrixFilters && <button className="btn sm ghost" onClick={() => { setBuFilter(''); setPlatFilter(''); setQuadFilter(''); }}>Clear</button>}
            </div>
          }>
            {!matrix.data ? <Loading /> : items.length === 0 ? <Empty>No agents match these filters.</Empty> : <Quadrant onPick={(id) => nav(`/agents/${id}`)} points={items.map((i: any) => ({ id: i.agent_id, label: i.name, x: Number(i.risk_score), y: Number(i.net_value_monthly), quadrant: i.quadrant }))} />}
          </Card>
          <Card flush>
            <div className="table-wrap"><table className="t"><thead><tr><th>Agent</th><th>Platform</th><th>Business unit</th><th>Tier</th><th className="right">Risk score</th><th className="right">Cost / month</th><th className="right">Net value / month</th><th>Quadrant</th></tr></thead>
              <tbody>
                {items.length === 0 && <tr><td colSpan={8}><Empty>No agents match these filters.</Empty></td></tr>}
                {items.map((i: any) => (
                  <tr key={i.agent_id} className="clickable" onClick={() => nav(`/agents/${i.agent_id}`)}><td><strong>{i.name}</strong>{!i.has_contract && <div className="muted small">No value contract</div>}</td><td>{platformLabel(i.platform)}</td><td>{i.business_unit ?? '—'}</td><td>{i.risk_tier}</td><td className="right num">{num(Number(i.risk_score))}</td>
                    <td className="right num">{money(Number(i.cost_monthly))}</td><td className={`right num ${Number(i.net_value_monthly) < 0 ? 'neg' : ''}`}>{money(Number(i.net_value_monthly))}</td><td><Pill tone={i.quadrant === 'Scale' ? 'pos' : i.quadrant === 'Retire candidates' ? 'neg' : i.quadrant === 'Fix or retire' ? 'warn' : undefined}>{i.quadrant}</Pill></td></tr>
                ))}
              </tbody></table></div>
          </Card>
        </>
      )}
      {tab === 'waves' && <Waves />}
      {tab === 'duplicates' && <Duplicates />}
      {tab === 'forecast' && <Forecast />}
      {tab === 'chargeback' && <Chargeback />}
    </Page>
  );
}

function Waves() {
  const waves = useApi<any>('/v1/waves');
  const [creating, setCreating] = useState(false);
  const { can } = useSession();
  return (
    <Card flush title="Onboarding waves" actions={can('portfolio:write') && <button className="btn sm primary" onClick={() => setCreating(true)}>New wave</button>}>
      {!waves.data ? <div style={{ padding: 20 }}><Loading /></div> : waves.data.items.length === 0 ? <Empty>No waves planned.</Empty> : (
        <div className="table-wrap"><table className="t"><thead><tr><th>Wave</th><th>Status</th><th>Start</th><th>Intake due</th><th>Review</th><th className="right">Agents</th><th className="right">Live</th><th className="right">With contract</th></tr></thead>
          <tbody>{waves.data.items.map((w: any) => (
            <tr key={w.wave_id}><td><strong>{w.name}</strong><div className="muted small">{w.description}</div></td><td><StatusPill status={w.status} /></td><td className="small">{date(w.planned_start)}</td><td className="small">{date(w.intake_due)}</td><td className="small">{date(w.review_date)}</td>
              <td className="right num">{w.members}</td><td className="right num">{w.live}</td><td className="right num">{w.with_contract} <span className="muted">({pct(w.members ? w.with_contract / w.members : 0)})</span></td></tr>
          ))}</tbody></table></div>
      )}
      {creating && <NewWave onClose={() => setCreating(false)} onDone={() => { setCreating(false); waves.reload(); }} />}
    </Card>
  );
}

function NewWave({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ name: '', description: '', planned_start: '', intake_due: '', monitor_start: '', review_date: '' });
  const toast = useToast();
  const clean = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v === '' && k !== 'description' ? null : v]));
  return (
    <Modal title="New onboarding wave" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={f.name.trim().length < 2} onClick={async () => { try { await post('/v1/waves', clean); toast('Wave created'); onDone(); } catch (e) { toast((e as Error).message, true); } }}>Create</button></>}>
      <Field label="Name"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
      <Field label="Description"><input className="input" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
      <div className="grid g2">
        {(['planned_start', 'intake_due', 'monitor_start', 'review_date'] as const).map((k) => <Field key={k} label={k.replace('_', ' ').replace(/^\w/, (c) => c.toUpperCase())}><input className="input" type="date" value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></Field>)}
      </div>
    </Modal>
  );
}

function Duplicates() {
  const d = useApi<any>('/v1/portfolio/duplicates');
  const { can } = useSession();
  const toast = useToast();
  const [threshold, setThreshold] = useState('0.85');
  const [busy, setBusy] = useState(false);
  return (
    <Card flush title="Likely duplicates" actions={can('portfolio:write') && (
      <div className="row" style={{ gap: 8 }}>
        <select className="input" style={{ width: 175 }} value={threshold} onChange={(e) => setThreshold(e.target.value)} aria-label="Similarity threshold">
          <option value="0.7">Threshold: 0.70 (Broad)</option>
          <option value="0.8">Threshold: 0.80 (Balanced)</option>
          <option value="0.85">Threshold: 0.85 (Tight)</option>
          <option value="0.9">Threshold: 0.90 (Strict)</option>
          <option value="0.95">Threshold: 0.95 (Near-exact)</option>
        </select>
        <button className="btn sm" disabled={busy} onClick={async () => { setBusy(true); try { const r = await post('/v1/portfolio/duplicates', { threshold: Number(threshold) }); toast(`${r.clusters.length} clusters found`); d.reload(); } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); } }}>{busy ? 'Scanning…' : 'Scan now'}</button>
      </div>
    )}>
      {!d.data ? <div style={{ padding: 20 }}><Loading /></div> : d.data.items.length === 0 ? <Empty>No duplicate clusters. Scan compares purpose, description and tools across all agents.</Empty> : (
        <div className="list">{d.data.items.map((c: any) => (
          <div key={c.finding_id} className="list-row"><div className="grow"><strong>{(c.agents ?? []).map((a: any) => a.name).join(', ')}</strong><div className="muted small">{(c.agents ?? []).map((a: any) => platformLabel(a.platform)).join(' · ')}</div></div><Pill tone="warn">similarity {num(c.metrics?.similarity, 2)}</Pill></div>
        ))}</div>
      )}
    </Card>
  );
}

function Forecast() {
  const f = useApi<any>('/v1/portfolio/forecast');
  if (!f.data) return <Card><Loading /></Card>;
  const h = f.data.history as any[];
  const labels = [...h.map((x) => x.period), ...f.data.cost.map((x: any) => x.period)];
  const pad = (arr: (number | null)[], before: number, after: number) => [...Array(before).fill(null), ...arr, ...Array(after).fill(null)];
  const fc = f.data.cost.length;
  return (
    <Card title="Three month forecast" actions={f.data.method && <span className="muted small mono">{f.data.method}</span>}>
      {f.data.note ? <Empty>{f.data.note}. {h.length} closed month{h.length === 1 ? '' : 's'} so far.</Empty> : (
        <LineChart ariaLabel="Cost and net value, history and forecast" labels={labels} format={(v) => money(v, 'USD', true)} series={[
          { name: 'Cost', values: pad(h.map((x) => Number(x.cost)), 0, fc) },
          { name: 'Net value', values: pad(h.map((x) => Number(x.net_value)), 0, fc), color: 'var(--pos)' },
          { name: 'Cost forecast', values: pad(f.data.cost.map((x: any) => x.mean), h.length, 0), dashed: true },
          { name: 'Net value forecast', values: pad(f.data.net_value.map((x: any) => x.mean), h.length, 0), dashed: true, color: 'var(--pos)' },
          { name: 'Net value low (80 %)', values: pad(f.data.net_value.map((x: any) => x.lower), h.length, 0), dashed: true, color: 'var(--t2)' },
        ]} />
      )}
    </Card>
  );
}

function Chargeback() {
  const [period, setPeriod] = useState(currentPeriod(-1));
  const c = useApi<any>(`/v1/portfolio/chargeback?period=${period}`, [period]);
  const toast = useToast();
  return (
    <Card flush title="Chargeback by business unit" actions={<div className="row"><PeriodSelect value={period} onChange={setPeriod} /><button className="btn sm" onClick={() => download(`/v1/portfolio/chargeback?period=${period}&format=csv`, `chargeback-${period}.csv`).catch((e) => toast(e.message, true))}>Export CSV</button></div>}>
      {!c.data ? <div style={{ padding: 20 }}><Loading /></div> : c.data.items.length === 0 ? <Empty>No costs for this period.</Empty> : (
        <div className="table-wrap"><table className="t"><thead><tr><th>Business unit</th><th>Cost centre</th><th className="right">Agents</th><th className="right">Model</th><th className="right">Cloud</th><th className="right">Licence</th><th className="right">People</th><th className="right">Total cost</th><th className="right">Net value</th></tr></thead>
          <tbody>{c.data.items.map((r: any) => (
            <tr key={r.business_unit}><td><strong>{r.business_unit}</strong></td><td className="mono small">{r.cost_centre || '—'}</td><td className="right num">{r.agents}</td>
              {['model', 'cloud', 'licence', 'hitl', 'cost', 'net_value'].map((k) => <td key={k} className="right num">{money(r[k] == null ? null : Number(r[k]))}</td>)}</tr>
          ))}</tbody></table></div>
      )}
    </Card>
  );
}
