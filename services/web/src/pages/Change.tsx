import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Card, Combobox, Confirm, Empty, ErrorBox, Field, Loading, Modal, Pill, Stat, StatusPill, Tabs, type SelectOption } from '../components/ui';
import { Page } from '../components/Layout';
import { post } from '../lib/api';
import { ago, dateTime, money, num, pct, platformLabel, titleCase } from '../lib/format';
import { PRESET_MODEL_OPTIONS, mergeOptions } from '../lib/options';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

type TabKey = 'recommendations' | 'findings' | 'actions' | 'experiments';

export default function Change() {
  const [params] = useSearchParams();
  const focusFinding = params.get('finding') ?? '';
  const initialAgent = params.get('agent_id') ?? '';
  const [tab, setTab] = useState<TabKey>(focusFinding ? 'findings' : 'recommendations');
  const [agentFilter, setAgentFilter] = useState(initialAgent);
  const [sevFilter, setSevFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');

  const allAgents = useApi<any>('/v1/agents?limit=500&sort=name');
  const recs = useApi<any>('/v1/recommendations?status=open');
  const findings = useApi<any>('/v1/findings');
  const actions = useApi<any>('/v1/actions');
  const exps = useApi<any>('/v1/experiments');
  const { can } = useSession();
  const toast = useToast();
  const [dismiss, setDismiss] = useState<any>(null);
  const [newAction, setNewAction] = useState(false);
  const [newExp, setNewExp] = useState(false);
  const [cancelAct, setCancelAct] = useState<any>(null);
  const [stopExp, setStopExp] = useState<any>(null);
  const [promoteExp, setPromoteExp] = useState<any>(null);

  const agentOptions = useMemo<SelectOption[]>(() => (allAgents.data?.items ?? []).map((a: any) => ({
    value: a.agent_id,
    label: a.name,
    hint: platformLabel(a.platform),
  })), [allAgents.data]);

  const open = useMemo(() => (recs.data?.items ?? []).filter((r: any) => !agentFilter || r.agent_id === agentFilter), [recs.data, agentFilter]);
  const filteredFindings = useMemo(() => (findings.data?.items ?? []).filter((f: any) => {
    if (agentFilter && f.agent_id !== agentFilter) return false;
    if (sevFilter && f.severity !== sevFilter) return false;
    if (statusFilter && f.status !== statusFilter) return false;
    return true;
  }), [findings.data, agentFilter, sevFilter, statusFilter]);
  const filteredActions = useMemo(() => (actions.data?.items ?? []).filter((a: any) => !agentFilter || a.agent_id === agentFilter), [actions.data, agentFilter]);
  const filteredExps = useMemo(() => (exps.data?.items ?? []).filter((e: any) => !agentFilter || e.agent_id === agentFilter), [exps.data, agentFilter]);

  const potential = open.reduce((a: number, r: any) => a + Number(r.expected_delta_value ?? 0), 0);
  const accept = async (r: any, ticket: boolean) => {
    try { await post(`/v1/recommendations/${r.rec_id}/accept`, { create_ticket: ticket }); toast(ticket ? 'Accepted and ticket raised' : 'Accepted; an action was created'); recs.reload(); actions.reload(); }
    catch (e) { toast((e as Error).message, true); }
  };

  return (
    <Page title="Change actions" sub="Findings become recommendations, recommendations become tracked actions with measured impact"
      actions={<>
        <div style={{ width: 220 }}>
          <Combobox value={agentFilter} onChange={setAgentFilter} options={agentOptions} placeholder="Agent: All" ariaLabel="Filter by agent" />
        </div>
        {can('findings:write') && <button className="btn" onClick={async () => { try { await post('/v1/findings/detect'); toast('Detection queued; new findings appear in a minute'); } catch (e) { toast((e as Error).message, true); } }}>Run detection</button>}
        {can('experiments:write') && <button className="btn" onClick={() => setNewExp(true)}>New experiment</button>}
        {can('actions:create') && <button className="btn primary" onClick={() => setNewAction(true)}>New action</button>}
      </>}>
      <div className="grid g4">
        <Stat label="Open recommendations" value={recs.data ? num(open.length) : '—'} />
        <Stat label="Value on the table, per month" value={recs.data ? money(potential) : '—'} tone="pos" />
        <Stat label="Open findings" value={findings.data ? num(filteredFindings.length) : '—'} />
        <Stat label="Actions in progress" value={actions.data ? num(filteredActions.filter((a: any) => !['executed', 'verified', 'cancelled', 'failed', 'rejected'].includes(a.state)).length) : '—'} />
      </div>
      <Tabs value={tab} onChange={setTab} tabs={[{ key: 'recommendations', label: 'Recommendations' }, { key: 'findings', label: 'Findings' }, { key: 'actions', label: 'Actions' }, { key: 'experiments', label: 'Experiments' }]} />
      {tab === 'recommendations' && (
        <div className="stack lg">
          <ErrorBox error={recs.error} onRetry={recs.reload} />
          {!recs.data ? <Loading /> : open.length === 0 ? <Card><Empty>No open recommendations.</Empty></Card> : open.map((r: any) => (
            <Card key={r.rec_id}>
              <div className="row" style={{ alignItems: 'flex-start' }}>
                <div className="grow stack" style={{ gap: 6 }}>
                  <div className="row"><Pill>{titleCase(r.playbook)}</Pill><Pill tone="info">{titleCase(r.effort)} effort</Pill><span className="muted small">confidence {pct(r.confidence)}</span></div>
                  <h3>{r.title}</h3>
                  <p className="muted small" style={{ margin: 0 }}>{r.rationale}</p>
                  {r.agent_id && <Link className="small" to={`/agents/${r.agent_id}`}>Open agent</Link>}
                </div>
                <div className="stack" style={{ alignItems: 'flex-end', minWidth: 180 }}>
                  <span className="stat-value pos">{money(Number(r.expected_delta_value))}</span><span className="muted small">expected per month</span>
                  {can('recommendations:decide') && <div className="row"><button className="btn sm ghost" onClick={() => setDismiss(r)}>Dismiss</button>{r.action_type === 'itsm_ticket' && <button className="btn sm" onClick={() => accept(r, true)}>Raise ticket</button>}<button className="btn sm primary" onClick={() => accept(r, false)}>Accept</button></div>}
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
      {tab === 'findings' && (
        <Card flush>
          <div className="row" style={{ padding: '12px 16px', gap: 10, borderBottom: '1px solid var(--bd)' }}>
            <select className="input" style={{ width: 155 }} value={sevFilter} onChange={(e) => setSevFilter(e.target.value)} aria-label="Severity">
              <option value="">Severity: All</option>
              <option value="critical">Critical</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
            <select className="input" style={{ width: 155 }} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="Status">
              <option value="">Status: All</option>
              <option value="open">Open</option>
              <option value="acknowledged">Acknowledged</option>
              <option value="resolved">Resolved</option>
              <option value="dismissed">Dismissed</option>
            </select>
            {(sevFilter || statusFilter || agentFilter) && (
              <button className="btn sm ghost" onClick={() => { setSevFilter(''); setStatusFilter(''); setAgentFilter(''); }}>Clear</button>
            )}
          </div>
          {!findings.data ? <div style={{ padding: 20 }}><Loading /></div> : filteredFindings.length === 0 ? <Empty>No findings match these filters.</Empty> : (
            <div className="table-wrap"><table className="t"><thead><tr><th>Finding</th><th>Agent</th><th>Severity</th><th>Status</th><th>Raised</th><th /></tr></thead>
              <tbody>{filteredFindings.map((f: any) => (
                <tr key={f.finding_id} style={f.finding_id === focusFinding ? { outline: '2px solid var(--info)', outlineOffset: -2 } : undefined}>
                  <td><strong>{f.title}</strong><div className="muted small">{f.detail}</div></td>
                  <td>{f.agent_id ? <Link to={`/agents/${f.agent_id}`}>{f.agent_name}</Link> : '—'}</td>
                  <td><StatusPill status={f.severity} /></td><td><StatusPill status={f.status} /></td><td className="small">{ago(f.detected_at)}</td>
                  <td className="right">{can('findings:write') && f.status === 'open' && <button className="btn sm" onClick={async () => { await post(`/v1/findings/${f.finding_id}/status`, { status: 'acknowledged' }).catch((e) => toast(e.message, true)); findings.reload(); }}>Acknowledge</button>}</td>
                </tr>
              ))}</tbody></table></div>
          )}
        </Card>
      )}
      {tab === 'actions' && (
        <Card flush>
          {!actions.data ? <div style={{ padding: 20 }}><Loading /></div> : filteredActions.length === 0 ? <Empty>No actions yet. Accept a recommendation or create an action.</Empty> : (
            <div className="table-wrap"><table className="t"><thead><tr><th>Action</th><th>Type</th><th>State</th><th>External ref</th><th>Created</th><th /></tr></thead>
              <tbody>{filteredActions.map((a: any) => (
                <tr key={a.action_id}><td><strong>{a.title}</strong>{a.agent_name && <div className="muted small">{a.agent_name}</div>}</td><td className="small">{titleCase(a.action_type)}</td><td><StatusPill status={a.state} /></td>
                  <td className="mono small">{a.external_ref ?? '—'}</td><td className="small">{dateTime(a.created_at)}</td>
                  <td className="right">{can('actions:create') && ['proposed', 'pending_approval', 'approved', 'executing'].includes(a.state) && <div className="row" style={{ justifyContent: 'flex-end' }}>
                    <button className="btn sm ghost" onClick={() => setCancelAct(a)}>Cancel</button>
                    {['approved', 'executing'].includes(a.state) && <button className="btn sm" onClick={async () => { await post(`/v1/actions/${a.action_id}/complete`, {}).catch((e) => toast(e.message, true)); actions.reload(); }}>Mark done</button>}
                  </div>}</td></tr>
              ))}</tbody></table></div>
          )}
        </Card>
      )}
      {tab === 'experiments' && (
        <Card flush title="Model & prompt experiments" actions={can('experiments:write') && <button className="btn sm primary" onClick={() => setNewExp(true)}>New experiment</button>}>
          {!exps.data ? <div style={{ padding: 20 }}><Loading /></div> : filteredExps.length === 0 ? <Empty>No experiments yet. Start an A/B model experiment to test cost and quality across live gateway traffic.</Empty> : (
            <div className="table-wrap"><table className="t"><thead><tr><th>Experiment</th><th>Variants</th><th>Winner</th><th>Status</th><th>Started</th><th /></tr></thead>
              <tbody>{filteredExps.map((x: any) => (
                <tr key={x.experiment_id}>
                  <td><strong>{x.name}</strong><div className="muted small">{x.agent_name}</div></td>
                  <td className="small">{(x.variants ?? []).map((v: any) => `${v.key}${v.model ? ` (${v.model})` : ''} ${pct(v.weight)}`).join(' · ')}</td>
                  <td className="small">{x.result?.winner ? <Pill tone="pos">{x.result.winner}</Pill> : '—'}</td>
                  <td><StatusPill status={x.status} /></td>
                  <td className="small">{dateTime(x.started_at ?? x.created_at)}</td>
                  <td className="right">
                    {can('experiments:write') && (
                      <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                        {(x.variants ?? []).length > 0 && !x.result?.promoted_model && (
                          <button className="btn sm primary" onClick={() => setPromoteExp(x)}>Promote winner</button>
                        )}
                        {x.status === 'running' && (
                          <button className="btn sm ghost" onClick={() => setStopExp(x)}>Stop</button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              ))}</tbody></table></div>
          )}
        </Card>
      )}
      {dismiss && <DismissRec rec={dismiss} onClose={() => setDismiss(null)} onDone={() => { setDismiss(null); recs.reload(); }} />}
      {newAction && <NewAction defaultAgentId={agentFilter} onClose={() => setNewAction(false)} onDone={() => { setNewAction(false); actions.reload(); setTab('actions'); }} />}
      {newExp && <NewExperiment defaultAgentId={agentFilter} onClose={() => setNewExp(false)} onDone={() => { setNewExp(false); exps.reload(); actions.reload(); setTab('experiments'); }} />}
      {promoteExp && <PromoteExperiment exp={promoteExp} onClose={() => setPromoteExp(null)} onDone={() => { setPromoteExp(null); exps.reload(); }} />}
      {cancelAct && (
        <Confirm
          title={`Cancel action: ${cancelAct.title}`}
          confirmLabel="Cancel action"
          danger
          body={<p>This cancels the pending action and stops any pending approval steps.</p>}
          onClose={() => setCancelAct(null)}
          onConfirm={async () => {
            try { await post(`/v1/actions/${cancelAct.action_id}/cancel`); toast('Action cancelled'); actions.reload(); }
            catch (e) { toast((e as Error).message, true); }
          }}
        />
      )}
      {stopExp && (
        <Confirm
          title={`Stop experiment: ${stopExp.name}`}
          confirmLabel="Stop experiment"
          danger
          body={<p>Traffic immediately returns to the agent&apos;s primary model after the gateway refreshes its bundle.</p>}
          onClose={() => setStopExp(null)}
          onConfirm={async () => {
            try { await post(`/v1/experiments/${stopExp.experiment_id}/stop`, { reason: 'Stopped from console' }); toast('Experiment stopped'); exps.reload(); }
            catch (e) { toast((e as Error).message, true); }
          }}
        />
      )}
    </Page>
  );
}

function DismissRec({ rec, onClose, onDone }: { rec: any; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const toast = useToast();
  return (
    <Modal title="Dismiss recommendation" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={reason.length < 3} onClick={async () => { try { await post(`/v1/recommendations/${rec.rec_id}/dismiss`, { reason }); onDone(); } catch (e) { toast((e as Error).message, true); } }}>Dismiss</button></>}>
      <p className="small">{rec.title}</p>
      <Field label="Why is this not worth doing?"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} autoFocus /></Field>
    </Modal>
  );
}

const TYPES = ['itsm_ticket', 'manual', 'pause', 'resume', 'restrict', 'model_route', 'policy_change', 'remove_permissions', 'revoke_identity', 'retire'];
function NewAction({ defaultAgentId, onClose, onDone }: { defaultAgentId: string; onClose: () => void; onDone: () => void }) {
  const agents = useApi<any>('/v1/agents?limit=500&sort=name');
  const modelsApi = useApi<any>('/v1/models');
  const [f, setF] = useState({ agent_id: defaultAgentId, action_type: 'manual', title: '', reason: '', target_model: '', priority: '2' });
  const toast = useToast();
  const agentOptions = useMemo<SelectOption[]>(() => (agents.data?.items ?? []).map((a: any) => ({ value: a.agent_id, label: a.name, hint: platformLabel(a.platform) })), [agents.data]);
  const modelOptions = useMemo<SelectOption[]>(() => mergeOptions((modelsApi.data?.items ?? []).map((m: any) => ({ value: m.name, label: m.name, hint: m.provider || undefined })), PRESET_MODEL_OPTIONS), [modelsApi.data]);

  return (
    <Modal title="New change action" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={f.title.trim().length < 3 || (f.action_type === 'model_route' && !f.target_model)} onClick={async () => {
      try {
        const params: Record<string, unknown> = {};
        if (f.action_type === 'model_route' && f.target_model) params.target_model = f.target_model;
        if (f.action_type === 'itsm_ticket') params.priority = Number(f.priority);
        const r = await post('/v1/actions', { agent_id: f.agent_id || null, action_type: f.action_type, title: f.title.trim(), reason: f.reason, params });
        toast(r.state === 'pending_approval' ? 'Sent for approval' : 'Action created');
        onDone();
      } catch (e) { toast((e as Error).message, true); }
    }}>Create</button></>}>
      <Field label="Agent"><Combobox value={f.agent_id} onChange={(v) => setF({ ...f, agent_id: v })} options={agentOptions} placeholder="No specific agent" ariaLabel="Agent" /></Field>
      <Field label="Type" hint="Pause, restrict, revoke, retire and model routing need the owner or a governance lead to approve">
        <select className="input" value={f.action_type} onChange={(e) => setF({ ...f, action_type: e.target.value })}>{TYPES.map((t) => <option key={t} value={t}>{titleCase(t)}</option>)}</select>
      </Field>
      {f.action_type === 'model_route' && (
        <Field label="Target model"><Combobox value={f.target_model} onChange={(v) => setF({ ...f, target_model: v })} options={modelOptions} allowCustom placeholder="Select replacement model…" ariaLabel="Target model" /></Field>
      )}
      {f.action_type === 'itsm_ticket' && (
        <Field label="Ticket priority">
          <select className="input" value={f.priority} onChange={(e) => setF({ ...f, priority: e.target.value })}>
            <option value="1">P1 · Critical</option><option value="2">P2 · High</option><option value="3">P3 · Medium</option><option value="4">P4 · Low</option>
          </select>
        </Field>
      )}
      <Field label="Title"><input className="input" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="e.g. Route triage calls to gpt-4.1-mini" /></Field>
      <Field label="Reason"><input className="input" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field>
    </Modal>
  );
}

const SPLITS = [
  { value: '0.1', label: '90% control / 10% treatment (Canary)' },
  { value: '0.2', label: '80% control / 20% treatment' },
  { value: '0.5', label: '50% control / 50% treatment (Balanced)' },
  { value: '0.8', label: '20% control / 80% treatment (Rollout)' },
];
const GUARDS = [
  { value: 'q97', label: 'Quality >= 97% of control (recommended)', guard: { min_quality_ratio: 0.97 } },
  { value: 'q95', label: 'Quality >= 95% of control', guard: { min_quality_ratio: 0.95 } },
  { value: 'q90', label: 'Quality >= 90% of control', guard: { min_quality_ratio: 0.90 } },
  { value: 'err2', label: 'Error rate <= 2%', guard: { max_error_rate: 0.02 } },
  { value: 'err5', label: 'Error rate <= 5%', guard: { max_error_rate: 0.05 } },
];

function NewExperiment({ defaultAgentId, onClose, onDone }: { defaultAgentId: string; onClose: () => void; onDone: () => void }) {
  const agents = useApi<any>('/v1/agents?limit=500&sort=name');
  const modelsApi = useApi<any>('/v1/models');
  const toast = useToast();
  const [f, setF] = useState({ agent_id: defaultAgentId, name: '', control_model: '', treatment_model: '', split: '0.2', guardKey: 'q97' });
  const [busy, setBusy] = useState(false);

  const agentOptions = useMemo<SelectOption[]>(() => (agents.data?.items ?? []).filter((a: any) => a.lifecycle_state !== 'Retired').map((a: any) => ({
    value: a.agent_id,
    label: a.name,
    hint: platformLabel(a.platform),
  })), [agents.data]);
  const modelOptions = useMemo<SelectOption[]>(() => mergeOptions((modelsApi.data?.items ?? []).map((m: any) => ({ value: m.name, label: m.name, hint: m.provider || undefined })), PRESET_MODEL_OPTIONS), [modelsApi.data]);

  const submit = async () => {
    setBusy(true);
    try {
      const treatWeight = Number(f.split);
      const ctrlWeight = Number((1 - treatWeight).toFixed(2));
      const guard = GUARDS.find((g) => g.value === f.guardKey)?.guard ?? { min_quality_ratio: 0.97 };
      await post('/v1/experiments', {
        agent_id: f.agent_id,
        name: f.name.trim(),
        variants: [
          { key: 'control', ...(f.control_model ? { model: f.control_model } : {}), weight: ctrlWeight },
          { key: 'treatment', model: f.treatment_model, weight: treatWeight },
        ],
        guard,
      });
      toast('Experiment submitted');
      onDone();
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };

  return (
    <Modal wide title="New model experiment" onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={busy || !f.agent_id || f.name.trim().length < 3 || !f.treatment_model} onClick={submit}>{busy ? 'Starting…' : 'Start experiment'}</button>
    </>}>
      <p className="muted small">Gateways deterministically split live traffic across variants and automatically halt if the guard threshold is breached.</p>
      <div className="grid g2">
        <Field label="Agent"><Combobox value={f.agent_id} onChange={(v) => setF({ ...f, agent_id: v })} options={agentOptions} placeholder="Select agent…" ariaLabel="Agent" /></Field>
        <Field label="Experiment name"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Test gpt-4.1-mini cost savings" /></Field>
        <Field label="Control model" hint="Leave blank to keep agent's current model"><Combobox value={f.control_model} onChange={(v) => setF({ ...f, control_model: v })} options={modelOptions} allowCustom placeholder="Current model" ariaLabel="Control model" /></Field>
        <Field label="Treatment model"><Combobox value={f.treatment_model} onChange={(v) => setF({ ...f, treatment_model: v })} options={modelOptions} allowCustom placeholder="Select candidate model…" ariaLabel="Treatment model" /></Field>
        <Field label="Traffic split"><select className="input" value={f.split} onChange={(e) => setF({ ...f, split: e.target.value })}>{SPLITS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}</select></Field>
        <Field label="Safety guard"><select className="input" value={f.guardKey} onChange={(e) => setF({ ...f, guardKey: e.target.value })}>{GUARDS.map((g) => <option key={g.value} value={g.value}>{g.label}</option>)}</select></Field>
      </div>
    </Modal>
  );
}

function PromoteExperiment({ exp, onClose, onDone }: { exp: any; onClose: () => void; onDone: () => void }) {
  const variants: any[] = exp.variants ?? [];
  const defaultKey = variants.find((v) => v.key !== 'control')?.key ?? variants[0]?.key ?? '';
  const [variant, setVariant] = useState(defaultKey);
  const [reason, setReason] = useState('Promoted winning variant from experiment');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  return (
    <Modal title={`Promote winner: ${exp.name}`} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={busy || !variant || reason.trim().length < 3} onClick={async () => {
        setBusy(true);
        try {
          await post(`/v1/experiments/${exp.experiment_id}/promote`, { variant, reason: reason.trim() });
          toast(`Promoted "${variant}" on ${exp.agent_name}`);
          onDone();
        } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
      }}>{busy ? 'Promoting…' : 'Promote variant'}</button>
    </>}>
      <p className="muted small">Sets the winning variant&apos;s model as the primary model for <strong>{exp.agent_name}</strong>, concludes the experiment, and refreshes gateway policy bundles.</p>
      <Field label="Winning variant">
        <select className="input" value={variant} onChange={(e) => setVariant(e.target.value)}>
          {variants.map((v: any) => <option key={v.key} value={v.key}>{v.key}{v.model ? ` — ${v.model}` : ''} ({pct(v.weight)})</option>)}
        </select>
      </Field>
      <Field label="Reason (audited)"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
    </Modal>
  );
}
