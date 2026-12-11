import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { LineChart } from '../components/charts';
import { Page } from '../components/Layout';
import { TraceView } from '../components/TraceView';
import { Bar, Card, Confirm, Empty, ErrorBox, Field, Loading, Modal, Pill, StatusPill, Tabs } from '../components/ui';
import { del, post, qs } from '../lib/api';
import { categoryLabel, compact, currentPeriod, date, dateTime, money, monthLabel, ms, num, pct, platformLabel, signedMoney, time } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

type TabKey = 'overview' | 'value' | 'governance' | 'guardrails' | 'telemetry' | 'changes' | 'versions' | 'audit';
const TABS: { key: TabKey; label: string }[] = [
  { key: 'overview', label: 'Overview' }, { key: 'value', label: 'Value' }, { key: 'governance', label: 'Governance' }, { key: 'guardrails', label: 'Guardrails' },
  { key: 'telemetry', label: 'Telemetry' }, { key: 'changes', label: 'Changes' }, { key: 'versions', label: 'Versions' }, { key: 'audit', label: 'Audit' }
];
const COMP: Record<string, string> = { hitl: 'People in the loop', build: 'Build, amortised', model: 'Model tokens', licence: 'Licence share', cloud: 'Cloud compute', platform: 'Platform share' };
const AUTONOMY = ['suggests only', 'acts with approval', 'acts within bounds', 'acts freely'];
const NEXT_STATES: Record<string, string[]> = {
  Discovered: ['Intake', 'Retired'], Intake: ['Registered', 'Retired'], Registered: ['Approved', 'Retired'], Approved: ['Active', 'Paused', 'Retiring'],
  Active: ['Restricted', 'Paused', 'Retiring'], Restricted: ['Active', 'Paused', 'Retiring'], Paused: ['Active', 'Retiring'], Retiring: ['Retired']
};

