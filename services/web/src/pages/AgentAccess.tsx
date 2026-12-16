import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Page } from '../components/Layout';
import { Card, Chips, Confirm, Empty, ErrorBox, Field, Loading, Modal, MultiSelect, Pill, StatusPill, Tabs, type SelectOption } from '../components/ui';
import { del, patch, post, qs } from '../lib/api';
import { DAY_LABELS, GRANT_LABELS, PHASE_LABELS, STATE_LABELS, emptyRuleForm, fromRule, toRulePayload, type RuleForm } from '../lib/access';
import { ago, date, platformLabel } from '../lib/format';
import { CATEGORY_OPTIONS, PLATFORM_OPTIONS, TIMEZONE_OPTIONS } from '../lib/options';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

type TabKey = 'identities' | 'rules';

export default function AgentAccess() {
  const [params, setParams] = useSearchParams();
  const tab: TabKey = params.get('tab') === 'rules' ? 'rules' : 'identities';
  return (
    <Page title="Agent identity and access" sub="One identity per agent, and context-based rules every gateway checks on every call">
      <Tabs tabs={[{ key: 'identities', label: 'Identities' }, { key: 'rules', label: 'Access rules' }]} value={tab} onChange={(k) => setParams({ tab: k })} />
      {tab === 'identities' ? <Identities /> : <Rules />}
    </Page>
  );
}

function Identities() {
  const [status, setStatus] = useState('');
  const list = useApi<any>(`/v1/agent-identities${qs({ status: status || undefined })}`, [status]);
  const items = list.data?.items ?? [];
  return (
    <Card flush title="Identities" actions={<Chips value={status} onChange={setStatus} options={[{ key: '', label: 'All' }, { key: 'active', label: 'Active' }, { key: 'disabled', label: 'Disabled' }, { key: 'revoked', label: 'Revoked' }]} />}>
      <ErrorBox error={list.error} onRetry={list.reload} />
      {!list.data ? <div style={{ padding: 20 }}><Loading /></div> : (
        <div className="table-wrap"><table className="t"><thead><tr><th>Agent</th><th>Subject</th><th>Status</th><th>Sponsor</th><th className="right">Active keys</th><th>Oldest key</th><th className="right">Linked</th></tr></thead>
          <tbody>{items.length === 0 ? <tr><td colSpan={7}><Empty>No identities match.</Empty></td></tr> : items.map((x: any) => (
            <tr key={x.identity_id}>
              <td><Link to={`/agents/${x.agent_id}?tab=guardrails`}>{x.agent_name}</Link><br /><span className="small muted">{platformLabel(x.platform)} · Tier {x.risk_tier}</span></td>
              <td className="mono small" style={{ wordBreak: 'break-all' }}>{x.subject}</td>
              <td><StatusPill status={x.status} />{x.status_reason ? <div className="small muted">{x.status_reason}</div> : null}</td>
              <td>{x.sponsor_name ?? <span className="muted">None</span>}</td>
              <td className="right num">{x.active_keys}</td>
              <td className="small">{x.oldest_key_at ? ago(x.oldest_key_at) : '—'}</td>
              <td className="right num">{x.linked_identities}</td>
            </tr>
          ))}</tbody></table></div>
      )}
    </Card>
  );
}

function Rules() {
  const rules = useApi<any>('/v1/access-rules');
  const { can } = useSession();
  const toast = useToast();
  const [edit, setEdit] = useState<any | null>(null);
  const [remove, setRemove] = useState<any | null>(null);
  const items = rules.data?.items ?? [];
  return (
    <div className="stack lg">
      <div className="banner info">Rules apply to the agents they are assigned to when all of their conditions match a call. Start a new rule in report-only to see what it would do in the guardrail decisions before you turn it on.</div>
      <Card flush title="Access rules" actions={can('access:write') && <button className="btn sm primary" onClick={() => setEdit({})}>New rule</button>}>
        <ErrorBox error={rules.error} onRetry={rules.reload} />
        {!rules.data ? <div style={{ padding: 20 }}><Loading /></div> : (
          <div className="table-wrap"><table className="t"><thead><tr><th className="right">Priority</th><th>Rule</th><th>When</th><th>Control</th><th>State</th><th className="right">Agents</th><th>Updated</th><th /></tr></thead>
            <tbody>{items.length === 0 ? <tr><td colSpan={8}><Empty>No access rules yet.</Empty></td></tr> : items.map((r: any) => (
              <tr key={r.rule_id}>
                <td className="right num">{r.priority}</td>
                <td>{r.name}{r.description ? <div className="small muted">{r.description}</div> : null}</td>
                <td className="small">{r.summary.length ? r.summary.join('; ') : 'Every call'}</td>
                <td><Pill tone={r.grant_control === 'block' ? 'neg' : 'warn'}>{GRANT_LABELS[r.grant_control]}</Pill></td>
                <td><Pill tone={r.state === 'on' ? 'pos' : r.state === 'report_only' ? 'warn' : undefined}>{STATE_LABELS[r.state]}</Pill></td>
                <td className="right num">{r.agents_in_scope}</td>
                <td className="small">{date(r.updated_at)}</td>
                <td className="right">{can('access:write') && <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                  <button className="btn sm" onClick={() => setEdit(r)}>Edit</button>
                  <button className="btn sm" onClick={() => setRemove(r)}>Delete</button>
                </div>}</td>
              </tr>
            ))}</tbody></table></div>
        )}
      </Card>
      {edit && <RuleEditor rule={edit.rule_id ? edit : null} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); rules.reload(); }} />}
      {remove && <Confirm danger title={`Delete ${remove.name}`} confirmLabel="Delete rule" onClose={() => setRemove(null)}
        body={<p>Gateways stop applying this rule at their next bundle refresh.</p>}
        onConfirm={async () => { try { await del(`/v1/access-rules/${remove.rule_id}`); toast('Rule deleted'); rules.reload(); } catch (e) { toast((e as Error).message, true); } }} />}
    </div>
  );
}

