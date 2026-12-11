import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Page } from '../components/Layout';
import { Card, Field, Loading } from '../components/ui';
import { post } from '../lib/api';
import { money } from '../lib/format';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

const STEPS = ['Outcome', 'KPIs and evidence', 'Baseline and target', 'Costs and cap', 'Approval'];
const METHODS = [
  { key: 'direct', label: 'Direct link', coef: 0.95, note: 'Each business record carries the agent id or run id' },
  { key: 'holdout', label: 'Holdout group', coef: 0.9, note: 'Compare with a control group the agent does not serve' },
  { key: 'baseline', label: 'Before and after', coef: 0.8, note: 'Compare with the baseline period' },
  { key: 'modelled', label: 'Modelled', coef: 0.6, note: 'Estimated from a model; shown as estimated' }
] as const;
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d: string, n: number) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10);

export default function ContractNew() {
  const [params] = useSearchParams();
  const nav = useNavigate();
  const toast = useToast();
  const agents = useApi<any>('/v1/agents?limit=200&filter=' + encodeURIComponent("state ne 'Retired'"));
  const templates = useApi<any>('/v1/kpi-templates');
  const people = useApi<any>('/v1/people?limit=500');
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState({
    agent_id: params.get('agent_id') ?? '', outcome_statement: '',
    template: '', evidence_source: '', join_key: 'linked_agent', unit_value: '9', method: 'direct' as (typeof METHODS)[number]['key'],
    guards: [{ name: 'Reopen rate', unit: 'percent', max: '5', min: '' }] as { name: string; unit: string; max: string; min: string }[],
    expected_volume: '6000', baseline_value: '0', baseline_from: addDays(today(), -90), baseline_to: today(), target_net: '45000', target_date: addDays(today(), 180),
    cost_cap: '12000', build_cost: '96000', build_life: '24', hitl_source: 'declared', fte: '2', cost_per_fte: '6500', run_cost_estimate: '6500',
    finance_approver_id: '', review_days: '30'
  });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const tmpl = (templates.data?.items ?? []).find((t: any) => t.template_id === f.template);
  const agent = (agents.data?.items ?? []).find((a: any) => a.agent_id === f.agent_id);
  const method = METHODS.find((m) => m.key === f.method)!;
  const preview = useMemo(() => {
    const benefit = Number(f.expected_volume) * Number(f.unit_value) * method.coef;
    const hitl = f.hitl_source === 'declared' ? Number(f.fte) * Number(f.cost_per_fte) : 0;
    const build = Number(f.build_cost) / Math.max(1, Number(f.build_life));
    const run = Number(f.run_cost_estimate);
    return { benefit, hitl, build, run, net: benefit - hitl - build - run };
  }, [f, method]);
  const valid = [
    !!f.agent_id && f.outcome_statement.length >= 10,
    !!(f.template || f.evidence_source) && Number(f.unit_value) > 0,
    !!f.target_net && !!f.target_date && f.baseline_from < f.baseline_to,
    Number(f.build_life) >= 1,
    true
  ];
  const save = async (submit: boolean) => {
    setBusy(true);
    try {
      const body = {
        outcome_statement: f.outcome_statement,
        primary_kpi: { template: f.template || undefined, name: tmpl ? undefined : 'Primary outcome', evidence_source: f.evidence_source || undefined, join_key: f.join_key || undefined, unit_value: { amount: Number(f.unit_value), currency: 'USD' }, attribution_coefficient: method.coef },
        guard_kpis: f.guards.filter((g) => g.name).map((g) => ({ name: g.name, unit: g.unit, ...(g.max !== '' ? { max: Number(g.max) } : {}), ...(g.min !== '' ? { min: Number(g.min) } : {}) })),
        baseline: { value: Number(f.baseline_value), period: `${f.baseline_from}/${f.baseline_to}` },
        target: { net_value_monthly: Number(f.target_net), date: f.target_date },
        cost_cap_monthly: f.cost_cap ? Number(f.cost_cap) : null,
        hitl: f.hitl_source === 'declared' ? { source: 'declared', declared_fte: Number(f.fte), monthly_cost_per_fte: Number(f.cost_per_fte) } : { source: 'time_records' },
        build_cost: Number(f.build_cost), build_life_months: Number(f.build_life), attribution_method: f.method,
        review_cadence: `P${Number(f.review_days)}D`, finance_approver_id: f.finance_approver_id || undefined
      };
      const c = await post(`/v1/agents/${f.agent_id}/contracts`, body);
      if (submit) { await post(`/v1/contracts/${c.contract_id}/submit`); toast('Contract sent to the owner and finance for approval'); }
      else toast('Draft saved');
      nav(`/agents/${f.agent_id}?tab=value`);
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };

  return (
    <Page title="New intent contract" sub={agent ? agent.name : 'Define the outcome an agent must deliver'}>
      <div className="steps" role="list">{STEPS.map((s, i) => <span key={s} role="listitem" className={`step${i === step ? ' active' : i < step ? ' done' : ''}`}><b>{i < step ? '✓' : i + 1}</b>{s}</span>)}</div>
      <div className="grid g-2-1">
        <Card>
          {!agents.data || !templates.data ? <Loading /> : (
            <div className="stack lg">
              {step === 0 && <>
                <h2>What outcome must this agent deliver?</h2>
                <Field label="Agent"><select className="input" value={f.agent_id} onChange={set('agent_id')}><option value="">Choose…</option>{agents.data.items.map((a: any) => <option key={a.agent_id} value={a.agent_id}>{a.name}</option>)}</select></Field>
                <Field label="Outcome statement" hint="One sentence a business owner would sign, with the guard that must hold."><textarea className="input" value={f.outcome_statement} onChange={set('outcome_statement')} placeholder="Reduce L1 support cost by 80% while CSAT stays at or above 4.2" /></Field>
              </>}
              {step === 1 && <>
                <h2>How will we know it worked?</h2>
                <p className="muted">Pick one primary KPI and the guard KPIs that must hold. Each KPI needs a system of record as evidence.</p>
                <Field label="Primary KPI template"><select className="input" value={f.template} onChange={set('template')}><option value="">Custom KPI</option>{templates.data.items.map((t: any) => <option key={t.template_id} value={t.template_id}>{t.name} · {t.use_case}</option>)}</select></Field>
                {tmpl && <div className="banner info small"><div><strong>{tmpl.primary_kpi}</strong> · evidence {tmpl.evidence_system} {tmpl.evidence_object}<br />{tmpl.pitfalls}</div></div>}
                <div className="grid g2">
                  <Field label="Evidence source" hint="connector:object, e.g. conn.servicenow.prod:incident"><input className="input" value={f.evidence_source} onChange={set('evidence_source')} placeholder={tmpl ? `${tmpl.evidence_system}:${tmpl.evidence_object}` : ''} /></Field>
                  <Field label="Join key"><input className="input" value={f.join_key} onChange={set('join_key')} /></Field>
                  <Field label="Unit value per outcome (USD)"><input className="input" type="number" step="0.01" value={f.unit_value} onChange={set('unit_value')} /></Field>
                  <Field label="Attribution method"><select className="input" value={f.method} onChange={set('method')}>{METHODS.map((m) => <option key={m.key} value={m.key}>{m.label}, confidence {m.coef}</option>)}</select></Field>
                </div>
                <span className="small muted">{method.note}</span>
                <h3>Guard KPIs</h3>
                {f.guards.map((g, i) => (
                  <div key={i} className="grid g4">
                    <Field label="Name"><input className="input" value={g.name} onChange={(e) => setF({ ...f, guards: f.guards.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} /></Field>
                    <Field label="Unit"><input className="input" value={g.unit} onChange={(e) => setF({ ...f, guards: f.guards.map((x, j) => (j === i ? { ...x, unit: e.target.value } : x)) })} /></Field>
                    <Field label="Max"><input className="input" type="number" value={g.max} onChange={(e) => setF({ ...f, guards: f.guards.map((x, j) => (j === i ? { ...x, max: e.target.value } : x)) })} /></Field>
                    <Field label="Min"><input className="input" type="number" value={g.min} onChange={(e) => setF({ ...f, guards: f.guards.map((x, j) => (j === i ? { ...x, min: e.target.value } : x)) })} /></Field>
                  </div>
                ))}
                <button className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={() => setF({ ...f, guards: [...f.guards, { name: '', unit: '', max: '', min: '' }] })}>Add guard KPI</button>
              </>}
              {step === 2 && <>
                <h2>Baseline and target</h2>
                <div className="grid g3">
                  <Field label="Baseline value"><input className="input" type="number" value={f.baseline_value} onChange={set('baseline_value')} /></Field>
                  <Field label="Baseline from"><input className="input" type="date" value={f.baseline_from} onChange={set('baseline_from')} /></Field>
                  <Field label="Baseline to"><input className="input" type="date" value={f.baseline_to} onChange={set('baseline_to')} /></Field>
                  <Field label="Target net value a month (USD)"><input className="input" type="number" value={f.target_net} onChange={set('target_net')} /></Field>
                  <Field label="Target date"><input className="input" type="date" value={f.target_date} onChange={set('target_date')} /></Field>
                  <Field label="Expected outcomes a month (preview only)"><input className="input" type="number" value={f.expected_volume} onChange={set('expected_volume')} /></Field>
                </div>
              </>}
              {step === 3 && <>
                <h2>Costs and cap</h2>
                <div className="grid g3">
                  <Field label="Monthly cost cap for run cost (USD)" hint="Gateways route to the fallback model at 90 % and throttle at 100 %"><input className="input" type="number" value={f.cost_cap} onChange={set('cost_cap')} /></Field>
                  <Field label="Build cost (USD)"><input className="input" type="number" value={f.build_cost} onChange={set('build_cost')} /></Field>
                  <Field label="Amortise over (months)"><input className="input" type="number" value={f.build_life} onChange={set('build_life')} /></Field>
                  <Field label="People in the loop"><select className="input" value={f.hitl_source} onChange={set('hitl_source')}><option value="declared">Declared FTE</option><option value="time_records">Time records and approvals</option></select></Field>
                  {f.hitl_source === 'declared' && <>
                    <Field label="FTE"><input className="input" type="number" step="0.1" value={f.fte} onChange={set('fte')} /></Field>
                    <Field label="Loaded cost per FTE a month"><input className="input" type="number" value={f.cost_per_fte} onChange={set('cost_per_fte')} /></Field>
                  </>}
                  <Field label="Expected run cost a month (preview only)"><input className="input" type="number" value={f.run_cost_estimate} onChange={set('run_cost_estimate')} /></Field>
                </div>
              </>}
              {step === 4 && <>
                <h2>Approval</h2>
                <p className="muted">The agent owner and a finance approver sign the contract in parallel. Nobody can approve their own contract.</p>
                <Field label="Finance approver"><select className="input" value={f.finance_approver_id} onChange={set('finance_approver_id')}><option value="">Any FinOps analyst</option>{(people.data?.items ?? []).map((p: any) => <option key={p.person_id} value={p.person_id}>{p.display_name}</option>)}</select></Field>
                <Field label="Review every (days)"><input className="input" type="number" value={f.review_days} onChange={set('review_days')} /></Field>
              </>}
              <div className="row between">
                <button className="btn" disabled={step === 0} onClick={() => setStep(step - 1)}>Back</button>
                <div className="row">
                  <button className="btn" disabled={busy || !valid.slice(0, 4).every(Boolean)} onClick={() => save(false)}>Save draft</button>
                  {step < 4 ? <button className="btn primary" disabled={!valid[step]} onClick={() => setStep(step + 1)}>Next: {STEPS[step + 1].toLowerCase()}</button>
                    : <button className="btn primary" disabled={busy || !valid.every(Boolean)} onClick={() => save(true)}>Send for approval</button>}
                </div>
              </div>
            </div>
          )}
        </Card>
        <Card title="Live preview">
          <div className="stack lg">
            <p style={{ fontSize: 16, fontWeight: 600 }}>{f.outcome_statement || 'Your outcome statement'}</p>
            <div className="mono small stack" style={{ gap: 4 }}>
              <span>net value =</span>
              <span>&nbsp;&nbsp;outcomes × {money(Number(f.unit_value))} × {method.coef}</span>
              <span>&nbsp;&nbsp;− model − cloud − licence</span>
              <span>&nbsp;&nbsp;− people in the loop</span>
              <span>&nbsp;&nbsp;− platform − build ÷ {f.build_life}</span>
            </div>
            <div className="stack" style={{ gap: 6 }}>
              <div className="row between"><span>Benefit</span><strong className="num pos">{money(preview.benefit)}</strong></div>
              <div className="row between"><span>People in the loop</span><strong className="num">−{money(preview.hitl)}</strong></div>
              <div className="row between"><span>Build, amortised</span><strong className="num">−{money(preview.build)}</strong></div>
              <div className="row between"><span>Run cost (estimate)</span><strong className="num">−{money(preview.run)}</strong></div>
            </div>
            <div className="stack" style={{ gap: 2 }}><span className="stat-label">At the expected volume</span><span className="stat-value">{money(preview.net)}</span><span className="small muted">Target {money(Number(f.target_net))} a month</span></div>
            <span className="small muted">After saving, the preview uses last month's measured volume from the evidence source.</span>
          </div>
        </Card>
      </div>
    </Page>
  );
}