export default function AgentDetail() {
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as TabKey) || 'overview';
  const a = useApi<any>(`/v1/agents/${id}`);
  const { can } = useSession();
  const toast = useToast();
  const [kill, setKill] = useState(false);
  const [transition, setTransition] = useState(false);
  const ag = a.data;
  if (a.error) return <Page title="Agent"><ErrorBox error={a.error} onRetry={a.reload} /></Page>;
  if (!ag) return <Page title="Agent"><Loading rows={8} /></Page>;
  const tone = ag.status === 'On target' ? 'pos' : ag.status === 'Below target' ? 'neg' : 'warn';
  return (
    <Page title={ag.name} sub={`${platformLabel(ag.platform)} · v${ag.current_version?.version_no ?? 1} · ${categoryLabel(ag.category)}`}
      actions={<>
        {ag.contract ? <Link className="btn" to={`/agents/${ag.agent_id}/ledger`}>Open ledger</Link> : can('contracts:write') && <Link className="btn" to={`/contracts/new?agent_id=${ag.agent_id}`}>Create contract</Link>}
        {can('agents:transition') && NEXT_STATES[ag.lifecycle_state] && <button className="btn" onClick={() => setTransition(true)}>Change state</button>}
        {can('killswitch:execute') && ag.lifecycle_state !== 'Paused' && ag.lifecycle_state !== 'Retired' && <button className="btn danger" onClick={() => setKill(true)}>Pause agent</button>}
      </>}>
      <div className="card stack lg">
        <div className="row">
          <StatusPill status={ag.lifecycle_state} />
          <Pill tone={ag.risk_tier === 1 ? 'neg' : ag.risk_tier === 2 ? 'warn' : undefined}>Tier {ag.risk_tier}{ag.risk_tier === 1 ? ' · critical' : ''}</Pill>
          <Pill>Autonomy {ag.autonomy_level} · {AUTONOMY[ag.autonomy_level] ?? ''}</Pill>
          <Pill>Depth {ag.integration_depth}</Pill>
          {ag.effective_policies?.length > 0 && <Pill tone="info">{ag.effective_policies.length} polic{ag.effective_policies.length === 1 ? 'y' : 'ies'}</Pill>}
        </div>
        <div className={`banner ${tone}`}><strong>{ag.status}:</strong>&nbsp;{ag.status_sentence}</div>
        <span className="muted small">Owner {ag.owner?.display_name ?? 'unassigned'}{ag.owner && ag.owner.status !== 'active' ? ` (${ag.owner.status})` : ''} · {ag.business_unit?.name ?? 'No business unit'} · Recertify by {date(ag.recertify_due)}{ag.last_run_at ? ` · Last run ${dateTime(ag.last_run_at)}` : ''}</span>
      </div>
      <Tabs tabs={TABS} value={tab} onChange={(k) => setParams({ tab: k })} />
      {tab === 'overview' && <OverviewTab ag={ag} />}
      {tab === 'value' && <ValueTab ag={ag} />}
      {tab === 'governance' && <GovernanceTab ag={ag} reload={a.reload} />}
      {tab === 'guardrails' && <GuardrailsTab ag={ag} />}
      {tab === 'telemetry' && <TelemetryTab ag={ag} />}
      {tab === 'changes' && <ChangesTab ag={ag} />}
      {tab === 'versions' && <VersionsTab ag={ag} />}
      {tab === 'audit' && <AuditTab ag={ag} />}
      {kill && <Confirm danger title={`Pause ${ag.name} everywhere`} confirmLabel="Pause agent" requireText={ag.name} onClose={() => setKill(false)}
        body={<p>The kill switch moves the agent to Paused, revokes its gateway keys, rebuilds the policy bundle so every gateway denies it, disables it on its platform where the connector has act scope, and opens an incident.</p>}
        onConfirm={async (reason) => {
          try { await post(`/v1/agents/${ag.agent_id}/kill`, { confirm_name: ag.name, reason: reason || 'Paused from the console' }); toast(`${ag.name} paused`); a.reload(); }
          catch (e) { toast((e as Error).message, true); }
        }} />}
      {transition && <TransitionDialog ag={ag} onClose={() => setTransition(false)} onDone={() => { setTransition(false); a.reload(); }} />}
    </Page>
  );
}

function TransitionDialog({ ag, onClose, onDone }: { ag: any; onClose: () => void; onDone: () => void }) {
  const [to, setTo] = useState(NEXT_STATES[ag.lifecycle_state]?.[0] ?? '');
  const [reason, setReason] = useState('');
  const [missing, setMissing] = useState<string[]>([]);
  const toast = useToast();
  return (
    <Modal title="Change lifecycle state" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!to} onClick={async () => {
      try { await post(`/v1/agents/${ag.agent_id}/transitions`, { to, reason: reason || undefined }); toast(`Moved to ${to}`); onDone(); }
      catch (e: any) { setMissing(e.problem?.missing ?? []); toast(e.message, true); }
    }}>Move</button></>}>
      <Field label="New state"><select className="input" value={to} onChange={(e) => setTo(e.target.value)}>{(NEXT_STATES[ag.lifecycle_state] ?? []).map((s) => <option key={s}>{s}</option>)}</select></Field>
      <Field label="Reason"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      {missing.length > 0 && <div className="banner warn"><div><strong>Guards not met</strong><ul>{missing.map((m) => <li key={m}>{m}</li>)}</ul></div></div>}
    </Modal>
  );
}

function useValuePeriod(agentId: string) {
  const cur = currentPeriod();
  const [period, setPeriod] = useState(cur);
  const v = useApi<any>(`/v1/agents/${agentId}/value${qs({ period })}`);
  // Fall back to last month when this month has nothing posted yet.
  useEffect(() => { if (v.data && period === cur && v.data.benefit === 0 && v.data.cost === 0) setPeriod(currentPeriod(-1)); }, [v.data, period, cur]);
  return { v, period, setPeriod };
}

