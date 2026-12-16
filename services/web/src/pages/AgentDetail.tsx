import { useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { LineChart } from '../components/charts';
import { ConnectEndpoints } from '../components/ConnectEndpoints';
import { Page } from '../components/Layout';
import { TraceView } from '../components/TraceView';
import { SessionsTable } from '../components/SessionView';
import { QualityGateCard } from '../components/Datasets';
import { Bar, Card, Combobox, Confirm, CopyButton, Empty, ErrorBox, Field, Loading, Modal, MultiSelect, Pill, StatusPill, Tabs, type SelectOption } from '../components/ui';
import { del, get, patch, post, qs } from '../lib/api';
import { categoryLabel, compact, currentPeriod, date, dateTime, money, monthLabel, ms, num, pct, platformLabel, signedMoney, time } from '../lib/format';
import { CATEGORY_OPTIONS, DATA_CLASS_OPTIONS, PLATFORM_OPTIONS, PRESET_MODEL_OPTIONS, TIMEZONE_OPTIONS, mergeOptions } from '../lib/options';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

type TabKey = 'overview' | 'value' | 'team' | 'mcp' | 'governance' | 'guardrails' | 'telemetry' | 'changes' | 'versions' | 'audit';
const TABS: { key: TabKey; label: string }[] = [
  { key: 'overview', label: 'Overview' }, { key: 'value', label: 'Value' }, { key: 'team', label: 'Multi-agent' }, { key: 'mcp', label: 'MCP servers' }, { key: 'governance', label: 'Governance' }, { key: 'guardrails', label: 'Guardrails' },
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
  const rawTab = params.get('tab');
  const tab: TabKey = TABS.some((t) => t.key === rawTab) ? (rawTab as TabKey) : 'overview';
  const a = useApi<any>(`/v1/agents/${id}`);
  const { can } = useSession();
  const toast = useToast();
  const [kill, setKill] = useState(false);
  const [transition, setTransition] = useState(false);
  const [editing, setEditing] = useState(false);
  const ag = a.data;
  if (a.error) return <Page title="Agent"><ErrorBox error={a.error} onRetry={a.reload} /></Page>;
  if (!ag) return <Page title="Agent"><Loading rows={8} /></Page>;
  const tone = ag.status === 'On target' ? 'pos' : ag.status === 'Below target' ? 'neg' : 'warn';
  return (
    <Page title={ag.name} sub={`${platformLabel(ag.platform)} · v${ag.current_version?.version_no ?? 1} · ${categoryLabel(ag.category)}`}
      actions={<>
        {can('agents:write') && <button className="btn" onClick={() => setEditing(true)}>Edit profile</button>}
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
      {tab === 'team' && <TeamTab ag={ag} reload={a.reload} />}
      {tab === 'mcp' && <McpTab ag={ag} />}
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
      {editing && <EditAgentDialog ag={ag} onClose={() => setEditing(false)} onDone={() => { setEditing(false); a.reload(); }} />}
    </Page>
  );
}

function EditAgentDialog({ ag, onClose, onDone }: { ag: any; onClose: () => void; onDone: () => void }) {
  const bus = useApi<any>('/v1/business-units');
  const people = useApi<any>('/v1/people?limit=200');
  const modelsApi = useApi<any>('/v1/models');
  const mcpApi = useApi<any>('/v1/mcp-servers?limit=200');
  const channelsApi = useApi<any>('/v1/admin/channels');
  const { can } = useSession();
  const toast = useToast();
  const canEditRisk = ['Discovered', 'Intake'].includes(ag.lifecycle_state) || can('risk:override');
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState({
    name: ag.name ?? '',
    purpose: ag.purpose ?? '',
    platform: ag.platform ?? 'custom',
    category: ag.category ?? 'TASK',
    bu_id: ag.bu_id ?? '',
    owner_id: ag.owner_id ?? '',
    tech_owner_id: ag.tech_owner_id ?? '',
    user_population: ag.user_population ?? 'employees',
    risk_tier: String(ag.risk_tier ?? 3),
    autonomy_level: String(ag.autonomy_level ?? 1),
    integration_depth: ag.integration_depth ?? 'D1',
    models: (ag.models ?? []) as string[],
    fallback_model: ag.fallback_model ?? '',
    tools: (ag.tools ?? []) as string[],
    data_classes: (ag.data_classes ?? []) as string[],
    approval_channel: ag.approval_channel ?? '',
    timezone: ag.timezone ?? 'UTC',
    external_actions: !!ag.external_actions,
    regulated_use: !!ag.regulated_use,
  });

  const buOptions = useMemo<SelectOption[]>(() => (bus.data?.items ?? []).map((b: any) => ({ value: b.bu_id, label: b.name, hint: b.cost_centre || undefined })), [bus.data]);
  const personOptions = useMemo<SelectOption[]>(() => (people.data?.items ?? []).map((p: any) => ({ value: p.person_id, label: p.display_name, hint: p.email || undefined })), [people.data]);
  const modelOptions = useMemo<SelectOption[]>(() => mergeOptions((modelsApi.data?.items ?? []).map((m: any) => ({ value: m.name, label: m.name, hint: m.provider || undefined })), PRESET_MODEL_OPTIONS), [modelsApi.data]);
  const toolOptions = useMemo<SelectOption[]>(() => mergeOptions(
    (mcpApi.data?.items ?? []).map((s: any) => ({ value: `${s.slug}.*`, label: `${s.slug}.*`, hint: `MCP · ${s.name}` })),
    (ag.tools ?? []).map((t: string) => ({ value: t, label: t })),
  ), [mcpApi.data, ag.tools]);
  const channelOptions = useMemo<SelectOption[]>(() => (channelsApi.data?.items ?? []).map((c: any) => ({ value: c.name, label: c.name, hint: c.type })), [channelsApi.data]);

  const save = async () => {
    setBusy(true);
    try {
      const payload: Record<string, unknown> = {
        name: f.name.trim(),
        purpose: f.purpose.trim(),
        platform: f.platform,
        category: f.category,
        bu_id: f.bu_id || null,
        owner_id: f.owner_id || null,
        tech_owner_id: f.tech_owner_id || null,
        user_population: f.user_population,
        autonomy_level: Number(f.autonomy_level),
        integration_depth: f.integration_depth,
        models: f.models,
        fallback_model: f.fallback_model || null,
        tools: f.tools,
        data_classes: f.data_classes,
        approval_channel: f.approval_channel || null,
        timezone: f.timezone || 'UTC',
        external_actions: f.external_actions,
        regulated_use: f.regulated_use,
      };
      if (canEditRisk && Number(f.risk_tier) !== ag.risk_tier) payload.risk_tier = Number(f.risk_tier);
      await patch(`/v1/agents/${ag.agent_id}`, payload);
      toast('Agent profile updated');
      onDone();
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };

  return (
    <Modal wide title={`Edit profile: ${ag.name}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || f.name.trim().length < 2} onClick={save}>{busy ? 'Saving…' : 'Save changes'}</button></>}>
      <div className="grid g2">
        <Field label="Name"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Platform"><Combobox value={f.platform} onChange={(v) => setF({ ...f, platform: v || ag.platform })} options={PLATFORM_OPTIONS} allowCustom clearable={false} ariaLabel="Platform" /></Field>
        <Field label="Category"><Combobox value={f.category} onChange={(v) => setF({ ...f, category: v || ag.category })} options={CATEGORY_OPTIONS} clearable={false} ariaLabel="Category" /></Field>
        <Field label="Business unit"><Combobox value={f.bu_id} onChange={(v) => setF({ ...f, bu_id: v })} options={buOptions} placeholder="Select business unit…" ariaLabel="Business unit" /></Field>
        <Field label="Business owner"><Combobox value={f.owner_id} onChange={(v) => setF({ ...f, owner_id: v })} options={personOptions} placeholder="Search people…" ariaLabel="Business owner" /></Field>
        <Field label="Technical owner"><Combobox value={f.tech_owner_id} onChange={(v) => setF({ ...f, tech_owner_id: v })} options={personOptions} placeholder="Search people…" ariaLabel="Technical owner" /></Field>
        <Field label="Risk tier" hint={canEditRisk ? undefined : 'Requires risk override permission after intake'}>
          <select className="input" value={f.risk_tier} disabled={!canEditRisk} onChange={(e) => setF({ ...f, risk_tier: e.target.value })}>
            <option value="1">Tier 1 · critical</option><option value="2">Tier 2 · high</option><option value="3">Tier 3 · standard</option><option value="4">Tier 4 · low</option>
          </select>
        </Field>
        <Field label="Autonomy">
          <select className="input" value={f.autonomy_level} onChange={(e) => setF({ ...f, autonomy_level: e.target.value })}>
            <option value="0">0 · suggests only</option><option value="1">1 · acts with approval</option><option value="2">2 · acts within bounds</option><option value="3">3 · acts freely</option>
          </select>
        </Field>
        <Field label="Who uses it">
          <select className="input" value={f.user_population} onChange={(e) => setF({ ...f, user_population: e.target.value })}>
            <option value="employees">Employees</option><option value="customers">Customers</option><option value="public">Public</option><option value="none">No direct users</option>
          </select>
        </Field>
        <Field label="Integration depth">
          <select className="input" value={f.integration_depth} onChange={(e) => setF({ ...f, integration_depth: e.target.value })}>
            <option value="D0">D0 · Registry only</option><option value="D1">D1 · Telemetry</option><option value="D2">D2 · Gateway mediated</option><option value="D3">D3 · Policy &amp; approvals</option><option value="D4">D4 · Full closed loop</option>
          </select>
        </Field>
        <Field label="Models"><MultiSelect values={f.models} onChange={(v) => setF({ ...f, models: v })} options={modelOptions} allowCustom placeholder="Select models…" ariaLabel="Models" /></Field>
        <Field label="Fallback model"><Combobox value={f.fallback_model} onChange={(v) => setF({ ...f, fallback_model: v })} options={modelOptions} allowCustom placeholder="Optional fallback model…" ariaLabel="Fallback model" /></Field>
        <Field label="Data classes"><MultiSelect values={f.data_classes} onChange={(v) => setF({ ...f, data_classes: v })} options={DATA_CLASS_OPTIONS} allowCustom placeholder="Select data classes…" ariaLabel="Data classes" /></Field>
        <Field label="Timezone"><Combobox value={f.timezone} onChange={(v) => setF({ ...f, timezone: v || 'UTC' })} options={TIMEZONE_OPTIONS} allowCustom clearable={false} ariaLabel="Timezone" /></Field>
      </div>
      <Field label="Tools"><MultiSelect values={f.tools} onChange={(v) => setF({ ...f, tools: v })} options={toolOptions} allowCustom placeholder="Select or type tools…" ariaLabel="Tools" /></Field>
      <Field label="Approval channel" hint="Default channel for inline approval holds">
        <Combobox value={f.approval_channel} onChange={(v) => setF({ ...f, approval_channel: v })} options={channelOptions} allowCustom placeholder="Select channel or enter custom…" ariaLabel="Approval channel" />
      </Field>
      <div className="row" style={{ gap: 20 }}>
        <label className="check small"><input type="checkbox" checked={f.external_actions} onChange={(e) => setF({ ...f, external_actions: e.target.checked })} /> Performs external actions</label>
        <label className="check small"><input type="checkbox" checked={f.regulated_use} onChange={(e) => setF({ ...f, regulated_use: e.target.checked })} /> Regulated use case</label>
      </div>
      <Field label="Purpose"><textarea className="input" value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })} /></Field>
    </Modal>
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

const ROLES = ['member', 'planner', 'researcher', 'executor', 'reviewer', 'tool'];

function TeamTab({ ag, reload }: { ag: any; reload: () => void }) {
  const [hours, setHours] = useState(168);
  const g = useApi<any>(`/v1/agents/${ag.agent_id}/call-graph${qs({ hours })}`, [hours]);
  const { v } = useValuePeriod(ag.agent_id);
  const toast = useToast();
  const { can } = useSession();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<any>(null);
  const members: any[] = ag.members ?? [];
  const orchestrators: any[] = ag.orchestrators ?? [];
  const lim = ag.delegation_effective ?? { max_depth: 3, max_fan_out: 10, allow_unlisted: false };
  const [form, setForm] = useState({ max_depth: String(lim.max_depth), max_fan_out: String(lim.max_fan_out), allow_unlisted: !!lim.allow_unlisted });
  useEffect(() => {
    setForm({ max_depth: String(lim.max_depth), max_fan_out: String(lim.max_fan_out), allow_unlisted: !!lim.allow_unlisted });
  }, [lim.max_depth, lim.max_fan_out, lim.allow_unlisted]);
  const fanOutPresets = Array.from(new Set([1, 2, 3, 5, 10, 15, 25, 50, 100, 200, Number(form.max_fan_out) || 10])).sort((a, b) => a - b);
  const write = can('agents:write');
  const saveLimits = async () => {
    try {
      await patch(`/v1/agents/${ag.agent_id}`, { delegation: { max_depth: Number(form.max_depth), max_fan_out: Number(form.max_fan_out), allow_unlisted: form.allow_unlisted } });
      toast('Delegation limits saved'); reload();
    } catch (e) { toast((e as Error).message, true); }
  };
  const subCost: any[] = v.data?.cost_by_sub_agent ?? [];
  const t = g.data?.totals;
  return (
    <div className="stack lg">
      <div className="grid g2">
        <Card flush title={`Member agents (${members.length})`} actions={write && <button className="btn sm" onClick={() => setAdding(true)}>Add member</button>}>
          {members.length === 0 ? <div style={{ padding: 16 }}><Empty>This agent does not delegate to any registered sub-agents. Add members to make it an orchestrator.</Empty></div> : (
            <div className="table-wrap"><table className="t"><thead><tr><th>Agent</th><th>Role</th><th>Autonomy</th><th>State</th><th /></tr></thead>
              <tbody>{members.map((m) => (
                <tr key={m.agent_id}>
                  <td><Link to={`/agents/${m.agent_id}?tab=team`}><strong>{m.name}</strong></Link><div className="muted small">{categoryLabel(m.category)} · Tier {m.risk_tier}{m.member_count ? ` · ${m.member_count} members` : ''}</div></td>
                  <td><Pill>{m.role}</Pill></td>
                  <td className="small">{AUTONOMY[m.autonomy_level] ?? '—'}</td>
                  <td><StatusPill status={m.lifecycle_state} /></td>
                  <td className="right">{write && <button className="btn sm ghost" onClick={() => setRemoving(m)}>Remove</button>}</td>
                </tr>
              ))}</tbody></table></div>
          )}
        </Card>
        <div className="stack">
          <Card title="Orchestrated by">
            {orchestrators.length === 0 ? <Empty>No orchestrator delegates to this agent.</Empty> : orchestrators.map((o) => (
              <div key={o.agent_id} className="list-row"><Link to={`/agents/${o.agent_id}?tab=team`} style={{ flex: 1 }}>{o.name}</Link><Pill>{o.role}</Pill><StatusPill status={o.lifecycle_state} /></div>
            ))}
          </Card>
          <Card title="Delegation limits" actions={write && <button className="btn sm primary" onClick={saveLimits}>Save</button>}>
            <p className="muted small">Enforced at the gateway on every delegated call that starts at this agent.</p>
            <div className="grid g2">
              <Field label="Maximum depth" hint="Hops from this agent to the deepest sub-agent">
                <select className="input" value={form.max_depth} disabled={!write} onChange={(e) => setForm({ ...form, max_depth: e.target.value })}>
                  {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((d) => <option key={d} value={d}>{d} {d === 1 ? 'hop' : 'hops'}</option>)}
                </select>
              </Field>
              <Field label="Maximum fan-out" hint="Distinct sub-agents one parent may call per trace">
                <select className="input" value={form.max_fan_out} disabled={!write} onChange={(e) => setForm({ ...form, max_fan_out: e.target.value })}>
                  {fanOutPresets.map((n) => <option key={n} value={n}>{n} sub-agent{n === 1 ? '' : 's'}</option>)}
                </select>
              </Field>
            </div>
            <label className="row small"><input type="checkbox" checked={form.allow_unlisted} disabled={!write} onChange={(e) => setForm({ ...form, allow_unlisted: e.target.checked })} /> Allow calls to agents that are not listed members (they are still recorded and flagged)</label>
          </Card>
        </div>
      </div>
      <Card title="Call graph" actions={<select className="input" style={{ width: 150 }} value={hours} onChange={(e) => setHours(Number(e.target.value))} aria-label="Window"><option value={24}>Last 24 hours</option><option value={168}>Last 7 days</option><option value={720}>Last 30 days</option></select>}>
        <ErrorBox error={g.error} onRetry={g.reload} />
        {!g.data ? <Loading /> : g.data.edges.length === 0 ? <Empty>No members declared and no delegated calls observed.</Empty> : (
          <div className="stack">
            <div className="row small muted">
              <span>{num(t.delegated_runs)} delegated runs</span><span>·</span><span>{money(t.delegated_cost)} sub-agent cost</span>
              {t.undeclared_edges > 0 && <><span>·</span><span className="neg">{t.undeclared_edges} undeclared</span></>}
              {t.unused_members > 0 && <><span>·</span><span className="warn">{t.unused_members} unused</span></>}
            </div>
            <CallGraphView root={ag.agent_id} nodes={g.data.nodes} edges={g.data.edges} />
            <div className="table-wrap"><table className="t"><thead><tr><th>Caller</th><th>Callee</th><th>Status</th><th className="right">Runs</th><th className="right">Errors</th><th className="right">Avg time</th><th className="right">Cost</th><th>Last seen</th></tr></thead>
              <tbody>{g.data.edges.map((e: any) => {
                const name = (id: string) => g.data.nodes.find((n: any) => n.agent_id === id)?.name ?? id;
                return (
                  <tr key={`${e.from}>${e.to}`}>
                    <td>{name(e.from)}</td><td>{name(e.to)}</td>
                    <td><StatusPill status={!e.declared ? 'undeclared' : e.observed ? 'active' : 'unused'} label={!e.declared ? 'Undeclared' : e.observed ? 'Declared, active' : 'Declared, unused'} /></td>
                    <td className="right num">{num(e.runs)}</td><td className="right num">{num(e.errors)}</td><td className="right num">{e.avg_ms === null ? '—' : ms(e.avg_ms)}</td>
                    <td className="right num">{money(e.cost)}</td><td className="small muted">{e.last_seen ? dateTime(e.last_seen) : '—'}</td>
                  </tr>
                );
              })}</tbody></table></div>
          </div>
        )}
      </Card>
      <Card flush title="Cost by sub-agent this period">
        {subCost.length === 0 ? <div style={{ padding: 16 }}><Empty>No delegated cost posted to this agent's ledger yet.</Empty></div> : (
          <div className="table-wrap"><table className="t"><thead><tr><th>Sub-agent</th><th className="right">Tokens</th><th className="right">Cost</th></tr></thead>
            <tbody>{subCost.map((s) => <tr key={s.agent_id}><td><Link to={`/agents/${s.agent_id}`}>{s.name ?? s.slug ?? s.agent_id}</Link></td><td className="right num">{compact(s.tokens)}</td><td className="right num">{money(s.cost)}</td></tr>)}</tbody></table></div>
        )}
      </Card>
      {adding && <AddMemberDialog ag={ag} onClose={() => setAdding(false)} onDone={() => { setAdding(false); reload(); g.reload(); }} />}
      {removing && <Confirm title="Remove member" danger confirmLabel="Remove" body={<>Remove <strong>{removing.name}</strong> from this agent's members? Calls from {ag.name} to it will be blocked unless unlisted calls are allowed.</>}
        onClose={() => setRemoving(null)}
        onConfirm={async () => { try { await del(`/v1/agents/${ag.agent_id}/members/${removing.agent_id}`); toast('Member removed'); setRemoving(null); reload(); g.reload(); } catch (e) { toast((e as Error).message, true); } }} />}
    </div>
  );
}

function AddMemberDialog({ ag, onClose, onDone }: { ag: any; onClose: () => void; onDone: () => void }) {
  const [opts, setOpts] = useState<any[] | null>(null);
  const [member, setMember] = useState('');
  const [role, setRole] = useState('member');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  useEffect(() => { get('/v1/agents?limit=200&sort=name').then((d: any) => setOpts(d.items ?? [])).catch(() => setOpts([])); }, []);
  const taken = new Set([ag.agent_id, ...(ag.members ?? []).map((m: any) => m.agent_id)]);
  const submit = async () => {
    setBusy(true);
    try { await post(`/v1/agents/${ag.agent_id}/members`, { agent_id: member, role, ...(note ? { note } : {}) }); toast('Member added'); onDone(); } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  return (
    <Modal title="Add member agent" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!member || busy} onClick={submit}>Add</button></>}>
      <div className="stack">
        <Field label="Agent">{opts === null ? <Loading /> : (
          <Combobox
            value={member}
            onChange={setMember}
            options={opts.filter((o) => !taken.has(o.agent_id) && o.lifecycle_state !== 'Retired').map((o) => ({ value: o.agent_id, label: o.name, hint: `${platformLabel(o.platform)} · Tier ${o.risk_tier}` }))}
            placeholder="Search agents…"
            ariaLabel="Member agent"
          />
        )}</Field>
        <Field label="Role"><select className="input" value={role} onChange={(e) => setRole(e.target.value)}>{ROLES.map((r) => <option key={r}>{r}</option>)}</select></Field>
        <Field label="Note"><input className="input" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="What this member does for the orchestrator" /></Field>
      </div>
    </Modal>
  );
}

// Layered layout: one column per delegation depth, edges drawn as curves.
function CallGraphView({ root, nodes, edges }: { root: string; nodes: any[]; edges: any[] }) {
  const depth = new Map<string, number>([[root, 0]]);
  for (let i = 0; i < 10; i++) for (const e of edges) if (depth.has(e.from) && !depth.has(e.to)) depth.set(e.to, depth.get(e.from)! + 1);
  for (const n of nodes) if (!depth.has(n.agent_id)) depth.set(n.agent_id, n.depth ?? 1);
  const cols = new Map<number, any[]>();
  for (const n of nodes) { const d = depth.get(n.agent_id)!; cols.set(d, [...(cols.get(d) ?? []), n]); }
  const W = 200, H = 46, GX = 80, GY = 16;
  const pos = new Map<string, { x: number; y: number }>();
  for (const [d, ns] of cols) ns.forEach((n, i) => pos.set(n.agent_id, { x: d * (W + GX), y: i * (H + GY) }));
  const width = Math.max(...[...cols.keys()].map((d) => d * (W + GX) + W), W);
  const height = Math.max(...[...cols.values()].map((ns) => ns.length * (H + GY) - GY), H);
  return (
    <div style={{ overflowX: 'auto' }}>
      <svg role="img" aria-label="Agent call graph" width={width + 4} height={height + 4} viewBox={`-2 -2 ${width + 4} ${height + 4}`}>
        {edges.map((e) => {
          const a = pos.get(e.from), b = pos.get(e.to);
          if (!a || !b) return null;
          const x1 = a.x + W, y1 = a.y + H / 2, x2 = b.x, y2 = b.y + H / 2;
          const color = !e.declared ? 'var(--neg)' : e.observed ? 'var(--info)' : 'var(--t2)';
          return <path key={`${e.from}>${e.to}`} d={`M${x1},${y1} C${x1 + GX / 2},${y1} ${x2 - GX / 2},${y2} ${x2},${y2}`} fill="none" stroke={color} strokeWidth={e.observed ? 2 : 1} strokeDasharray={e.observed ? undefined : '4 3'}><title>{`${e.runs} runs, ${money(e.cost)}`}</title></path>;
        })}
        {nodes.map((n) => {
          const p = pos.get(n.agent_id)!;
          return (
            <g key={n.agent_id} transform={`translate(${p.x},${p.y})`}>
              <rect width={W} height={H} rx={6} fill="var(--bg)" stroke={n.agent_id === root ? 'var(--info)' : n.declared === false ? 'var(--neg)' : 'var(--bd)'} strokeWidth={n.agent_id === root ? 2 : 1} />
              <text x={10} y={19} fontSize={13} fontWeight={600} fill="currentColor">{String(n.name ?? n.slug ?? n.agent_id).slice(0, 26)}</text>
              <text x={10} y={36} fontSize={11} fill="currentColor" opacity={0.65}>{n.agent_id === root ? 'this agent' : `${categoryLabel(n.category)} · Tier ${n.risk_tier ?? '—'}`}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function GovernanceTab({ ag, reload }: { ag: any; reload: () => void }) {
  const c = useApi<any>(`/v1/agents/${ag.agent_id}/compliance`);
  const t = useApi<any>(`/v1/agents/${ag.agent_id}/transitions`);
  const r = useApi<any>(`/v1/agents/${ag.agent_id}/assessments`);
  const toast = useToast();
  const { can } = useSession();
  const [confirmRecert, setConfirmRecert] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(false);
  return (
    <div className="stack lg">
      {scopeOpen && <RegulatoryScopeModal ag={ag} last={r.data?.items?.[0]?.answers ?? {}} onClose={() => setScopeOpen(false)} onDone={() => { setScopeOpen(false); toast('Assessment recorded'); r.reload(); c.reload(); reload(); }} />}
      <div className="grid g2">
        <Card title="Risk assessments" actions={can('risk:assess') && <button className="btn sm" onClick={() => setScopeOpen(true)}>Reassess</button>}>
          {(ag.regulatory?.us_state_rules ?? []).length > 0 && (
            <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>{ag.regulatory.us_state_rules.map((x: string) => <Pill key={x} tone="warn">{x}</Pill>)}</div>
          )}
          {(r.data?.items ?? []).length === 0 ? <Empty>No assessments yet.</Empty> : r.data.items.slice(0, 5).map((x: any) => (
            <div key={x.assessment_id ?? x.created_at} className="list-row"><Pill>Tier {x.override_tier ?? x.computed_tier}</Pill><span style={{ flex: 1 }}>{x.eu_ai_act_class ?? 'unclassified'} · score {x.score}</span><span className="muted small">{date(x.created_at)}</span></div>
          ))}
        </Card>
        <Card title="Recertification" actions={can('agents:write') && <button className="btn sm" onClick={() => setConfirmRecert(true)}>Recertify now</button>}>
          <p>Due {date(ag.recertify_due)}. Last recertified {date(ag.last_recertified_at)}.</p>
        </Card>
      </div>
      {confirmRecert && (
        <Confirm
          title={`Recertify ${ag.name}`}
          confirmLabel="Confirm recertification"
          body={<p>Confirm that the purpose, access permissions, and value contract of <strong>{ag.name}</strong> are still accurate and approved for continued operation.</p>}
          onClose={() => setConfirmRecert(false)}
          onConfirm={async () => {
            try { await post(`/v1/agents/${ag.agent_id}/recertify`, { purpose_confirmed: true, access_confirmed: true, contract_confirmed: !!ag.contract }); toast('Recertified'); reload(); }
            catch (e) { toast((e as Error).message, true); }
          }}
        />
      )}
      {can('agents:write') && <ComplianceEvidenceCard ag={ag} onSaved={() => { c.reload(); reload(); }} />}
      <Card flush title="Compliance controls">
        {!c.data ? <div style={{ padding: 20 }}><Loading /></div> : (
          <div className="table-wrap"><table className="t"><thead><tr><th>Framework</th><th>Clause</th><th>Requirement</th><th>Evidence</th><th>Status</th></tr></thead>
            <tbody>{c.data.controls.map((x: any) => <tr key={`${x.control_id}:${x.evidence_type}`}><td>{x.framework.replace(/_/g, ' ')}</td><td>{x.clause}</td><td>{x.title}</td><td className="small muted">{x.evidence}</td><td><StatusPill status={x.status} /></td></tr>)}</tbody></table></div>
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
          {issued && (
            <div className="banner warn stack" style={{ marginBottom: 12 }}>
              <div className="row between">
                <strong>Copy this key now. It is not shown again.</strong>
                <CopyButton text={issued} label="Copy key" onCopied={() => toast('Gateway key copied')} />
              </div>
              <code className="mono" style={{ wordBreak: 'break-all' }}>{issued}</code>
            </div>
          )}
          {(keys.data?.items ?? []).map((k: any) => (
            <div key={k.key_id} className="list-row"><span className="mono" style={{ flex: 1 }}>{k.prefix}…</span><span className="small muted">expires {date(k.expires_at)}</span>
              {k.revoked_at ? <Pill>Revoked</Pill> : can('agents:keys') && <button className="btn sm" onClick={async () => { try { await del(`/v1/agents/${ag.agent_id}/keys/${k.key_id}`); toast('Key revoked'); keys.reload(); } catch (e) { toast((e as Error).message, true); } }}>Revoke</button>}
            </div>
          ))}
        </Card>
      </div>
      <ConnectEndpoints agentSlug={ag.slug} agentKey={issued ?? undefined} />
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
      <SessionsTable hours={168} agentId={ag.agent_id} showAgent={false} />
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
    <div className="stack lg">
    <QualityGateCard ag={ag} />
    <Card flush title="Versions">
      <div className="table-wrap"><table className="t"><thead><tr><th>Version</th><th>From</th><th>To</th><th>Models</th><th>Tools</th><th>Reason</th><th>By</th></tr></thead>
        <tbody>{(v.data?.items ?? []).map((x: any) => <tr key={x.agent_version_id}><td>v{x.version_no}</td><td>{dateTime(x.valid_from)}</td><td>{x.valid_to ? dateTime(x.valid_to) : <Pill tone="pos">Current</Pill>}</td><td>{(x.model_refs ?? []).join(', ')}</td><td className="small">{(x.tools ?? []).join(', ')}</td><td>{x.change_reason}</td><td>{x.created_by}</td></tr>)}</tbody></table></div>
    </Card>
    </div>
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

/** The MCP servers and tools this agent declares or was seen calling, with each tool's registry status. */
function McpTab({ ag }: { ag: any }) {
  const [hours, setHours] = useState(168);
  const m = useApi<any>(`/v1/agents/${ag.agent_id}/mcp${qs({ hours })}`, [hours]);
  const items: any[] = m.data?.items ?? [];
  return (
    <div className="stack lg">
      <div className="row between">
        <span className="muted small">Declared tools named <span className="mono">&lt;server&gt;.&lt;tool&gt;</span> and calls seen at the gateway. A call goes through only when the server and the tool are approved in the MCP registry.</span>
        <select className="input" style={{ width: 140 }} value={hours} onChange={(e) => setHours(Number(e.target.value))} aria-label="Window"><option value={24}>24 hours</option><option value={168}>7 days</option><option value={720}>30 days</option></select>
      </div>
      <ErrorBox error={m.error} onRetry={m.reload} />
      {!m.data ? <Loading /> : items.length === 0 ? <Card><Empty>This agent declares no MCP tools and no MCP calls were seen.</Empty></Card> : items.map((s) => (
        <Card flush key={s.slug} title={<div className="row">{s.server_id ? <Link to={`/mcp/${s.server_id}`}><strong>{s.name}</strong></Link> : <strong className="mono">{s.slug}</strong>}<StatusPill status={s.status} />{s.risk_tier && <span className="muted small">Tier {s.risk_tier}</span>}</div>}>
          <div className="table-wrap"><table className="t">
            <thead><tr><th>Tool</th><th>Declared</th><th>Registry</th><th className="right">Calls</th><th className="right">Blocked</th><th className="right">Cost</th></tr></thead>
            <tbody>{s.tools.map((t: any) => (
              <tr key={t.tool}><td className="mono">{t.tool}</td><td>{t.declared ? 'Yes' : <span className="warn">No</span>}</td><td><StatusPill status={t.status} /></td><td className="right num">{num(t.calls)}</td><td className={`right num ${t.blocked ? 'warn' : ''}`}>{num(t.blocked)}</td><td className="right num">{money(t.cost)}</td></tr>
            ))}</tbody>
          </table></div>
        </Card>
      ))}
    </div>
  );
}

const REGION_OPTIONS: SelectOption[] = ['EU', 'UK', 'US', 'India', 'Australia', 'Other'].map((v) => ({ value: v, label: v }));
const US_STATE_OPTIONS: SelectOption[] = [{ value: 'California', label: 'California' }, { value: 'Colorado', label: 'Colorado' }, { value: 'Other US state', label: 'Other US state' }];
const DOMAIN_OPTIONS: [string, string][] = [
  ['none', 'None of these'], ['employment', 'Employment (hiring, promotion, discipline)'], ['education', 'Education'], ['credit', 'Credit and lending'],
  ['insurance_pricing', 'Insurance'], ['housing', 'Housing'], ['healthcare', 'Healthcare'], ['essential_services', 'Essential or government services'],
  ['biometrics', 'Biometrics'], ['critical_infrastructure', 'Critical infrastructure'], ['law_enforcement', 'Law enforcement'], ['migration', 'Migration'], ['justice', 'Justice']
];

/** Reassess with the regulatory scope questions that drive the EU, Colorado and California packs. */
function RegulatoryScopeModal({ ag, last, onClose, onDone }: { ag: any; last: Record<string, any>; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({
    regions: (last.regions ?? []) as string[],
    us_states: (last.us_states ?? []) as string[],
    regulated_domain: (last.regulated_domain ?? 'none') as string,
    interacts_with_people: last.interacts_with_people !== false,
    generates_content: !!last.generates_content
  });
  const us = f.regions.includes('US');
  const save = async () => {
    const answers = {
      ...last,
      data_classes: ag.data_classes, autonomy_level: ag.autonomy_level, external_actions: ag.external_actions, user_population: ag.user_population, tools: ag.tools, regulated_use: ag.regulated_use,
      regions: f.regions, us_states: us ? f.us_states : [], regulated_domain: f.regulated_domain === 'none' ? null : f.regulated_domain,
      interacts_with_people: f.interacts_with_people, generates_content: f.generates_content
    };
    try { await post(`/v1/agents/${ag.agent_id}/assessments`, { answers }); onDone(); } catch (e) { toast((e as Error).message, true); }
  };
  return (
    <Modal title={`Reassess ${ag.name}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={f.regions.length === 0} onClick={save}>Record assessment</button></>}>
      <div className="stack lg">
        <span className="small muted">Data classes, autonomy and external actions come from the registry profile. These answers decide which regulations apply.</span>
        <Field label="Where are its users and data?"><MultiSelect values={f.regions} onChange={(v) => setF({ ...f, regions: v })} options={REGION_OPTIONS} ariaLabel="Regions" /></Field>
        {us && <Field label="Which US states are its users or affected people in?" hint="Colorado and California have their own AI rules."><MultiSelect values={f.us_states} onChange={(v) => setF({ ...f, us_states: v })} options={US_STATE_OPTIONS} ariaLabel="US states" /></Field>}
        <Field label="Does it make or materially influence decisions about people in one of these areas?">
          <select className="input" value={f.regulated_domain} onChange={(e) => setF({ ...f, regulated_domain: e.target.value })}>{DOMAIN_OPTIONS.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        </Field>
        <div className="grid g2">
          <Field label="Do people talk to it directly?"><select className="input" value={String(f.interacts_with_people)} onChange={(e) => setF({ ...f, interacts_with_people: e.target.value === 'true' })}><option value="true">Yes</option><option value="false">No</option></select></Field>
          <Field label="Does it generate text, images or audio people see?"><select className="input" value={String(f.generates_content)} onChange={(e) => setF({ ...f, generates_content: e.target.value === 'true' })}><option value="true">Yes</option><option value="false">No</option></select></Field>
        </div>
      </div>
    </Modal>
  );
}

const EVIDENCE_FIELDS: { key: string; label: string; hint: string; url?: boolean }[] = [
  { key: 'disclosure_text', label: 'AI disclosure or pre-use notice', hint: 'The text people see before or while using the agent' },
  { key: 'model_card_url', label: 'Model card or developer documentation', hint: 'Link', url: true },
  { key: 'evaluation_ref', label: 'Evaluation or bias test report', hint: 'Reference or link' },
  { key: 'decision_explanation_url', label: 'Adverse decision explanation template', hint: 'Link to the plain-language explanation sent after an adverse outcome', url: true },
  { key: 'consumer_rights_url', label: 'Consumer rights process', hint: 'Link to how people opt out, correct their data or appeal', url: true },
  { key: 'human_review_process', label: 'Human review and reconsideration', hint: 'Who reviews contested decisions and how fast' }
];

/** Evidence the US state and EU controls read from the agent's custom attributes. */
function ComplianceEvidenceCard({ ag, onSaved }: { ag: any; onSaved: () => void }) {
  const toast = useToast();
  const initial = Object.fromEntries(EVIDENCE_FIELDS.map((x) => [x.key, String(ag.custom_attributes?.[x.key] ?? '')]));
  const [f, setF] = useState<Record<string, string>>(initial);
  const dirty = EVIDENCE_FIELDS.some((x) => (f[x.key] ?? '') !== initial[x.key]);
  const badUrl = EVIDENCE_FIELDS.some((x) => x.url && f[x.key] && !/^https?:\/\/\S+$/.test(f[x.key]));
  return (
    <Card title="Compliance evidence" actions={<button className="btn sm primary" disabled={!dirty || badUrl} onClick={async () => {
      const attrs = Object.fromEntries(EVIDENCE_FIELDS.map((x) => [x.key, f[x.key]?.trim() ? f[x.key].trim() : null]));
      try { await patch(`/v1/agents/${ag.agent_id}`, { custom_attributes: attrs }); toast('Evidence saved'); onSaved(); } catch (e) { toast((e as Error).message, true); }
    }}>Save</button>}>
      <div className="grid g2">
        {EVIDENCE_FIELDS.map((x) => (
          <Field key={x.key} label={x.label} hint={x.hint}>
            <input className="input" value={f[x.key] ?? ''} placeholder={x.url ? 'https://' : ''} onChange={(e) => setF({ ...f, [x.key]: e.target.value })} />
          </Field>
        ))}
      </div>
    </Card>
  );
}
