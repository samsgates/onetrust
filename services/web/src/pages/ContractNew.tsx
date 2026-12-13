import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Page } from '../components/Layout';
import { Card, Combobox, Field, Loading, type SelectOption } from '../components/ui';
import { post, qs } from '../lib/api';
import { money, platformLabel } from '../lib/format';
import { CURRENCY_OPTIONS, mergeOptions } from '../lib/options';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

const STEPS = ['Outcome', 'KPIs and evidence', 'Baseline and target', 'Costs and cap', 'Approval'];
const METHODS = [
  { key: 'direct', label: 'Direct link', coef: 0.95, note: 'Each business record carries the agent id or run id' },
  { key: 'holdout', label: 'Holdout group', coef: 0.9, note: 'Compare with a control group the agent does not serve' },
  { key: 'baseline', label: 'Before and after', coef: 0.8, note: 'Compare with the baseline period' },
  { key: 'modelled', label: 'Modelled', coef: 0.6, note: 'Estimated from a model; shown as estimated' }
] as const;
const JOIN_KEY_OPTIONS: SelectOption[] = [
  { value: 'linked_agent', label: 'linked_agent', hint: 'Agent identifier on record' },
  { value: 'run_id', label: 'run_id', hint: 'Telemetry run ID' },
  { value: 'trace_id', label: 'trace_id', hint: 'OpenTelemetry trace ID' },
  { value: 'outcome_ref', label: 'outcome_ref', hint: 'Business outcome reference' },
  { value: 'ticket_id', label: 'ticket_id', hint: 'ITSM ticket / incident' },
  { value: 'case_id', label: 'case_id', hint: 'CRM support case' },
  { value: 'order_id', label: 'order_id', hint: 'Order / transaction ID' },
];
const GUARD_UNIT_OPTIONS: SelectOption[] = [
  { value: 'percent', label: 'percent (%)' },
  { value: 'score', label: 'score (1–5)' },
  { value: 'ms', label: 'milliseconds (ms)' },
  { value: 'seconds', label: 'seconds' },
  { value: 'minutes', label: 'minutes' },
  { value: 'count', label: 'count' },
  { value: 'rate', label: 'rate (0–1)' },
  { value: 'USD', label: 'USD' },
];
const REVIEW_CADENCES = [
  { value: '7', label: 'Every 7 days (Weekly)' },
  { value: '14', label: 'Every 14 days (Fortnightly)' },
  { value: '30', label: 'Every 30 days (Monthly)' },
  { value: '60', label: 'Every 60 days (Bi-monthly)' },
  { value: '90', label: 'Every 90 days (Quarterly)' },
  { value: '180', label: 'Every 180 days (Semi-annual)' },
  { value: '365', label: 'Every 365 days (Annual)' },
];
const AMORT_MONTHS = [6, 12, 18, 24, 36, 48, 60];
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d: string, n: number) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10);