function OverviewTab({ ag }: { ag: any }) {
  const { v, period } = useValuePeriod(ag.agent_id);
  const h = useApi<any>(`/v1/agents/${ag.agent_id}/health`);
  const val = v.data;
  const comps = Object.entries(val?.cost_by_component ?? {}).sort((x: any, y: any) => y[1] - x[1]);
  const cap = ag.contract?.cost_cap_monthly;
  const runCost = Number(val?.cost_by_component?.model ?? 0) + Number(val?.cost_by_component?.cloud ?? 0);
  const kpi = Object.keys(val?.benefit_by_kpi ?? {})[0];
  return (
    <div className="stack lg">
      <div className="grid g-2-1">
        <Card title={`Value, ${monthLabel(period)}`} actions={<Link className="btn sm" to={`/agents/${ag.agent_id}/ledger`}>Show evidence</Link>}>
          {!val ? <Loading /> : !ag.contract ? <Empty>No intent contract yet. <Link to={`/contracts/new?agent_id=${ag.agent_id}`}>Create one</Link> to start measuring value.</Empty> : (
            <div className="stack lg">
              <div className="grid g3">
                <div className="stack" style={{ gap: 4 }}><span className="stat-label">Benefit{kpi ? ` · ${num(val.volume)} × ${money(val.volume ? val.benefit / val.volume : 0)}` : ''}</span><span className="stat-value pos">{money(val.benefit)}</span></div>
                <div className="stack" style={{ gap: 4 }}><span className="stat-label">Total cost</span><span className="stat-value neg">−{money(val.cost)}</span></div>
                <div className="stack" style={{ gap: 4 }}><span className="stat-label">Net value</span><span className={`stat-value ${val.net_value < 0 ? 'neg' : ''}`}>{money(val.net_value)}</span></div>
              </div>
              <span className="muted small">Confidence {val.confidence ?? '—'} · {ag.contract.attribution_method} attribution · target {money(val.target_net_value_monthly)} a month ({pct(val.pct_target_month)}){val.estimated ? ' · estimated' : ''}</span>
            </div>
          )}
        </Card>
        <Card title="Where the cost goes">
          {comps.length === 0 ? <Empty>No costs posted.</Empty> : <div className="stack">{comps.map(([k, x]: any) => <div key={k} className="row between"><span>{COMP[k] ?? k}</span><strong className="num">{money(x)}</strong></div>)}</div>}
          {cap ? <div className="stack" style={{ marginTop: 16 }}><span className="small muted">Cost cap {money(cap)} for run cost · {pct(runCost / cap)} used</span><Bar value={runCost / cap} tone={runCost / cap >= 1 ? 'neg' : runCost / cap >= 0.8 ? 'warn' : 'pos'} /></div> : null}
        </Card>
      </div>
      <div className="grid g-2-1">
        <Card title="Health, last 24 hours">
          {!h.data ? <Loading /> : !h.data.telemetry_available ? <p className="muted">Telemetry store not configured.</p> : (
            <div className="grid g3">
              {[['Runs', num(h.data.runs)], ['Success rate', pct(h.data.success_rate, 1)], ['p95 latency', ms(h.data.p95_ms)], ['Tokens', compact(h.data.tokens)], ['Run cost', money(h.data.cost)], ['People in the loop', pct(h.data.hitl_rate)], ['Quality', h.data.quality === null ? '—' : h.data.quality.toFixed(2)], ['Blocked actions', num(h.data.guardrail_blocked)], ['Redacted', num(h.data.guardrail_redacted)]].map(([l, x]) => (
                <div key={l} className="stack" style={{ gap: 2 }}><span className="stat-label">{l}</span><strong style={{ fontSize: 20 }} className="num">{x}</strong></div>
              ))}
            </div>
          )}
        </Card>
        <Card title="Open findings">
          {(ag.open_findings ?? []).length === 0 ? <Empty>No open findings.</Empty> : ag.open_findings.map((f: any) => (
            <div key={f.finding_id} className="list-row"><StatusPill status={f.severity} /><span style={{ flex: 1 }}>{f.title}</span><Link className="btn sm" to={`/change?agent_id=${ag.agent_id}`}>Fix</Link></div>
          ))}
        </Card>
      </div>
      <Card title="Profile">
        <div className="grid g3 small">
          <div><span className="stat-label">Purpose</span><p>{ag.purpose || '—'}</p></div>
          <div><span className="stat-label">Models</span><p>{(ag.models ?? []).join(', ') || '—'}{ag.fallback_model ? ` · fallback ${ag.fallback_model}` : ''}</p></div>
          <div><span className="stat-label">Tools</span><p>{(ag.tools ?? []).join(', ') || '—'}</p></div>
          <div><span className="stat-label">Data classes</span><p>{(ag.data_classes ?? []).join(', ') || '—'}</p></div>
          <div><span className="stat-label">Policies in force</span><p>{(ag.effective_policies ?? []).join(', ') || 'None'}</p></div>
          <div><span className="stat-label">Platform links</span><p>{(ag.platform_links ?? []).map((l: any) => `${platformLabel(l.platform)} ${l.platform_agent_id ?? l.identity_id ?? ''}`).join(', ') || 'None'}</p></div>
        </div>
      </Card>
    </div>
  );
}