function toggle<T>(list: T[], v: T): T[] { return list.includes(v) ? list.filter((x) => x !== v) : [...list, v]; }

function RuleEditor({ rule, onClose, onSaved }: { rule: any | null; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState<RuleForm>(() => (rule ? fromRule(rule) : emptyRuleForm()));
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const agents = useApi<any>('/v1/agents?limit=200&sort=name');
  const agentOptions = useMemo<SelectOption[]>(() => (agents.data?.items ?? []).map((a: any) => ({ value: a.agent_id, label: a.name, hint: platformLabel(a.platform) })), [agents.data]);
  const set = (p: Partial<RuleForm>) => setF((x) => ({ ...x, ...p }));

  const save = async () => {
    setBusy(true);
    try {
      const body = toRulePayload(f);
      if (rule) await patch(`/v1/access-rules/${rule.rule_id}`, body); else await post('/v1/access-rules', body);
      toast(rule ? 'Rule saved' : 'Rule created');
      onSaved();
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };

  const modeSelect = (value: string, onChange: (v: any) => void, inLabel: string, outLabel: string) => (
    <select className="input" value={value} onChange={(e) => onChange(e.target.value)}><option value="not_in">{outLabel}</option><option value="in">{inLabel}</option></select>
  );
  const check = (on: boolean, label: string, onChange: (v: boolean) => void) => (
    <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} /> <strong className="small">{label}</strong></label>
  );

  return (
    <Modal wide title={rule ? `Edit ${rule.name}` : 'New access rule'} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !f.name.trim()} onClick={save}>{rule ? 'Save' : 'Create'}</button></>}>
      <div className="stack">
        <div className="grid g2">
          <Field label="Name"><input className="input" value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. Tier 1 agents only from the corporate network" autoFocus /></Field>
          <Field label="Description"><input className="input" value={f.description} onChange={(e) => set({ description: e.target.value })} /></Field>
          <Field label="Control" hint="What happens when the rule matches a call.">
            <select className="input" value={f.grant_control} onChange={(e) => set({ grant_control: e.target.value as any })}><option value="block">Block the call</option><option value="require_approval">Hold it for approval</option></select>
          </Field>
          <Field label="State">
            <select className="input" value={f.state} onChange={(e) => set({ state: e.target.value as any })}><option value="report_only">Report only (record, do not enforce)</option><option value="on">On (enforce)</option><option value="off">Off</option></select>
          </Field>
          <Field label="Priority" hint="Lower numbers are listed and evaluated first."><input className="input" type="number" min="0" max="10000" value={f.priority} onChange={(e) => set({ priority: e.target.value })} /></Field>
        </div>

        <h4>Assigned to</h4>
        {check(f.all, 'All agents', (v) => set({ all: v }))}
        {!f.all && <div className="grid g2">
          <Field label="Agents"><MultiSelect values={f.include.agent_ids} onChange={(v) => set({ include: { ...f.include, agent_ids: v } })} options={agentOptions} placeholder="Select agents…" ariaLabel="Agents" /></Field>
          <Field label="Risk tiers"><MultiSelect values={f.include.risk_tiers} onChange={(v) => set({ include: { ...f.include, risk_tiers: v } })} options={['1', '2', '3', '4'].map((t) => ({ value: t, label: `Tier ${t}` }))} ariaLabel="Risk tiers" /></Field>
          <Field label="Platforms"><MultiSelect values={f.include.platforms} onChange={(v) => set({ include: { ...f.include, platforms: v } })} options={PLATFORM_OPTIONS} allowCustom ariaLabel="Platforms" /></Field>
          <Field label="Categories"><MultiSelect values={f.include.categories} onChange={(v) => set({ include: { ...f.include, categories: v } })} options={CATEGORY_OPTIONS} ariaLabel="Categories" /></Field>
        </div>}
        <div className="grid g2">
          <Field label="Except these agents"><MultiSelect values={f.exclude.agent_ids} onChange={(v) => set({ exclude: { ...f.exclude, agent_ids: v } })} options={agentOptions} placeholder="Select agents…" ariaLabel="Excluded agents" /></Field>
          <Field label="Except these platforms"><MultiSelect values={f.exclude.platforms} onChange={(v) => set({ exclude: { ...f.exclude, platforms: v } })} options={PLATFORM_OPTIONS} allowCustom ariaLabel="Excluded platforms" /></Field>
        </div>

        <h4>Conditions</h4>
        <p className="small muted">The rule applies when every condition you turn on matches. With none, it applies to every call.</p>
        {check(f.networks.on, 'Network', (on) => set({ networks: { ...f.networks, on } }))}
        {f.networks.on && <div className="grid g2">
          <Field label="Matches when the caller is">{modeSelect(f.networks.mode, (mode) => set({ networks: { ...f.networks, mode } }), 'Inside these networks', 'Outside these networks')}</Field>
          <Field label="Networks" hint="IP addresses or CIDR blocks, one per line."><textarea className="input mono" rows={3} value={f.networks.cidrs} onChange={(e) => set({ networks: { ...f.networks, cidrs: e.target.value } })} placeholder={'10.0.0.0/8\n203.0.113.7'} /></Field>
        </div>}
        {check(f.schedule.on, 'Time', (on) => set({ schedule: { ...f.schedule, on } }))}
        {f.schedule.on && <div className="grid g2">
          <Field label="Matches when the call is">{modeSelect(f.schedule.mode, (mode) => set({ schedule: { ...f.schedule, mode } }), 'Within the window', 'Outside the window')}</Field>
          <Field label="Days"><div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>{DAY_LABELS.map((d, i) => (
            <label key={d} className="row small" style={{ gap: 4 }}><input type="checkbox" checked={f.schedule.days.includes(i + 1)} onChange={() => set({ schedule: { ...f.schedule, days: toggle(f.schedule.days, i + 1) } })} />{d}</label>
          ))}</div></Field>
          <Field label="From"><input className="input" type="time" value={f.schedule.start} onChange={(e) => set({ schedule: { ...f.schedule, start: e.target.value } })} /></Field>
          <Field label="Until" hint="Earlier than From means the window runs overnight."><input className="input" type="time" value={f.schedule.end} onChange={(e) => set({ schedule: { ...f.schedule, end: e.target.value } })} /></Field>
          <Field label="Time zone" hint="Empty: each agent's own time zone.">
            <select className="input" value={f.schedule.timezone} onChange={(e) => set({ schedule: { ...f.schedule, timezone: e.target.value } })}><option value="">Agent time zone</option>{TIMEZONE_OPTIONS.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}</select>
          </Field>
        </div>}
        {check(f.environments.on, 'Environment', (on) => set({ environments: { ...f.environments, on } }))}
        {f.environments.on && <div className="grid g2">
          <Field label="Matches when the environment">{modeSelect(f.environments.mode, (mode) => set({ environments: { ...f.environments, mode } }), 'Is one of', 'Is not one of (or not declared)')}</Field>
          <Field label="Environments" hint="Agents declare it with the x-agent-environment header."><input className="input" value={f.environments.values} onChange={(e) => set({ environments: { ...f.environments, values: e.target.value } })} placeholder="prod, staging" /></Field>
        </div>}
        <div className="grid g2">
          <Field label="Phases" hint="Empty: model calls, tool calls and delegation.">
            <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>{Object.entries(PHASE_LABELS).map(([k, l]) => (
              <label key={k} className="row small" style={{ gap: 4 }}><input type="checkbox" checked={f.phases.includes(k)} onChange={() => set({ phases: toggle(f.phases, k) })} />{l}</label>
            ))}</div>
          </Field>
          <Field label="Tool operations" hint="Empty: any. Set one to limit the rule to tool calls of that kind.">
            <div className="row" style={{ gap: 10 }}>{['read', 'write'].map((o) => (
              <label key={o} className="row small" style={{ gap: 4 }}><input type="checkbox" checked={f.operations.includes(o)} onChange={() => set({ operations: toggle(f.operations, o) })} />{o === 'read' ? 'Read' : 'Write'}</label>
            ))}</div>
          </Field>
          <Field label="Request risk" hint="From the gateway's prompt-injection, secret and personal-data detectors.">
            <select className="input" value={f.risk} onChange={(e) => set({ risk: e.target.value })}><option value="">Any</option><option value="low">Low or higher</option><option value="medium">Medium or higher</option><option value="high">High</option></select>
          </Field>
          <Field label="Called by">
            <select className="input" value={f.delegated} onChange={(e) => set({ delegated: e.target.value as any })}><option value="">Anyone</option><option value="true">An orchestrator agent</option><option value="false">Directly (no orchestrator)</option></select>
          </Field>
          <Field label="Key older than (days)" hint="Match calls made with a key issued more than this many days ago."><input className="input" type="number" min="1" value={f.credential_age} onChange={(e) => set({ credential_age: e.target.value })} placeholder="e.g. 60" /></Field>
        </div>
      </div>
    </Modal>
  );
}