export default function ContractNew() {
  const [params] = useSearchParams();
  const nav = useNavigate();
  const toast = useToast();
  const agents = useApi<any>('/v1/agents?limit=200&filter=' + encodeURIComponent("state ne 'Retired'"));
  const templates = useApi<any>('/v1/kpi-templates');
  const connectors = useApi<any>('/v1/connectors');
  const people = useApi<any>('/v1/people?limit=500');
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState({
    agent_id: params.get('agent_id') ?? '',
    outcome_statement: '',
    template: '',
    evidence_source: '',
    join_key: 'linked_agent',
    currency: 'USD',
    unit_value: '9',
    method: 'direct' as (typeof METHODS)[number]['key'],
    guards: [{ name: 'Reopen rate', unit: 'percent', max: '5', min: '' }] as { name: string; unit: string; max: string; min: string }[],
    expected_volume: '6000',
    baseline_value: '0',
    baseline_from: addDays(today(), -90),
    baseline_to: today(),
    target_net: '45000',
    target_date: addDays(today(), 180),
    cost_cap: '12000',
    build_cost: '96000',
    build_life: '24',
    hitl_source: 'declared',
    fte: '2',
    cost_per_fte: '6500',
    run_cost_estimate: '6500',
    finance_approver_id: '',
    review_days: '30',
  });
  const suggestions = useApi<any>(f.agent_id ? `/v1/kpi-templates/suggest${qs({ agent_id: f.agent_id })}` : null, [f.agent_id]);

  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const allTemplates: any[] = suggestions.data?.items ?? templates.data?.items ?? [];
  const topSuggested = useMemo(() => (suggestions.data?.items ?? []).filter((t: any) => t.match_score > 0).slice(0, 3), [suggestions.data]);
  const tmpl = allTemplates.find((t: any) => t.template_id === f.template);
  const agent = (agents.data?.items ?? []).find((a: any) => a.agent_id === f.agent_id);
  const method = METHODS.find((m) => m.key === f.method)!;

  const agentOptions = useMemo<SelectOption[]>(() => (agents.data?.items ?? []).map((a: any) => ({
    value: a.agent_id,
    label: a.name,
    hint: `${platformLabel(a.platform)}${a.bu_name ? ` · ${a.bu_name}` : ''}`,
  })), [agents.data]);

  const templateOptions = useMemo<SelectOption[]>(() => allTemplates.map((t: any) => ({
    value: t.template_id,
    label: `${t.name} · ${t.use_case}`,
    hint: t.match_score > 0 ? 'Recommended' : t.evidence_system,
  })), [allTemplates]);

  const evidenceOptions = useMemo<SelectOption[]>(() => {
    const connOpts: SelectOption[] = (connectors.data?.items ?? []).map((c: any) => ({
      value: `${c.key}:record`,
      label: `${c.key}:record`,
      hint: `${c.name ?? c.platform}`,
    }));
    const tmplOpts: SelectOption[] = allTemplates
      .filter((t: any) => t.evidence_system && t.evidence_object)
      .map((t: any) => ({
        value: `${t.evidence_system}:${t.evidence_object}`,
        label: `${t.evidence_system}:${t.evidence_object}`,
        hint: t.name,
      }));
    return mergeOptions(tmplOpts, connOpts);
  }, [connectors.data, allTemplates]);

  const approverOptions = useMemo<SelectOption[]>(() => (people.data?.items ?? []).map((p: any) => ({
    value: p.person_id,
    label: p.display_name,
    hint: p.email || undefined,
  })), [people.data]);

  const pickTemplate = (templateId: string) => {
    const picked = allTemplates.find((t: any) => t.template_id === templateId);
    setF((prev) => ({
      ...prev,
      template: templateId,
      evidence_source: picked && (!prev.evidence_source || prev.evidence_source === `${tmpl?.evidence_system}:${tmpl?.evidence_object}`)
        ? `${picked.evidence_system}:${picked.evidence_object}`
        : prev.evidence_source,
    }));
  };

  const preview = useMemo(() => {
    const benefit = Number(f.expected_volume) * Number(f.unit_value) * method.coef;
    const hitl = f.hitl_source === 'declared' ? Number(f.fte) * Number(f.cost_per_fte) : 0;
    const build = Number(f.build_cost) / Math.max(1, Number(f.build_life));
    const run = Number(f.run_cost_estimate);
    return { benefit, hitl, build, run, net: benefit - hitl - build - run };
  }, [f, method]);

  const valid = [
    !!f.agent_id && f.outcome_statement.trim().length >= 10,
    !!(f.template || f.evidence_source) && Number(f.unit_value) > 0,
    !!f.target_net && !!f.target_date && f.baseline_from < f.baseline_to,
    Number(f.build_life) >= 1,
    true,
  ];

  const save = async (submit: boolean) => {
    setBusy(true);
    try {
      const body = {
        outcome_statement: f.outcome_statement.trim(),
        currency: f.currency,
        primary_kpi: {
          template: f.template || undefined,
          name: tmpl ? undefined : 'Primary outcome',
          evidence_source: f.evidence_source || undefined,
          join_key: f.join_key || undefined,
          unit_value: { amount: Number(f.unit_value), currency: f.currency },
          attribution_coefficient: method.coef,
        },
        guard_kpis: f.guards.filter((g) => g.name).map((g) => ({ name: g.name, unit: g.unit, ...(g.max !== '' ? { max: Number(g.max) } : {}), ...(g.min !== '' ? { min: Number(g.min) } : {}) })),
        baseline: { value: Number(f.baseline_value), period: `${f.baseline_from}/${f.baseline_to}` },
        target: { net_value_monthly: Number(f.target_net), date: f.target_date },
        cost_cap_monthly: f.cost_cap ? Number(f.cost_cap) : null,
        hitl: f.hitl_source === 'declared' ? { source: 'declared', declared_fte: Number(f.fte), monthly_cost_per_fte: Number(f.cost_per_fte) } : { source: 'time_records' },
        build_cost: Number(f.build_cost),
        build_life_months: Number(f.build_life),
        attribution_method: f.method,
        review_cadence: `P${Number(f.review_days)}D`,
        finance_approver_id: f.finance_approver_id || undefined,
      };
      const c = await post(`/v1/agents/${f.agent_id}/contracts`, body);
      if (submit) { await post(`/v1/contracts/${c.contract_id}/submit`); toast('Contract sent to the owner and finance for approval'); }
      else toast('Draft saved');
      nav(`/agents/${f.agent_id}?tab=value`);
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };

  return (
    <Page title="New intent contract" sub={agent ? agent.name : 'Define the outcome an agent must deliver'}>
      <div className="steps" role="list">
        {STEPS.map((s, i) => {
          const canJump = i <= step || valid.slice(0, i).every(Boolean);
          return (
            <button
              key={s}
              type="button"
              role="listitem"
              disabled={!canJump}
              onClick={() => canJump && setStep(i)}
              className={`step step-btn${i === step ? ' active' : i < step ? ' done' : ''}`}
            >
              <b>{i < step ? '✓' : i + 1}</b>{s}
            </button>
          );
        })}
      </div>
      <div className="grid g-2-1">
        <Card>
          {!agents.data || !templates.data ? <Loading /> : (
            <div className="stack lg">
              {step === 0 && <>
                <h2>What outcome must this agent deliver?</h2>
                <Field label="Agent">
                  <Combobox value={f.agent_id} onChange={(v) => setF({ ...f, agent_id: v })} options={agentOptions} placeholder="Search registered agents…" ariaLabel="Agent" />
                </Field>
                <Field label="Outcome statement" hint="One sentence a business owner would sign, with the guard that must hold.">
                  <textarea className="input" value={f.outcome_statement} onChange={set('outcome_statement')} placeholder="Reduce L1 support cost by 80% while CSAT stays at or above 4.2" />
                </Field>
              </>}
              {step === 1 && <>
                <h2>How will we know it worked?</h2>
                <p className="muted">Pick one primary KPI and the guard KPIs that must hold. Each KPI needs a system of record as evidence.</p>
                {topSuggested.length > 0 && (
                  <div className="banner info stack" style={{ gap: 8 }}>
                    <strong className="small">Suggested templates for {agent?.name ?? 'this agent'}:</strong>
                    <div className="row" style={{ gap: 8 }}>
                      {topSuggested.map((t: any) => (
                        <button key={t.template_id} type="button" className={`btn sm${f.template === t.template_id ? ' primary' : ''}`} onClick={() => pickTemplate(t.template_id)}>
                          {t.name}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <Field label="Primary KPI template">
                  <Combobox value={f.template} onChange={pickTemplate} options={templateOptions} placeholder="Select a KPI template (or leave blank for custom)…" ariaLabel="Primary KPI template" />
                </Field>
                {tmpl && <div className="banner info small"><div><strong>{tmpl.primary_kpi}</strong> · evidence {tmpl.evidence_system} {tmpl.evidence_object}<br />{tmpl.pitfalls}</div></div>}
                <div className="grid g2">
                  <Field label="Evidence source" hint="Select a connector/source or type connector:object">
                    <Combobox value={f.evidence_source} onChange={(v) => setF({ ...f, evidence_source: v })} options={evidenceOptions} allowCustom placeholder={tmpl ? `${tmpl.evidence_system}:${tmpl.evidence_object}` : 'e.g. servicenow:incident'} ariaLabel="Evidence source" />
                  </Field>
                  <Field label="Join key">
                    <Combobox value={f.join_key} onChange={(v) => setF({ ...f, join_key: v || 'linked_agent' })} options={JOIN_KEY_OPTIONS} allowCustom clearable={false} ariaLabel="Join key" />
                  </Field>
                  <Field label="Unit value per outcome">
                    <input className="input" type="number" step="0.01" min="0" value={f.unit_value} onChange={set('unit_value')} />
                  </Field>
                  <Field label="Currency">
                    <Combobox value={f.currency} onChange={(v) => setF({ ...f, currency: v || 'USD' })} options={CURRENCY_OPTIONS} clearable={false} ariaLabel="Currency" />
                  </Field>
                  <Field label="Attribution method">
                    <select className="input" value={f.method} onChange={set('method')}>{METHODS.map((m) => <option key={m.key} value={m.key}>{m.label}, confidence {m.coef}</option>)}</select>
                  </Field>
                </div>
                <span className="small muted">{method.note}</span>
                <h3>Guard KPIs</h3>
                {f.guards.map((g, i) => (
                  <div key={i} className="row" style={{ alignItems: 'flex-end', gap: 10 }}>
                    <div className="grid g4" style={{ flex: 1 }}>
                      <Field label="Name"><input className="input" value={g.name} onChange={(e) => setF({ ...f, guards: f.guards.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} /></Field>
                      <Field label="Unit"><Combobox value={g.unit} onChange={(v) => setF({ ...f, guards: f.guards.map((x, j) => (j === i ? { ...x, unit: v } : x)) })} options={GUARD_UNIT_OPTIONS} allowCustom placeholder="Unit…" ariaLabel="Guard KPI unit" /></Field>
                      <Field label="Max"><input className="input" type="number" value={g.max} onChange={(e) => setF({ ...f, guards: f.guards.map((x, j) => (j === i ? { ...x, max: e.target.value } : x)) })} /></Field>
                      <Field label="Min"><input className="input" type="number" value={g.min} onChange={(e) => setF({ ...f, guards: f.guards.map((x, j) => (j === i ? { ...x, min: e.target.value } : x)) })} /></Field>
                    </div>
                    <button type="button" className="btn sm ghost" aria-label="Remove guard KPI" onClick={() => setF({ ...f, guards: f.guards.filter((_, j) => j !== i) })}>✕</button>
                  </div>
                ))}
                <button type="button" className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={() => setF({ ...f, guards: [...f.guards, { name: '', unit: 'percent', max: '', min: '' }] })}>Add guard KPI</button>
              </>}
              {step === 2 && <>
                <h2>Baseline and target</h2>
                <div className="grid g3">
                  <Field label="Baseline value"><input className="input" type="number" value={f.baseline_value} onChange={set('baseline_value')} /></Field>
                  <Field label="Baseline from"><input className="input" type="date" value={f.baseline_from} onChange={set('baseline_from')} /></Field>
                  <Field label="Baseline to"><input className="input" type="date" value={f.baseline_to} onChange={set('baseline_to')} /></Field>
                  <Field label={`Target net value a month (${f.currency})`}><input className="input" type="number" value={f.target_net} onChange={set('target_net')} /></Field>
                  <Field label="Target date"><input className="input" type="date" value={f.target_date} onChange={set('target_date')} /></Field>
                  <Field label="Expected outcomes a month (preview only)"><input className="input" type="number" value={f.expected_volume} onChange={set('expected_volume')} /></Field>
                </div>
              </>}
              {step === 3 && <>
                <h2>Costs and cap</h2>
                <div className="grid g3">
                  <Field label={`Monthly cost cap for run cost (${f.currency})`} hint="Gateways route to the fallback model at 90 % and throttle at 100 %"><input className="input" type="number" value={f.cost_cap} onChange={set('cost_cap')} /></Field>
                  <Field label={`Build cost (${f.currency})`}><input className="input" type="number" value={f.build_cost} onChange={set('build_cost')} /></Field>
                  <Field label="Amortise over">
                    <select className="input" value={f.build_life} onChange={set('build_life')}>
                      {AMORT_MONTHS.map((m) => <option key={m} value={m}>{m} months</option>)}
                    </select>
                  </Field>
                  <Field label="People in the loop"><select className="input" value={f.hitl_source} onChange={set('hitl_source')}><option value="declared">Declared FTE</option><option value="time_records">Time records and approvals</option></select></Field>
                  {f.hitl_source === 'declared' && <>
                    <Field label="FTE"><input className="input" type="number" step="0.1" value={f.fte} onChange={set('fte')} /></Field>
                    <Field label={`Loaded cost per FTE a month (${f.currency})`}><input className="input" type="number" value={f.cost_per_fte} onChange={set('cost_per_fte')} /></Field>
                  </>}
                  <Field label={`Expected run cost a month (${f.currency})`}><input className="input" type="number" value={f.run_cost_estimate} onChange={set('run_cost_estimate')} /></Field>
                </div>
              </>}
              {step === 4 && <>
                <h2>Approval</h2>
                <p className="muted">The agent owner and a finance approver sign the contract in parallel. Nobody can approve their own contract.</p>
                <Field label="Finance approver" hint="Leave blank to route to any FinOps analyst">
                  <Combobox value={f.finance_approver_id} onChange={(v) => setF({ ...f, finance_approver_id: v })} options={approverOptions} placeholder="Any FinOps analyst" ariaLabel="Finance approver" />
                </Field>
                <Field label="Review cadence">
                  <select className="input" value={f.review_days} onChange={set('review_days')}>
                    {REVIEW_CADENCES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                  </select>
                </Field>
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
              <span>&nbsp;&nbsp;outcomes × {money(Number(f.unit_value), f.currency)} × {method.coef}</span>
              <span>&nbsp;&nbsp;− model − cloud − licence</span>
              <span>&nbsp;&nbsp;− people in the loop</span>
              <span>&nbsp;&nbsp;− platform − build ÷ {f.build_life}</span>
            </div>
            <div className="stack" style={{ gap: 6 }}>
              <div className="row between"><span>Benefit</span><strong className="num pos">{money(preview.benefit, f.currency)}</strong></div>
              <div className="row between"><span>People in the loop</span><strong className="num">−{money(preview.hitl, f.currency)}</strong></div>
              <div className="row between"><span>Build, amortised</span><strong className="num">−{money(preview.build, f.currency)}</strong></div>
              <div className="row between"><span>Run cost (estimate)</span><strong className="num">−{money(preview.run, f.currency)}</strong></div>
            </div>
            <div className="stack" style={{ gap: 2 }}><span className="stat-label">At the expected volume</span><span className="stat-value">{money(preview.net, f.currency)}</span><span className="small muted">Target {money(Number(f.target_net), f.currency)} a month</span></div>
            <span className="small muted">After saving, the preview uses last month's measured volume from the evidence source.</span>
          </div>
        </Card>
      </div>
    </Page>
  );
}