function ValueTab({ ag }: { ag: any }) {
  const { v, period, setPeriod } = useValuePeriod(ag.agent_id);
  const dq = useApi<any>(`/v1/agents/${ag.agent_id}/data-quality`);
  const d = v.data;
  return (
    <div className="stack lg">
      <Card title={`Daily value, ${monthLabel(period)}`} actions={<><select className="input" style={{ width: 170 }} value={period} onChange={(e) => setPeriod(e.target.value)} aria-label="Period">{Array.from({ length: 12 }, (_, i) => currentPeriod(-i)).map((p) => <option key={p} value={p}>{monthLabel(p)}</option>)}</select><Link className="btn sm" to={`/agents/${ag.agent_id}/ledger`}>Ledger</Link></>}>
        {!d ? <Loading /> : (d.daily ?? []).length === 0 ? <Empty>No entries for this period.</Empty> : (
          <LineChart ariaLabel="Daily benefit, cost and net value" labels={d.daily.map((x: any) => x.date.slice(8))} format={(x) => money(x, 'USD', true)}
            series={[{ name: 'Benefit', values: d.daily.map((x: any) => x.benefit), color: 'var(--pos)' }, { name: 'Cost', values: d.daily.map((x: any) => x.cost), color: 'var(--neg)' }, { name: 'Net value', values: d.daily.map((x: any) => x.net_value), area: true }]} />
        )}
      </Card>
      <div className="grid g2">
        <Card title="Guard KPIs">{(d?.guard_kpis ?? []).length === 0 ? <Empty>No guard KPIs on the contract.</Empty> : d.guard_kpis.map((g: any) => (
          <div key={g.name} className="list-row"><span style={{ flex: 1 }}>{g.name}</span><span className="muted small">{g.guard_max !== null ? `max ${g.guard_max}` : ''}{g.guard_min !== null ? ` min ${g.guard_min}` : ''} {g.unit}</span></div>
        ))}</Card>
        <Card title="Data quality">{!dq.data ? <Loading /> : (
          <div className="stack">
            <span className="muted small">Signal coverage {pct(dq.data.coverage)} · value confidence {dq.data.value_confidence}</span>
            {dq.data.signals.map((s: any) => <div key={s.signal} className="list-row"><StatusPill status={s.present ? 'ok' : 'gap'} label={s.present ? 'Present' : 'Missing'} /><strong style={{ width: 90 }}>{s.signal}</strong>{!s.present && <span className="small muted">{s.fix}</span>}</div>)}
          </div>
        )}</Card>
      </div>
    </div>
  );
}

