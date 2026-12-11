import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Card, Empty, ErrorBox, Field, Loading, Modal, Pill, Stat, StatusPill, Tabs } from '../components/ui';
import { Page } from '../components/Layout';
import { post } from '../lib/api';
import { ago, dateTime, money, num, pct, titleCase } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

type TabKey = 'recommendations' | 'findings' | 'actions' | 'experiments';

export default function Change() {
  const [tab, setTab] = useState<TabKey>('recommendations');
  const recs = useApi<any>('/v1/recommendations?status=open');
  const findings = useApi<any>('/v1/findings');
  const actions = useApi<any>('/v1/actions');
  const exps = useApi<any>('/v1/experiments');
  const { can } = useSession();
  const toast = useToast();
  const [dismiss, setDismiss] = useState<any>(null);
  const [newAction, setNewAction] = useState(false);
  const open = recs.data?.items ?? [];
  const potential = open.reduce((a: number, r: any) => a + Number(r.expected_delta_value ?? 0), 0);
  const accept = async (r: any, ticket: boolean) => {
    try { await post(`/v1/recommendations/${r.rec_id}/accept`, { create_ticket: ticket }); toast(ticket ? 'Accepted and ticket raised' : 'Accepted; an action was created'); recs.reload(); actions.reload(); }
    catch (e) { toast((e as Error).message, true); }
  };
  return (
    <Page title="Change actions" sub="Findings become recommendations, recommendations become tracked actions with measured impact"
      actions={<>{can('findings:write') && <button className="btn" onClick={async () => { try { await post('/v1/findings/detect'); toast('Detection queued; new findings appear in a minute'); } catch (e) { toast((e as Error).message, true); } }}>Run detection</button>}
        {can('actions:create') && <button className="btn primary" onClick={() => setNewAction(true)}>New action</button>}</>}>
      <div className="grid g4">
        <Stat label="Open recommendations" value={recs.data ? num(open.length) : '—'} />
        <Stat label="Value on the table, per month" value={recs.data ? money(potential) : '—'} tone="pos" />
        <Stat label="Open findings" value={findings.data ? num(findings.data.items.length) : '—'} />
        <Stat label="Actions in progress" value={actions.data ? num(actions.data.items.filter((a: any) => !['executed', 'verified', 'cancelled', 'failed', 'rejected'].includes(a.state)).length) : '—'} />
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
          {!findings.data ? <div style={{ padding: 20 }}><Loading /></div> : findings.data.items.length === 0 ? <Empty>No open findings.</Empty> : (
            <div className="table-wrap"><table className="t"><thead><tr><th>Finding</th><th>Agent</th><th>Severity</th><th>Status</th><th>Raised</th><th /></tr></thead>
              <tbody>{findings.data.items.map((f: any) => (
                <tr key={f.finding_id}><td><strong>{f.title}</strong><div className="muted small">{f.detail}</div></td><td>{f.agent_id ? <Link to={`/agents/${f.agent_id}`}>{f.agent_name}</Link> : '—'}</td>
                  <td><StatusPill status={f.severity} /></td><td><StatusPill status={f.status} /></td><td className="small">{ago(f.detected_at)}</td>
                  <td className="right">{can('findings:write') && f.status === 'open' && <button className="btn sm" onClick={async () => { await post(`/v1/findings/${f.finding_id}/status`, { status: 'acknowledged' }).catch((e) => toast(e.message, true)); findings.reload(); }}>Acknowledge</button>}</td></tr>
              ))}</tbody></table></div>
          )}
        </Card>
      )}
      {tab === 'actions' && (
        <Card flush>
          {!actions.data ? <div style={{ padding: 20 }}><Loading /></div> : actions.data.items.length === 0 ? <Empty>No actions yet. Accept a recommendation to create one.</Empty> : (
            <div className="table-wrap"><table className="t"><thead><tr><th>Action</th><th>Type</th><th>State</th><th>External ref</th><th>Created</th><th /></tr></thead>
              <tbody>{actions.data.items.map((a: any) => (
                <tr key={a.action_id}><td><strong>{a.title}</strong>{a.agent_name && <div className="muted small">{a.agent_name}</div>}</td><td className="small">{titleCase(a.action_type)}</td><td><StatusPill status={a.state} /></td>
                  <td className="mono small">{a.external_ref ?? '—'}</td><td className="small">{dateTime(a.created_at)}</td>
                  <td className="right">{can('actions:create') && ['proposed', 'pending_approval', 'approved', 'executing'].includes(a.state) && <div className="row" style={{ justifyContent: 'flex-end' }}>
                    <button className="btn sm ghost" onClick={async () => { await post(`/v1/actions/${a.action_id}/cancel`).catch((e) => toast(e.message, true)); actions.reload(); }}>Cancel</button>
                    {['approved', 'executing'].includes(a.state) && <button className="btn sm" onClick={async () => { await post(`/v1/actions/${a.action_id}/complete`, {}).catch((e) => toast(e.message, true)); actions.reload(); }}>Mark done</button>}
                  </div>}</td></tr>
              ))}</tbody></table></div>
          )}
        </Card>
      )}
      {tab === 'experiments' && (
        <Card flush>
          {!exps.data ? <div style={{ padding: 20 }}><Loading /></div> : exps.data.items.length === 0 ? <Empty>No experiments. Model-route and prompt experiments are created from an agent's change actions.</Empty> : (
            <div className="table-wrap"><table className="t"><thead><tr><th>Experiment</th><th>Variants</th><th>Status</th><th>Started</th><th /></tr></thead>
              <tbody>{exps.data.items.map((x: any) => (
                <tr key={x.experiment_id}><td><strong>{x.name}</strong><div className="muted small">{x.agent_name}</div></td><td className="small">{(x.variants ?? []).map((v: any) => `${v.key} ${pct(v.weight)}`).join(' · ')}</td>
                  <td><StatusPill status={x.status} /></td><td className="small">{dateTime(x.started_at ?? x.created_at)}</td>
                  <td className="right">{can('experiments:write') && x.status === 'running' && <button className="btn sm" onClick={async () => { await post(`/v1/experiments/${x.experiment_id}/stop`, { reason: 'Stopped from console' }).catch((e) => toast(e.message, true)); exps.reload(); }}>Stop</button>}</td></tr>
              ))}</tbody></table></div>
          )}
        </Card>
      )}
      {dismiss && <DismissRec rec={dismiss} onClose={() => setDismiss(null)} onDone={() => { setDismiss(null); recs.reload(); }} />}
      {newAction && <NewAction onClose={() => setNewAction(false)} onDone={() => { setNewAction(false); actions.reload(); setTab('actions'); }} />}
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
function NewAction({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const agents = useApi<any>('/v1/agents?limit=500');
  const [f, setF] = useState({ agent_id: '', action_type: 'manual', title: '', reason: '' });
  const toast = useToast();
  return (
    <Modal title="New change action" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={f.title.length < 3} onClick={async () => {
      try { const r = await post('/v1/actions', { ...f, agent_id: f.agent_id || null, params: {} }); toast(r.state === 'pending_approval' ? 'Sent for approval' : 'Action created'); onDone(); } catch (e) { toast((e as Error).message, true); }
    }}>Create</button></>}>
      <Field label="Agent"><select className="input" value={f.agent_id} onChange={(e) => setF({ ...f, agent_id: e.target.value })}><option value="">No specific agent</option>{(agents.data?.items ?? []).map((a: any) => <option key={a.agent_id} value={a.agent_id}>{a.name}</option>)}</select></Field>
      <Field label="Type" hint="Pause, restrict, revoke, retire and model routing need the owner or a governance lead to approve"><select className="input" value={f.action_type} onChange={(e) => setF({ ...f, action_type: e.target.value })}>{TYPES.map((t) => <option key={t} value={t}>{titleCase(t)}</option>)}</select></Field>
      <Field label="Title"><input className="input" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></Field>
      <Field label="Reason"><input className="input" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field>
    </Modal>
  );
}
