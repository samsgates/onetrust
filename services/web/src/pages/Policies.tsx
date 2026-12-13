import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Icon } from '../components/icons';
import { Page } from '../components/Layout';
import { Card, Combobox, Empty, ErrorBox, Field, Loading, Modal, MultiSelect, Pill, Stat, StatusPill, Tabs, type SelectOption } from '../components/ui';
import { post } from '../lib/api';
import { num } from '../lib/format';
import { PII_ENTITY_OPTIONS, PRESET_MODEL_OPTIONS, mergeOptions } from '../lib/options';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

interface BuilderRule { rule: string; when: any; then: any }

const EMPTY_RULE: BuilderRule = { rule: 'new_rule', when: { phase: 'tool_call' }, then: { result: 'require_approval', route: 'teams:approvals', timeout_s: 900, on_timeout: 'deny' } };
const COMMON_TOOLS: SelectOption[] = [
  { value: 'servicenow.incident.update', label: 'servicenow.incident.update', hint: 'ITSM' },
  { value: 'servicenow.change.create', label: 'servicenow.change.create', hint: 'ITSM' },
  { value: 'jira.issue.create', label: 'jira.issue.create', hint: 'Jira' },
  { value: 'salesforce.case.update', label: 'salesforce.case.update', hint: 'CRM' },
  { value: 'email.send', label: 'email.send', hint: 'Email' },
  { value: 'slack.message.post', label: 'slack.message.post', hint: 'Slack' },
  { value: 'github.pr.merge', label: 'github.pr.merge', hint: 'GitHub' },
];
const TIMEOUT_PRESETS = [
  { value: '60', label: '1 minute (60s)' },
  { value: '300', label: '5 minutes (300s)' },
  { value: '900', label: '15 minutes (900s)' },
  { value: '1800', label: '30 minutes (1800s)' },
  { value: '3600', label: '1 hour (3600s)' },
  { value: '14400', label: '4 hours (14400s)' },
  { value: '86400', label: '24 hours (86400s)' },
];
const RPM_PRESETS = [10, 30, 60, 120, 300, 600, 1200];