function GovernanceTab({ ag, reload }: { ag: any; reload: () => void }) {
  const c = useApi<any>(`/v1/agents/${ag.agent_id}/compliance`);
  const t = useApi<any>(`/v1/agents/${ag.agent_id}/transitions`);
  const r = useApi<any>(`/v1/agents/${ag.agent_id}/assessments`);
  const toast = useToast();
  const { can } = useSession();
  return (
    <div className="stack lg">
      <div className="grid g2">
        <Card title="Risk assessments" actions={can('risk:assess') && <button className="btn sm" onClick={async () => { try { await post(`/v1/agents/${ag.agent_id}/assessments`, { answers: { data_classes: ag.data_classes, autonomy_level: ag.autonomy_level, external_actions: ag.external_actions, user_population: ag.user_population, tools: ag.tools, regulated_use: ag.regulated_use } }); toast('Assessment recorded'); r.reload(); reload(); } catch (e) { toast((e as Error).message, true); } }}>Reassess</button>}>
          {(r.data?.items ?? []).length === 0 ? <Empty>No assessments yet.</Empty> : r.data.items.slice(0, 5).map((x: any) => (
            <div key={x.assessment_id ?? x.created_at} className="list-row"><Pill>Tier {x.override_tier ?? x.computed_tier}</Pill><span style={{ flex: 1 }}>{x.eu_ai_act_class ?? 'unclassified'} · score {x.score}</span><span className="muted small">{date(x.created_at)}</span></div>
          ))}
        </Card>
        <Card title="Recertification" actions={can('agents:write') && <button className="btn sm" onClick={async () => { try { if (!window.confirm('Confirm that the purpose, access and contract of this agent are still correct.')) return; await post(`/v1/agents/${ag.agent_id}/recertify`, { purpose_confirmed: true, access_confirmed: true, contract_confirmed: !!ag.contract }); toast('Recertified'); reload(); } catch (e) { toast((e as Error).message, true); } }}>Recertify now</button>}>
          <p>Due {date(ag.recertify_due)}. Last recertified {date(ag.last_recertified_at)}.</p>
        </Card>
      </div>
      <Card flush title="Compliance controls">
        {!c.data ? <div style={{ padding: 20 }}><Loading /></div> : (
          <div className="table-wrap"><table className="t"><thead><tr><th>Framework</th><th>Clause</th><th>Requirement</th><th>Evidence</th><th>Status</th></tr></thead>
            <tbody>{c.data.controls.map((x: any) => <tr key={x.control_id}><td>{x.framework.replace(/_/g, ' ')}</td><td>{x.clause}</td><td>{x.title}</td><td className="small muted">{x.evidence}</td><td><StatusPill status={x.status} /></td></tr>)}</tbody></table></div>
        )}
      </Card>
      <Card flush title="Lifecycle history">
        <div className="table-wrap"><table className="t"><thead><tr><th>When</th><th>From</th><th>To</th><th>Event</th><th>By</th><th>Reason</th></tr></thead>
          <tbody>{(t.data?.items ?? []).map((x: any) => <tr key={x.transition_id}><td>{dateTime(x.at)}</td><td>{x.from_state ?? '—'}</td><td><StatusPill status={x.to_state} /></td><td>{x.event}</td><td>{x.actor}</td><td className="small">{x.reason}</td></tr>)}</tbody></table></div>
      </Card>
    </div>
  );
}

