import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Bar, Card, Empty, ErrorBox, Loading, Modal, Field, Pill, Stat, StatusPill } from '../components/ui';
import { StackedBar } from '../components/charts';
import { Page } from '../components/Layout';
import { PeriodSelect } from '../components/PeriodSelect';
import { api, put } from '../lib/api';
import { currentPeriod, dateTime, money, num, pct, platformLabel, titleCase } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

const COMP_COLORS = ['var(--tx)', 'var(--info)', 'var(--t2)', 'var(--warn)', 'var(--pos)', 'var(--bd)'];
const IMPORT_SOURCES = [
  { value: 'focus', label: 'Source: FOCUS CSV' },
  { value: 'aws', label: 'Source: AWS' },
  { value: 'azure', label: 'Source: Azure' },
  { value: 'gcp', label: 'Source: Google Cloud' },
  { value: 'openai', label: 'Source: OpenAI' },
  { value: 'anthropic', label: 'Source: Anthropic' },
];

export default function Cost() {
  const [period, setPeriod] = useState(currentPeriod());
  const [importSource, setImportSource] = useState('focus');
  const s = useApi<any>(`/v1/costs/summary?period=${period}`, [period]);
  const plat = useApi<any>(`/v1/costs/by-platform?period=${period}`, [period]);
  const budgets = useApi<any>(`/v1/costs/budgets?period=${period}`, [period]);
  const agents = useApi<any>(`/v1/costs/agents?period=${period}`, [period]);
  const imports = useApi<any>('/v1/costs/imports');
  const [budget, setBudget] = useState<any>(null);
  const { can } = useSession();
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const d = s.data;
  const upload = async (file: File) => {
    try {
      const r = await api<any>(`/v1/costs/imports?source=${encodeURIComponent(importSource)}&file_name=${encodeURIComponent(file.name)}`, { method: 'POST', body: await file.text(), headers: { 'content-type': 'text/csv' } });
      toast(`Loaded ${num(r.rows_loaded)} rows, ${num(r.rows_unallocated)} unallocated`);
      imports.reload(); s.reload(); agents.reload();
    } catch (e) { toast((e as Error).message, true); }
  };
  return (
    <Page title="Cost and FinOps" sub="Model, cloud, licence and people costs allocated to each agent, reconciled to invoices"
      actions={<>
        <PeriodSelect value={period} onChange={setPeriod} />
        {can('costs:write') && (
          <>
            <select className="input" style={{ width: 175 }} value={importSource} onChange={(e) => setImportSource(e.target.value)} aria-label="Import source">
              {IMPORT_SOURCES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
            <input ref={fileRef} type="file" accept=".csv,text/csv" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = ''; }} />
            <button className="btn" onClick={() => fileRef.current?.click()}>Import CSV</button>
          </>
        )}
      </>}>
      <ErrorBox error={s.error} onRetry={s.reload} />
      <div className="grid g4">
        <Stat label="Spend this month" value={d ? money(d.spend_mtd) : '—'} note={d ? `of ${money(d.budget_monthly)} budget` : undefined} />
        <Stat label="Forecast for the month" value={d ? money(d.forecast_month) : '—'} tone={d && d.forecast_month > d.budget_monthly ? 'neg' : undefined} />
        <Stat label="Allocated to an agent" value={d ? pct(d.allocated_share) : '—'} note={d ? `${money(d.unallocated_amount)} unallocated` : undefined} tone={d && d.allocated_share != null && d.allocated_share < 0.9 ? 'warn' : undefined} />
        <Stat label="Cost per outcome" value={d ? money(d.cost_per_outcome, 'USD') : '—'} note={d ? `${num(d.outcomes)} outcomes` : undefined} />
      </div>
      <div className="grid g-2-1">
        <Card title="Cost by component">
          {!d ? <Loading /> : d.by_component.length === 0 ? <Empty>No costs in this period yet.</Empty> : <StackedBar format={(v) => money(v)} parts={d.by_component.map((c: any, i: number) => ({ label: titleCase(c.component), value: c.amount, color: COMP_COLORS[i % COMP_COLORS.length] }))} />}
          {d && <div className="row small muted" style={{ marginTop: 12 }}>{d.caps.with_cap} agents have a cost cap · {d.caps.near_cap} near it · {d.caps.over_cap} over it</div>}
        </Card>
        <Card flush title="Budgets by business unit">
          {!budgets.data ? <div style={{ padding: 20 }}><Loading /></div> : (
            <div className="list">{budgets.data.items.map((b: any) => {
              const used = b.budget_monthly ? b.spend_mtd / b.budget_monthly : 0;
              return <div key={b.bu_id} className="list-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                <div className="row small"><strong className="grow">{b.name}</strong><span className="num">{money(b.spend_mtd)} of {money(b.budget_monthly)}</span>{can('costs:write') && <button className="btn sm ghost" onClick={() => setBudget(b)}>Edit</button>}</div>
                <Bar value={Math.min(1, used)} tone={used > 1 ? 'neg' : used > 0.85 ? 'warn' : 'pos'} />
              </div>;
            })}</div>
          )}
        </Card>
      </div>
      <Card flush title="By platform" actions={<span className="muted small">Metered usage checked against provider invoices</span>}>
        {!plat.data ? <div style={{ padding: 20 }}><Loading /></div> : (
          <div className="grid g2" style={{ padding: 16 }}>
            <div>{plat.data.items.length === 0 ? <Empty>No platform costs.</Empty> : <table className="t"><thead><tr><th>Platform</th><th className="right">Agents</th><th className="right">Cost</th><th className="right">Net value</th></tr></thead>
              <tbody>{plat.data.items.map((p: any) => <tr key={p.platform}><td>{platformLabel(p.platform)}</td><td className="right num">{p.agents}</td><td className="right num">{money(Number(p.cost))}</td><td className="right num">{money(Number(p.net_value))}</td></tr>)}</tbody></table>}</div>
            <div>{plat.data.reconciliation.length === 0 ? <Empty>No invoices imported for this period.</Empty> : <table className="t"><thead><tr><th>Provider</th><th className="right">Invoiced</th><th className="right">Metered</th><th className="right">Difference</th></tr></thead>
              <tbody>{plat.data.reconciliation.map((r: any) => <tr key={r.provider}><td>{r.provider}</td><td className="right num">{money(r.invoiced)}</td><td className="right num">{money(r.metered)}</td><td className="right">{r.flagged ? <Pill tone="warn">{pct(r.difference, 1)}</Pill> : <span className="num">{pct(r.difference, 1)}</span>}</td></tr>)}</tbody></table>}</div>
          </div>
        )}
      </Card>
      <Card flush title="Agents by cost">
        {!agents.data ? <div style={{ padding: 20 }}><Loading /></div> : agents.data.items.length === 0 ? <Empty>No allocated costs in this period.</Empty> : (
          <div className="table-wrap"><table className="t">
            <thead><tr><th>Agent</th><th>Platform</th><th className="right">Cost</th><th className="right">Cap</th><th className="right">Cost per outcome</th><th>Largest component</th></tr></thead>
            <tbody>{agents.data.items.map((a: any) => {
              const comps = Object.entries<any>(a.cost_by_component ?? {}).sort((x, y) => Number(y[1]) - Number(x[1]));
              const over = a.cost_cap_monthly && Number(a.cost) > Number(a.cost_cap_monthly);
              return <tr key={a.agent_id}><td><Link to={`/agents/${a.agent_id}?tab=value`}>{a.name}</Link></td><td>{platformLabel(a.platform)}</td><td className="right num">{money(Number(a.cost))}</td>
                <td className="right">{a.cost_cap_monthly ? (over ? <Pill tone="neg">{money(Number(a.cost_cap_monthly))}</Pill> : <span className="num">{money(Number(a.cost_cap_monthly))}</span>) : '—'}</td>
                <td className="right num">{money(a.cost_per_outcome == null ? null : Number(a.cost_per_outcome), 'USD')}</td><td className="small">{comps[0] ? `${titleCase(comps[0][0])} ${money(Number(comps[0][1]))}` : '—'}</td></tr>;
            })}</tbody>
          </table></div>
        )}
      </Card>
      <Card flush title="Imports">
        {!imports.data ? <div style={{ padding: 20 }}><Loading /></div> : imports.data.items.length === 0 ? <Empty>No imports yet.</Empty> : (
          <div className="table-wrap"><table className="t"><thead><tr><th>When</th><th>Source</th><th>File</th><th className="right">Rows</th><th className="right">Unallocated</th><th>Status</th></tr></thead>
            <tbody>{imports.data.items.map((i: any) => <tr key={i.import_id}><td className="small">{dateTime(i.created_at)}</td><td>{i.source}</td><td className="mono small">{i.file_name ?? i.format}</td><td className="right num">{num(i.rows_loaded)} / {num(i.rows_read)}</td><td className="right num">{num(i.rows_unallocated)}</td><td><StatusPill status={i.status} /></td></tr>)}</tbody></table></div>
        )}
      </Card>
      {budget && <EditBudget bu={budget} onClose={() => setBudget(null)} onDone={() => { setBudget(null); budgets.reload(); s.reload(); }} />}
    </Page>
  );
}

function EditBudget({ bu, onClose, onDone }: { bu: any; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState(String(bu.budget_monthly ?? 0));
  const toast = useToast();
  return (
    <Modal title={`Monthly budget: ${bu.name}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!(Number(v) >= 0)} onClick={async () => { try { await put(`/v1/costs/budgets/${bu.bu_id}`, { budget_monthly: Number(v) }); toast('Budget saved'); onDone(); } catch (e) { toast((e as Error).message, true); } }}>Save</button></>}>
      <Field label="Budget per month (reporting currency)"><input className="input" type="number" min={0} value={v} onChange={(e) => setV(e.target.value)} /></Field>
    </Modal>
  );
}
