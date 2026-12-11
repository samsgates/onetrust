import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { BarList, LineChart } from '../components/charts';
import { Page } from '../components/Layout';
import { PeriodSelect } from '../components/PeriodSelect';
import { Card, Empty, ErrorBox, Loading, Pill, Stat, StatusPill } from '../components/ui';
import { qs } from '../lib/api';
import { currentPeriod, monthLabel, money, pct, platformLabel } from '../lib/format';
import { useApi } from '../lib/useApi';

const COMPONENT_LABELS: Record<string, string> = { model: 'Model', cloud: 'Cloud', licence: 'Licence', hitl: 'People in the loop', platform: 'Platform', build: 'Build' };

export default function Overview() {
  const trend = useApi<any>('/v1/value/trend?months=12');
  const [period, setPeriod] = useState<string | null>(null);
  // Open on the latest period that has ledger data.
  useEffect(() => {
    if (period || !trend.data && !trend.error) return;
    const items = trend.data?.items ?? [];
    const cur = currentPeriod();
    setPeriod(items.some((i: any) => i.period === cur) || !items.length ? cur : items[items.length - 1].period);
  }, [trend.data, trend.error, period]);
  const ov = useApi<any>(period ? `/v1/overview${qs({ period })}` : null);
  const bu = useApi<any>(period ? `/v1/value/rollups${qs({ period, group_by: 'bu' })}` : null);
  const nav = useNavigate();
  const d = ov.data;
  const comp = d?.cost?.by_component ?? {};
  const compTotal = Object.values(comp).reduce((s: number, v: any) => s + Number(v), 0) || 1;
  const change = (a: number, b: number) => (b ? (a - b) / Math.abs(b) : null);
  const items = trend.data?.items ?? [];
  const ratio = d && d.cost.value > 0 ? d.benefit.value / d.cost.value : null;

  return (
    <Page title="Executive overview" sub={period ? `${monthLabel(period)} · All business units` : ''} actions={period && <PeriodSelect value={period} onChange={setPeriod} />}>
      <ErrorBox error={ov.error ?? trend.error} onRetry={ov.reload} />
      {!d ? <Loading rows={6} /> : (
        <>
          <div className="grid g4">
            <Stat large label={`Net value, ${monthLabel(d.period)}${d.through && d.days_elapsed < d.days_in_month ? ' to date' : ''}`} value={money(d.net_value.value, 'USD', true)}
              tone={d.net_value.value < 0 ? 'neg' : undefined}
              note={<>{d.net_value.pct_target !== null ? `${pct(d.net_value.pct_target)} of target` : 'No target yet'}{change(d.net_value.value, d.net_value.previous) !== null ? ` · ${change(d.net_value.value, d.net_value.previous)! >= 0 ? 'up' : 'down'} ${pct(Math.abs(change(d.net_value.value, d.net_value.previous)!))} on last month` : ''}</>} />
            <Stat label="Measured benefit" value={money(d.benefit.value, 'USD', true)} note={d.net_value.confidence !== null ? `Confidence ${Number(d.net_value.confidence).toFixed(2)}` : 'No measured benefit yet'} />
            <Stat label="Total AI cost" value={money(d.cost.value, 'USD', true)} note={Object.entries(comp).map(([k, v]) => `${COMPONENT_LABELS[k] ?? k} ${pct(Number(v) / compTotal)}`).join(' · ') || 'No cost lines yet'} />
            <Stat label="Agents under management" value={d.agents.total.toLocaleString()} note={`${d.agents.unregistered.toLocaleString()} discovered, not yet registered`} />
          </div>
          <div className="grid g-2-1">
            <Card title={ratio ? `Benefit ${ratio >= 1 ? 'exceeds' : 'is below'} cost${ratio >= 1 ? ` by ${ratio.toFixed(1)} times` : ''}` : 'Value trend'}>
              {items.length ? (
                <LineChart ariaLabel="Benefit, cost and net value by month" labels={items.map((i: any) => i.period.slice(2))} format={(v) => money(v, 'USD', true)}
                  series={[{ name: 'Benefit', values: items.map((i: any) => i.benefit), color: 'var(--pos)' }, { name: 'Cost', values: items.map((i: any) => i.cost), color: 'var(--neg)' },
                    { name: 'Net value', values: items.map((i: any) => i.net_value), color: 'var(--tx)', area: true }, { name: 'Target', values: items.map((i: any) => i.target ?? null), color: 'var(--t2)', dashed: true }]} />
              ) : <Empty>No ledger entries yet. Approve an intent contract and the value engine posts daily entries.</Empty>}
            </Card>
            <Card title="Net value by business unit">
              {bu.data?.items?.length ? <BarList items={bu.data.items.map((b: any) => ({ label: b.bu ?? 'Unassigned', value: b.net_value }))} format={(v) => money(v, 'USD', true)} /> : <Empty>No value posted for this period.</Empty>}
            </Card>
          </div>
          <div className="grid g-2-1">
            <Card flush title="Agents to act on this month" actions={<Link to="/agents" className="btn sm">All agents</Link>}>
              <div className="table-wrap">
                <table className="t">
                  <thead><tr><th>Agent</th><th>Platform</th><th className="right">Net value / month</th><th className="right">Of target</th><th>Status</th><th>Top fix</th></tr></thead>
                  <tbody>
                    {d.agents_to_act_on.length === 0 && <tr><td colSpan={6}><Empty>Nothing needs attention.</Empty></td></tr>}
                    {d.agents_to_act_on.map((a: any) => (
                      <tr key={a.agent_id} className="clickable" onClick={() => nav(`/agents/${a.agent_id}`)}>
                        <td><strong>{a.name}</strong><div className="muted small">{a.business_unit}</div></td>
                        <td>{platformLabel(a.platform)}</td>
                        <td className={`right num ${a.net_value < 0 ? 'neg' : ''}`}>{money(a.net_value)}</td>
                        <td className="right num">{a.target ? pct(a.net_value / a.target) : '—'}</td>
                        <td><StatusPill status={a.status} /></td>
                        <td className="small">{a.top_fix ? <>{a.top_fix}{a.fix_value ? <span className="pos"> +{money(a.fix_value)}</span> : null}</> : <span className="muted">—</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
            <Card title="Critical findings" actions={<Pill tone={d.critical_findings.length ? 'neg' : 'pos'}>{d.critical_findings.length} open</Pill>}>
              {d.critical_findings.length === 0 ? <Empty>No critical findings.</Empty> : d.critical_findings.map((f: any) => (
                <div key={f.finding_id} className="list-row">
                  <div className="stack" style={{ gap: 2, flex: 1 }}><strong>{f.title}</strong><span className="muted small">{f.agent_name ?? 'Estate'} · {f.type?.replace(/_/g, ' ')}</span></div>
                  <Link to={`/change?finding=${f.finding_id}`} className="btn sm">Open</Link>
                </div>
              ))}
            </Card>
          </div>
        </>
      )}
    </Page>
  );
}