function GuardrailsTab({ ag }: { ag: any }) {
  const d = useApi<any>(`/v1/guardrails/decisions${qs({ agent_id: ag.agent_id, hours: 168, limit: 100 })}`);
  const ar = useApi<any>(`/v1/agents/${ag.agent_id}/access-review`);
  const keys = useApi<any>(`/v1/agents/${ag.agent_id}/keys`);
  const toast = useToast();
  const { can } = useSession();
  const [issued, setIssued] = useState<string | null>(null);
  return (
    <div className="stack lg">
      <Card flush title="Decisions, last 7 days">
        {!d.data ? <div style={{ padding: 20 }}><Loading /></div> : !d.data.telemetry_available ? <Empty>Telemetry store not configured.</Empty> : (
          <div className="table-wrap"><table className="t"><thead><tr><th>Time</th><th>Phase</th><th>Policy</th><th>Decision</th><th>Why</th><th className="right">Latency</th></tr></thead>
            <tbody>{d.data.items.length === 0 ? <tr><td colSpan={6}><Empty>No decisions recorded.</Empty></td></tr> : d.data.items.map((x: any) => (
              <tr key={x.decision_id}><td className="num">{dateTime(x.ts)}</td><td>{x.phase}</td><td>{x.policy || '—'}</td><td><StatusPill status={x.decision} /></td><td className="small">{x.reason || x.rule || '—'}</td><td className="right num">{ms(x.latency_ms)}</td></tr>
            ))}</tbody></table></div>
        )}
      </Card>
      <div className="grid g2">
        <Card title="Access review">{!ar.data ? <Loading /> : (
          <div className="stack">
            <span className="small muted">{ar.data.granted.length} granted · {ar.data.used.length} used in 30 days{ar.data.telemetry_available ? '' : ' (telemetry not configured)'}</span>
            {ar.data.unused.map((t: string) => <div key={t} className="list-row"><span className="mono" style={{ flex: 1 }}>{t}</span><Pill tone="warn">Unused</Pill></div>)}
          </div>
        )}</Card>
        <Card title="Gateway keys" actions={can('agents:keys') && <button className="btn sm" onClick={async () => { try { const k = await post(`/v1/agents/${ag.agent_id}/keys`, {}); setIssued(k.api_key); keys.reload(); } catch (e) { toast((e as Error).message, true); } }}>Issue key</button>}>
          {issued && <div className="banner warn stack"><strong>Copy this key now. It is not shown again.</strong><code className="mono" style={{ wordBreak: 'break-all' }}>{issued}</code></div>}
          {(keys.data?.items ?? []).map((k: any) => (
            <div key={k.key_id} className="list-row"><span className="mono" style={{ flex: 1 }}>{k.prefix}…</span><span className="small muted">expires {date(k.expires_at)}</span>
              {k.revoked_at ? <Pill>Revoked</Pill> : can('agents:keys') && <button className="btn sm" onClick={async () => { try { await del(`/v1/agents/${ag.agent_id}/keys/${k.key_id}`); toast('Key revoked'); keys.reload(); } catch (e) { toast((e as Error).message, true); } }}>Revoke</button>}
            </div>
          ))}
        </Card>
      </div>
    </div>
  );
}

function TelemetryTab({ ag }: { ag: any }) {
  const runs = useApi<any>(`/v1/telemetry/runs${qs({ agent_id: ag.agent_id, hours: 168, limit: 50 })}`);
  const ts = useApi<any>(`/v1/telemetry/timeseries${qs({ agent_id: ag.agent_id, hours: 24 })}`);
  const [trace, setTrace] = useState<string | null>(null);
  const items = ts.data?.items ?? [];
  return (
    <div className="stack lg">
      <Card title="Runs per hour, last 24 hours">{items.length === 0 ? <Empty>No runs in the last 24 hours.</Empty> : <LineChart ariaLabel="Runs per hour" labels={items.map((x: any) => time(x.t).slice(0, 5))} series={[{ name: 'Runs', values: items.map((x: any) => x.runs), area: true }, { name: 'Errors', values: items.map((x: any) => x.errors), color: 'var(--neg)' }]} />}</Card>
      {trace && <TraceView traceId={trace} />}
      <Card flush title="Recent runs">
        <div className="table-wrap"><table className="t"><thead><tr><th>Start</th><th>Status</th><th>Model</th><th className="right">Duration</th><th className="right">Tokens</th><th className="right">Cost</th><th>Outcome</th></tr></thead>
          <tbody>{(runs.data?.items ?? []).length === 0 ? <tr><td colSpan={7}><Empty>No runs recorded in the last 7 days.</Empty></td></tr> : runs.data.items.map((r: any) => (
            <tr key={r.run_id} className="clickable" onClick={() => setTrace(r.trace_id)}><td className="num">{dateTime(r.start_ts)}</td><td><StatusPill status={r.status} /></td><td>{r.model || '—'}</td><td className="right num">{ms(r.duration_ms)}</td><td className="right num">{compact(Number(r.total_tokens))}</td><td className="right num">${Number(r.cost).toFixed(3)}</td><td className="mono">{r.outcome_ref || '—'}</td></tr>
          ))}</tbody></table></div>
      </Card>
    </div>
  );
}