export default function Policies() {
  const [params, setParams] = useSearchParams();
  const summary = useApi<any>('/v1/policies/summary');
  const list = useApi<any>('/v1/policies');
  const [creating, setCreating] = useState(false);
  const [q, setQ] = useState('');
  const [modeFilter, setModeFilter] = useState('');
  const [phaseFilter, setPhaseFilter] = useState('');
  const { can } = useSession();
  const selectedKey = params.get('key');
  const allItems: any[] = list.data?.items ?? [];
  const filtered = useMemo(() => {
    const query = q.trim().toLowerCase();
    return allItems.filter((p) => {
      if (modeFilter && p.mode !== modeFilter) return false;
      if (phaseFilter && !(p.phases ?? []).includes(phaseFilter)) return false;
      if (query && !String(p.key).toLowerCase().includes(query) && !String(p.name ?? '').toLowerCase().includes(query)) return false;
      return true;
    });
  }, [allItems, q, modeFilter, phaseFilter]);
  const selected = allItems.find((p: any) => p.key === selectedKey) ?? null;
  const s = summary.data;
  const hasFilters = Boolean(q || modeFilter || phaseFilter);

  return (
    <Page title="Policies" sub="Policy as code: authored, tested, dry-run on real traffic, then enforced at every gateway" actions={can('policies:write') && <button className="btn primary" onClick={() => setCreating(true)}>New policy</button>}>
      <div className="grid g4">
        <Stat label="Policies in enforce mode" value={s ? num(s.enforce_mode) : '—'} />
        <Stat label="Violations this week" value={s ? num(s.violations_7d) : '—'} />
        <Stat label="Agents with no policy bundle" value={s ? num(s.agents_without_policy) : '—'} tone={s?.agents_without_policy ? 'warn' : undefined} />
        <Stat label="Access checks per second" value={s ? num(s.fga_checks_per_sec, 1) : '—'} />
      </div>
      <div className={selected ? 'grid g-1-2' : ''}>
        <Card flush title="Policies">
          <div className="row" style={{ padding: '12px 16px', gap: 10, borderBottom: '1px solid var(--bd)' }}>
            <input className="input" style={{ maxWidth: 200 }} placeholder="Search policies…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search policies" />
            <select className="input" style={{ width: 135 }} value={modeFilter} onChange={(e) => setModeFilter(e.target.value)} aria-label="Mode">
              <option value="">Mode: All</option>
              <option value="enforce">Enforce</option>
              <option value="monitor">Monitor</option>
              <option value="off">Off</option>
            </select>
            <select className="input" style={{ width: 145 }} value={phaseFilter} onChange={(e) => setPhaseFilter(e.target.value)} aria-label="Phase">
              <option value="">Phase: All</option>
              <option value="model_call">Model call</option>
              <option value="tool_call">Tool call</option>
              <option value="output">Output</option>
              <option value="delegate">Delegation</option>
            </select>
            {hasFilters && <button className="btn sm ghost" onClick={() => { setQ(''); setModeFilter(''); setPhaseFilter(''); }}>Clear</button>}
          </div>
          <ErrorBox error={list.error} onRetry={list.reload} />
          {!list.data ? <div style={{ padding: 20 }}><Loading /></div> : (
            <div className="table-wrap">
              <table className="t">
                <thead><tr><th>Policy</th>{!selected && <th>What it does</th>}<th>Mode</th><th>Status</th><th className="right">Hits, 7 days</th></tr></thead>
                <tbody>
                  {filtered.length === 0 && <tr><td colSpan={5}><Empty>No policies match these filters.</Empty></td></tr>}
                  {filtered.map((p: any) => (
                    <tr key={p.policy_id} className="clickable" onClick={() => setParams({ key: p.key })} style={p.key === selectedKey ? { outline: '2px solid var(--tx)', outlineOffset: -2 } : undefined}>
                      <td><strong className="mono">{p.key}</strong><div className="muted small">{p.phases.join(', ')}</div></td>
                      {!selected && <td className="small">{p.name}</td>}
                      <td><StatusPill status={p.mode} label={p.mode === 'off' ? 'Off' : p.mode === 'enforce' ? 'Enforce' : 'Monitor'} /></td>
                      <td><StatusPill status={p.status === 'active' ? 'live' : p.latest_status ?? p.status} label={p.status === 'active' ? `v${p.active_version} active` : `v${p.latest_version} ${p.latest_status}`} /></td>
                      <td className="right num">{num(p.hits_7d)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        {selected && <PolicyEditor key={selected.policy_id} policyId={selected.policy_id} onChange={() => { list.reload(); summary.reload(); }} />}
      </div>
      {creating && <NewPolicy onClose={() => setCreating(false)} onDone={(k) => { setCreating(false); list.reload(); setParams({ key: k }); }} />}
    </Page>
  );
}

function PolicyEditor({ policyId, onChange }: { policyId: string; onChange: () => void }) {
  const p = useApi<any>(`/v1/policies/${policyId}`);
  const toast = useToast();
  const { can } = useSession();
  const [tab, setTab] = useState<'builder' | 'rego' | 'tests'>('rego');
  const [rego, setRego] = useState('');
  const [tests, setTests] = useState('');
  const [rules, setRules] = useState<BuilderRule[]>([EMPTY_RULE]);
  const [result, setResult] = useState<any>(null);
  const [busy, setBusy] = useState('');
  const [rollbackVer, setRollbackVer] = useState<any>(null);
  const latest = p.data?.versions?.[0];
  useEffect(() => { if (latest) { setRego(latest.rego); setTests(latest.tests_rego ?? ''); setResult(latest.test_result ? { test: latest.test_result, dry: latest.dry_run_result } : null); } }, [latest]);
  const dirty = latest && (rego !== latest.rego || tests !== (latest.tests_rego ?? ''));
  const run = async (label: string, fn: () => Promise<void>) => { setBusy(label); try { await fn(); } catch (e) { toast((e as Error).message, true); } finally { setBusy(''); } };
  const saveVersion = () => run('save', async () => { const v = await post(`/v1/policies/${policyId}/versions`, { rego, tests_rego: tests }); toast(`Saved as v${v.version}`); await p.reload(); onChange(); });
  if (!p.data) return <Card><Loading /></Card>;
  const pol = p.data;
  return (
    <Card title={<div className="stack" style={{ gap: 2 }}><h2>Edit: <span className="mono">{pol.key}</span></h2><span className="muted small">{pol.name} · v{latest?.version} {latest?.status} · fails {pol.fail_mode}</span></div>}
      actions={<StatusPill status={pol.mode} />}>
      <div className="stack lg">
        <Tabs value={tab} onChange={setTab} tabs={[{ key: 'builder', label: 'Builder' }, { key: 'rego', label: 'Rego' }, { key: 'tests', label: 'Tests' }]} />
        {tab === 'rego' && <textarea className="input code" spellCheck={false} value={rego} onChange={(e) => setRego(e.target.value)} aria-label="Rego source" readOnly={!can('policies:write')} />}
        {tab === 'tests' && <textarea className="input code" spellCheck={false} value={tests} onChange={(e) => setTests(e.target.value)} aria-label="Rego tests" readOnly={!can('policies:write')} placeholder="package platform.policies.example_test …" />}
        {tab === 'builder' && <RuleBuilder rules={rules} setRules={setRules} onGenerate={(r) => { setRego(r); setTab('rego'); }} policyKey={pol.key} />}
        {result?.test && <div className={`banner ${result.test.failed === 0 && result.test.passed > 0 ? 'pos' : 'neg'}`}><div><strong>{result.test.passed} of {result.test.passed + result.test.failed} tests pass</strong>{(result.test.compile_errors ?? []).map((e: string) => <div key={e} className="mono small">{e}</div>)}{(result.test.results ?? []).filter((r: any) => !r.pass).map((r: any) => <div key={r.name} className="small">✕ {r.name}{r.error ? `: ${r.error}` : ''}</div>)}</div></div>}
        {result?.dry && <div className="banner info"><div><strong>Dry run on last {result.dry.days} days:</strong> {num(result.dry.would_change)} of {num(result.dry.evaluated)} decisions would change.{(result.dry.examples ?? []).slice(0, 3).map((x: any) => <div key={x.decision_id} className="small mono">{x.decision_id}: {x.before} → {x.after}</div>)}</div></div>}
        {can('policies:write') && (
          <div className="row">
            <button className="btn" disabled={!dirty || !!busy} onClick={saveVersion}>Save new version</button>
            <button className="btn" disabled={!!busy || dirty} onClick={() => run('test', async () => { const r = await post(`/v1/policies/${policyId}/versions/${latest.version}/test`); setResult((x: any) => ({ ...x, test: r })); p.reload(); })}>{busy === 'test' ? 'Running…' : 'Run tests'}</button>
            <button className="btn" disabled={!!busy || dirty} onClick={() => run('dry', async () => { const r = await post(`/v1/policies/${policyId}/versions/${latest.version}/dry-run`, { days: 7 }); setResult((x: any) => ({ ...x, dry: r })); })}>{busy === 'dry' ? 'Running…' : 'Dry run, 7 days'}</button>
            {can('policies:activate') && <>
              <button className="btn" disabled={!!busy || dirty} onClick={() => run('mon', async () => { await post(`/v1/policies/${policyId}/versions/${latest.version}/activate`, { mode: 'monitor' }); toast('Active in monitor mode'); p.reload(); onChange(); })}>Activate in monitor</button>
              <button className="btn primary" disabled={!!busy || dirty} onClick={() => run('enf', async () => { const r = await post(`/v1/policies/${policyId}/versions/${latest.version}/activate`, { mode: 'enforce' }); toast(r.approval_request_id ? 'Enforcement sent for two-person approval' : 'Enforcing'); p.reload(); onChange(); })}>Activate in enforce</button>
            </>}
          </div>
        )}
        {dirty && <span className="small warn">Unsaved changes. Save a new version before testing or activating.</span>}
        <div className="stack">
          <h3>Versions</h3>
          {pol.versions.map((v: any) => {
            const canRollback = can('policies:activate') && v.status !== 'active' && ['superseded', 'tested'].includes(v.status);
            return (
              <div key={v.version} className="list-row small">
                <Pill>v{v.version}</Pill>
                <StatusPill status={v.status} />
                <span className="muted grow">{v.created_by} · {new Date(v.created_at).toLocaleString()}</span>
                {canRollback && (
                  <button className="btn sm ghost" onClick={() => setRollbackVer(v)}>
                    <Icon name="rollback" size={14} /> Roll back
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
      {rollbackVer && (
        <RollbackDialog
          pol={pol}
          version={rollbackVer}
          onClose={() => setRollbackVer(null)}
          onDone={() => { setRollbackVer(null); p.reload(); onChange(); }}
        />
      )}
    </Card>
  );
}

function RollbackDialog({ pol, version, onClose, onDone }: { pol: any; version: any; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [mode, setMode] = useState<'monitor' | 'enforce'>(pol.mode === 'enforce' ? 'enforce' : 'monitor');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={`Roll back ${pol.key} to v${version.version}`} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn danger" disabled={busy || reason.trim().length < 5} onClick={async () => {
        setBusy(true);
        try {
          const r = await post(`/v1/policies/${pol.policy_id}/rollback`, { version: version.version, mode, reason: reason.trim() });
          toast(r.approval_request_id ? `Rollback to v${version.version} sent for approval` : `Rolled back to v${version.version}`);
          onDone();
        } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
      }}>{busy ? 'Rolling back…' : `Roll back to v${version.version}`}</button>
    </>}>
      <p className="muted small">Restores previously verified version v{version.version} immediately and rebuilds the gateway policy bundle.</p>
      <Field label="Target mode">
        <select className="input" value={mode} onChange={(e) => setMode(e.target.value as 'monitor' | 'enforce')}>
          <option value="enforce">Enforce</option>
          <option value="monitor">Monitor only</option>
        </select>
      </Field>
      <Field label="Reason (min 5 characters, audited)">
        <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. False positives blocking L1 tickets" autoFocus />
      </Field>
    </Modal>
  );
}

function RuleBuilder({ rules, setRules, onGenerate, policyKey }: { rules: BuilderRule[]; setRules: (r: BuilderRule[]) => void; onGenerate: (rego: string) => void; policyKey: string }) {
  const toast = useToast();
  const modelsApi = useApi<any>('/v1/models');
  const mcpApi = useApi<any>('/v1/mcp-servers?limit=200');
  const channelsApi = useApi<any>('/v1/admin/channels');

  const modelOptions = useMemo<SelectOption[]>(() => mergeOptions((modelsApi.data?.items ?? []).map((m: any) => ({ value: m.name, label: m.name, hint: m.provider || undefined })), PRESET_MODEL_OPTIONS), [modelsApi.data]);
  const toolOptions = useMemo<SelectOption[]>(() => mergeOptions((mcpApi.data?.items ?? []).map((s: any) => ({ value: `${s.slug}.*`, label: `${s.slug}.*`, hint: `MCP · ${s.name}` })), COMMON_TOOLS), [mcpApi.data]);
  const channelOptions = useMemo<SelectOption[]>(() => (channelsApi.data?.items ?? []).map((c: any) => ({ value: `${c.type}:${c.name}`, label: c.name, hint: c.type })), [channelsApi.data]);

  const upd = (i: number, path: 'when' | 'then' | 'rule', k: string, v: any) => setRules(rules.map((r, j) => (j !== i ? r : path === 'rule' ? { ...r, rule: v } : { ...r, [path]: { ...r[path], [k]: v === '' || v === undefined ? undefined : v } })));
  return (
    <div className="stack lg">
      {rules.map((r, i) => (
        <div key={i} className="card stack" style={{ background: 'var(--sf)' }}>
          <Field label="Rule id"><input className="input mono" value={r.rule} onChange={(e) => upd(i, 'rule', '', e.target.value)} /></Field>
          <strong>When</strong>
          <div className="grid g3">
            <Field label="Phase">
              <select className="input" value={r.when.phase ?? ''} onChange={(e) => upd(i, 'when', 'phase', e.target.value)}>
                <option value="">Any phase</option>
                <option value="model_call">Model call</option>
                <option value="tool_call">Tool call</option>
                <option value="output">Output</option>
                <option value="delegate">Delegation</option>
              </select>
            </Field>
            <Field label="Tools">
              <MultiSelect values={r.when.tools ?? []} onChange={(vals) => upd(i, 'when', 'tools', vals.length ? vals : undefined)} options={toolOptions} allowCustom placeholder="Any tool" ariaLabel="Tools" />
            </Field>
            <Field label="Operation">
              <select className="input" value={r.when.operation ?? ''} onChange={(e) => upd(i, 'when', 'operation', e.target.value)}>
                <option value="">Any operation</option><option value="read">Read</option><option value="write">Write</option>
              </select>
            </Field>
            <Field label="Resource priority">
              <select className="input" value={r.when.resource_priority ?? ''} onChange={(e) => upd(i, 'when', 'resource_priority', e.target.value === '' ? undefined : Number(e.target.value))}>
                <option value="">Any priority</option>
                <option value="1">P1 · Critical (1)</option>
                <option value="2">P2 · High (2)</option>
                <option value="3">P3 · Medium (3)</option>
                <option value="4">P4 · Low (4)</option>
              </select>
            </Field>
            <Field label="Autonomy at least">
              <select className="input" value={r.when.min_autonomy ?? ''} onChange={(e) => upd(i, 'when', 'min_autonomy', e.target.value === '' ? undefined : Number(e.target.value))}>
                <option value="">Any autonomy</option>
                <option value="0">0 · Suggests only</option>
                <option value="1">1 · Acts with approval</option>
                <option value="2">2 · Acts within bounds</option>
                <option value="3">3 · Acts freely</option>
              </select>
            </Field>
            <Field label="Cost cap used at least">
              <select className="input" value={r.when.cost_cap_pct_gte ?? ''} onChange={(e) => upd(i, 'when', 'cost_cap_pct_gte', e.target.value === '' ? undefined : Number(e.target.value))}>
                <option value="">No threshold</option>
                <option value="0.5">50 %</option>
                <option value="0.75">75 %</option>
                <option value="0.8">80 %</option>
                <option value="0.9">90 %</option>
                <option value="0.95">95 %</option>
                <option value="1">100 %</option>
                <option value="1.2">120 %</option>
              </select>
            </Field>
            {r.when.phase === 'delegate' && (
              <>
                <Field label="Delegation depth at least">
                  <select className="input" value={r.when.delegation_depth_gte ?? ''} onChange={(e) => upd(i, 'when', 'delegation_depth_gte', e.target.value === '' ? undefined : Number(e.target.value))}>
                    <option value="">Any depth</option>
                    {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((d) => <option key={d} value={d}>{d} {d === 1 ? 'hop' : 'hops'}</option>)}
                  </select>
                </Field>
                <Field label="Unregistered delegation">
                  <select className="input" value={r.when.undeclared_delegation ? 'true' : ''} onChange={(e) => upd(i, 'when', 'undeclared_delegation', e.target.value === 'true' ? true : undefined)}>
                    <option value="">Any delegation</option>
                    <option value="true">Only undeclared targets</option>
                  </select>
                </Field>
              </>
            )}
          </div>
          <strong>Then</strong>
          <div className="grid g3">
            <Field label="Result">
              <select className="input" value={r.then.result} onChange={(e) => upd(i, 'then', 'result', e.target.value)}>
                {['deny', 'require_approval', 'throttle', 'route', 'redact', 'transform'].map((x) => <option key={x} value={x}>{x.replace('_', ' ')}</option>)}
              </select>
            </Field>
            {r.then.result === 'require_approval' && <>
              <Field label="Ask in">
                <Combobox value={r.then.route ?? ''} onChange={(v) => upd(i, 'then', 'route', v)} options={channelOptions} allowCustom placeholder="Select channel or enter route…" ariaLabel="Approval channel" />
              </Field>
              <Field label="Hold timeout">
                <select className="input" value={String(r.then.timeout_s ?? 900)} onChange={(e) => upd(i, 'then', 'timeout_s', Number(e.target.value))}>
                  {TIMEOUT_PRESETS.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                </select>
              </Field>
              <Field label="When hold expires">
                <select className="input" value={r.then.on_timeout ?? 'deny'} onChange={(e) => upd(i, 'then', 'on_timeout', e.target.value)}>
                  <option value="deny">Deny (fail closed)</option>
                  <option value="allow">Allow (fail open)</option>
                </select>
              </Field>
            </>}
            {r.then.result === 'route' && (
              <Field label="Route to model">
                <Combobox value={r.then.target_model ?? ''} onChange={(v) => upd(i, 'then', 'target_model', v)} options={modelOptions} allowCustom placeholder="Select model…" ariaLabel="Target model" />
              </Field>
            )}
            {r.then.result === 'redact' && (
              <Field label="Entities to redact">
                <MultiSelect values={r.then.redact ?? []} onChange={(vals) => upd(i, 'then', 'redact', vals.length ? vals : undefined)} options={PII_ENTITY_OPTIONS} allowCustom placeholder="Select PII types…" ariaLabel="Entities to redact" />
              </Field>
            )}
            {r.then.result === 'throttle' && (
              <Field label="Max requests / min">
                <select className="input" value={String(r.then.max_rpm ?? 60)} onChange={(e) => upd(i, 'then', 'max_rpm', Number(e.target.value))}>
                  {RPM_PRESETS.map((n) => <option key={n} value={n}>{n} req / min</option>)}
                </select>
              </Field>
            )}
          </div>
          {rules.length > 1 && <button className="btn sm ghost" style={{ alignSelf: 'flex-start' }} onClick={() => setRules(rules.filter((_, j) => j !== i))}>Remove rule</button>}
        </div>
      ))}
      <div className="row">
        <button className="btn sm" onClick={() => setRules([...rules, { ...EMPTY_RULE, rule: `rule_${rules.length + 1}` }])}>Add rule</button>
        <button className="btn sm primary" onClick={async () => { try { const r = await post('/v1/policies/builder/preview', { key: policyKey, rules }); onGenerate(r.rego); } catch (e) { toast((e as Error).message, true); } }}>Generate Rego</button>
      </div>
    </div>
  );
}

function NewPolicy({ onClose, onDone }: { onClose: () => void; onDone: (key: string) => void }) {
  const [f, setF] = useState({ key: '', name: '', description: '', fail_mode: 'open', phases: ['tool_call'] as string[] });
  const toast = useToast();
  return (
    <Modal title="New policy" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!/^[a-z0-9][a-z0-9._-]{1,80}$/.test(f.key) || f.name.length < 2 || f.phases.length === 0} onClick={async () => {
      try {
        await post('/v1/policies', { ...f, builder: [{ ...EMPTY_RULE, rule: 'example_rule', when: { phase: f.phases[0], tools: ['example.tool'] } }] });
        toast('Policy created as a draft'); onDone(f.key);
      } catch (e) { toast((e as Error).message, true); }
    }}>Create draft</button></>}>
      <Field label="Key" hint="Lowercase, e.g. external-email"><input className="input mono" value={f.key} onChange={(e) => setF({ ...f, key: e.target.value })} /></Field>
      <Field label="Name"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
      <Field label="Description"><input className="input" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
      <Field label="Phases">
        <div className="row" style={{ gap: 16 }}>
          {['model_call', 'tool_call', 'output', 'delegate'].map((ph) => (
            <label key={ph} className="check">
              <input type="checkbox" checked={f.phases.includes(ph)} onChange={(e) => setF({ ...f, phases: e.target.checked ? [...f.phases, ph] : f.phases.filter((x) => x !== ph) })} />
              {ph.replace('_', ' ')}
            </label>
          ))}
        </div>
      </Field>
      <Field label="If the policy cannot be evaluated"><select className="input" value={f.fail_mode} onChange={(e) => setF({ ...f, fail_mode: e.target.value })}><option value="open">Fail open (allow)</option><option value="closed">Fail closed (deny)</option></select></Field>
    </Modal>
  );
}