function ChangesTab({ ag }: { ag: any }) {
  const recs = useApi<any>(`/v1/recommendations${qs({ agent_id: ag.agent_id })}`);
  const acts = useApi<any>(`/v1/actions${qs({ agent_id: ag.agent_id })}`);
  const mine = (recs.data?.items ?? []).filter((r: any) => r.agent_id === ag.agent_id || (r.agent_ids ?? []).includes(ag.agent_id));
  const myActs = (acts.data?.items ?? []).filter((r: any) => r.agent_id === ag.agent_id);
  return (
    <div className="grid g2">
      <Card title="Recommendations">{mine.length === 0 ? <Empty>No open recommendations.</Empty> : mine.map((r: any) => (
        <div key={r.rec_id} className="list-row"><div className="stack" style={{ gap: 2, flex: 1 }}><strong>{r.title}</strong><span className="small muted">{r.rationale}</span></div><span className="pos num">{signedMoney(r.expected_delta_value)}</span></div>
      ))}<Link className="btn sm" to="/change">Open change actions</Link></Card>
      <Card title="Actions">{myActs.length === 0 ? <Empty>No change actions yet.</Empty> : myActs.map((x: any) => (
        <div key={x.action_id} className="list-row"><span style={{ flex: 1 }}>{x.title}</span><StatusPill status={x.state} /><span className="small muted">{date(x.created_at)}</span></div>
      ))}</Card>
    </div>
  );
}

function VersionsTab({ ag }: { ag: any }) {
  const v = useApi<any>(`/v1/agents/${ag.agent_id}/versions`);
  return (
    <Card flush title="Versions">
      <div className="table-wrap"><table className="t"><thead><tr><th>Version</th><th>From</th><th>To</th><th>Models</th><th>Tools</th><th>Reason</th><th>By</th></tr></thead>
        <tbody>{(v.data?.items ?? []).map((x: any) => <tr key={x.agent_version_id}><td>v{x.version_no}</td><td>{dateTime(x.valid_from)}</td><td>{x.valid_to ? dateTime(x.valid_to) : <Pill tone="pos">Current</Pill>}</td><td>{(x.model_refs ?? []).join(', ')}</td><td className="small">{(x.tools ?? []).join(', ')}</td><td>{x.change_reason}</td><td>{x.created_by}</td></tr>)}</tbody></table></div>
    </Card>
  );
}

function AuditTab({ ag }: { ag: any }) {
  const a = useApi<any>(`/v1/audit${qs({ subject_id: ag.agent_id, limit: 100 })}`);
  return (
    <Card flush title="Audit trail">
      <ErrorBox error={a.error} />
      <div className="table-wrap"><table className="t"><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Detail</th></tr></thead>
        <tbody>{(a.data?.items ?? []).map((x: any) => <tr key={x.seq}><td className="num">{dateTime(x.at)}</td><td>{x.actor_name ?? x.actor_id}</td><td>{x.action}</td><td className="mono small">{JSON.stringify(x.payload).slice(0, 120)}</td></tr>)}</tbody></table></div>
    </Card>
  );
}
