import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Page } from '../components/Layout';
import { Card, Chips, Empty, ErrorBox, Field, Loading, Modal, Pill, StatusPill } from '../components/ui';
import { api, post, qs } from '../lib/api';
import { CATEGORY_LABELS, dateTime, pct, PLATFORM_LABELS, titleCase } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

const CHANNELS: Record<string, string> = { use_case_request: 'Use-case requests', developer_registration: 'Developer registration', platform_sync: 'Platform sync', discovery: 'Shadow AI found', vendor: 'Vendor products', bulk_import: 'Bulk import' };
const LANE_DAYS: Record<string, number> = { fast: 1, standard: 5, full: 15 };
type Lane = '' | 'fast' | 'standard' | 'full';

export default function Intake() {
  const [params, setParams] = useSearchParams();
  const [lane, setLane] = useState<Lane>('');
  const [channel, setChannel] = useState('');
  const metrics = useApi<any>('/v1/intake/metrics');
  const list = useApi<any>(`/v1/intake/items${qs({ lane, channel, limit: 100 })}`);
  const [newReq, setNewReq] = useState(false);
  const [importing, setImporting] = useState(false);
  const { can } = useSession();
  const open = params.get('item');
  const reuse = (list.data?.items ?? []).find((i: any) => i.reuse_matches > 0);
  return (
    <Page title="Intake and onboarding" sub="Every way an agent enters the estate, triaged into fast, standard or full review"
      actions={<>{can('agents:import') && <button className="btn" onClick={() => setImporting(true)}>Import inventory</button>}{can('intake:submit') && <button className="btn primary" onClick={() => setNewReq(true)}>New request</button>}</>}>
      <div className="grid g3" style={{ gridTemplateColumns: 'repeat(6, minmax(0, 1fr))' }}>
        {Object.entries(CHANNELS).map(([k, label]) => (
          <button key={k} className="card stack" style={{ gap: 4, textAlign: 'left', cursor: 'pointer', outline: channel === k ? '2px solid var(--tx)' : undefined }} onClick={() => setChannel(channel === k ? '' : k)}>
            <span className="stat-label">{label}</span><span className="stat-value">{metrics.data?.by_channel?.[k]?.open ?? '—'}</span><span className="stat-note">{metrics.data?.by_channel?.[k]?.n ?? 0} all time</span>
          </button>
        ))}
      </div>
      {reuse && <div className="banner info"><div><strong>Reuse check:</strong> “{reuse.title}” matches {reuse.reuse_matches} agent{reuse.reuse_matches === 1 ? '' : 's'} already in the estate. <a href="#" onClick={(e) => { e.preventDefault(); setParams({ item: reuse.item_id }); }}>Review the match</a></div></div>}
      <Card flush title="Intake queue" actions={<Chips value={lane} onChange={setLane} options={[{ key: '', label: 'All lanes' }, { key: 'fast', label: 'Fast · 1 day' }, { key: 'standard', label: 'Standard · 5 days' }, { key: 'full', label: 'Full · 15 days' }]} />}>
        <ErrorBox error={list.error} onRetry={list.reload} />
        {!list.data ? <div style={{ padding: 20 }}><Loading /></div> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Request or agent</th><th>Channel</th><th>Lane</th><th>Stage</th><th>Suggested classification</th><th className="right">Complete</th><th>SLA</th></tr></thead>
              <tbody>
                {list.data.items.length === 0 && <tr><td colSpan={7}><Empty>The queue is empty.</Empty></td></tr>}
                {list.data.items.map((i: any) => {
                  const days = Math.ceil(Number(i.age_days));
                  const max = LANE_DAYS[i.lane] ?? 5;
                  return (
                    <tr key={i.item_id} className="clickable" onClick={() => setParams({ item: i.item_id })}>
                      <td><strong>{i.title}</strong><div className="muted small">INT-{i.ref_no} · {i.owner_name ?? 'No owner'}</div></td>
                      <td>{CHANNELS[i.channel] ?? i.channel}</td>
                      <td>{i.lane ? titleCase(i.lane) : '—'}</td>
                      <td>{i.stage}</td>
                      <td>{i.suggested_classification ? `EU AI Act: ${i.suggested_classification} risk` : <span className="muted">Not yet classified</span>}{i.classification_confirmed && <Pill tone="pos" dot={false}>confirmed</Pill>}</td>
                      <td className="right num">{pct(Number(i.completeness))}</td>
                      <td className={days > max ? 'neg' : ''}>{days} of {max} days</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {open && <ItemDialog id={open} onClose={() => setParams({})} onChange={list.reload} />}
      {newReq && <NewRequest onClose={() => setNewReq(false)} onDone={(id) => { setNewReq(false); list.reload(); setParams({ item: id }); }} />}
      {importing && <ImportDialog onClose={() => setImporting(false)} onDone={() => { setImporting(false); list.reload(); metrics.reload(); }} />}
    </Page>
  );
}

function ItemDialog({ id, onClose, onChange }: { id: string; onClose: () => void; onChange: () => void }) {
  const it = useApi<any>(`/v1/intake/items/${id}`);
  const toast = useToast();
  const { can } = useSession();
  const [reason, setReason] = useState('');
  const act = async (path: string, body: unknown, msg: string) => {
    try { await post(`/v1/intake/items/${id}/${path}`, body); toast(msg); it.reload(); onChange(); }
    catch (e: any) { toast(e.problem?.missing ? `${e.message}: ${e.problem.missing.join(', ')}` : e.message, true); }
  };
  const i = it.data;
  return (
    <Modal wide title={i ? `INT-${i.ref_no} · ${i.title}` : 'Intake item'} onClose={onClose}>
      {!i ? <Loading /> : (
        <div className="stack lg">
          <div className="row"><StatusPill status={i.status} /><Pill>{i.stage}</Pill>{i.lane && <Pill tone="info">{titleCase(i.lane)} lane</Pill>}<Pill>Tier {i.proposed_tier ?? '—'}</Pill><span className="muted small">Completeness {pct(Number(i.completeness))}</span></div>
          {i.description && <p>{i.description}</p>}
          {(i.missing ?? []).length > 0 && <div className="banner warn"><div><strong>Missing</strong><ul style={{ margin: '4px 0 0' }}>{i.missing.map((m: any) => <li key={m.key ?? m.label}>{m.label ?? m.key}</li>)}</ul></div></div>}
          {i.suggested_classification && (
            <div className="row between">
              <span>Suggested: EU AI Act <strong>{i.suggested_classification.eu_ai_act_label ?? i.suggested_classification.eu_ai_act}</strong> · tier {i.suggested_classification.tier ?? i.proposed_tier}{i.confirmed_classification ? ' · confirmed' : ''}</span>
              {can('intake:review') && !i.confirmed_classification && <button className="btn sm" onClick={() => act('classification', { confirm: true }, 'Classification confirmed')}>Confirm classification</button>}
            </div>
          )}
          {Array.isArray(i.answers?.member_agents) && i.answers.member_agents.length > 0 && (
            <div className="stack"><h3>Member agents</h3>
              <div className="row">{i.answers.member_agents.map((m: any, n: number) => <Pill key={n}>{typeof m === 'string' ? m : m.name ?? m.agent_id}</Pill>)}</div>
              {(i.answers.member_agent_ids ?? []).length > 0 && <span className="small muted">{i.answers.member_agent_ids.length} registered and linked{i.agent_id ? <> to <Link to={`/agents/${i.agent_id}?tab=team`}>the orchestrator</Link></> : ''}.</span>}
            </div>
          )}
          {(i.reuse_candidates ?? []).length > 0 && (
            <div className="stack"><h3>Reuse candidates</h3>{i.reuse_candidates.map((r: any) => (
              <div key={r.agent_id} className="list-row"><span style={{ flex: 1 }}><Link to={`/agents/${r.agent_id}`}>{r.name}</Link> · similarity {Number(r.similarity).toFixed(2)}</span>
                {can('intake:review') && <><button className="btn sm" onClick={() => act('reuse-decision', { decision: 'reuse', agent_id: r.agent_id }, 'Marked for reuse')}>Reuse this</button><button className="btn sm ghost" onClick={() => act('reuse-decision', { decision: 'not_same' }, 'Noted')}>Not the same</button></>}
              </div>
            ))}</div>
          )}
          {(i.tasks ?? []).length > 0 && (
            <div className="stack"><h3>Reviews</h3>{i.tasks.map((t: any) => (
              <div key={t.review_kind} className="list-row"><strong style={{ width: 160 }}>{titleCase(t.review_kind)}</strong><StatusPill status={t.status ?? t.decision} /><span className="muted small" style={{ flex: 1 }}>{t.assignee_name ?? t.assignee_role ?? ''}{t.due_at ? ` · due ${dateTime(t.due_at)}` : ''}</span>
                {can('intake:review') && (t.status ?? t.decision) === 'pending' && <><button className="btn sm" onClick={() => act(`tasks/${t.review_kind}/decision`, { decision: 'approved' }, 'Review approved')}>Approve</button><button className="btn sm ghost" onClick={() => act(`tasks/${t.review_kind}/decision`, { decision: 'rejected', comment: reason || undefined }, 'Review rejected')}>Reject</button></>}
              </div>
            ))}</div>
          )}
          <div className="stack"><h3>History</h3>{(i.history ?? []).map((h: any) => <div key={h.at + h.to_stage} className="small"><span className="muted">{dateTime(h.at)}</span> {h.from_stage ?? 'New'} → <strong>{h.to_stage}</strong> {h.note ? `· ${h.note}` : ''}</div>)}</div>
          {i.status === 'open' && (
            <div className="stack">
              <Field label="Note or reason"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
              <div className="row">
                {can('intake:review') && <button className="btn" onClick={() => act('advance', {}, 'Moved to the next stage')}>Advance stage</button>}
                {can('intake:approve') && <button className="btn primary" onClick={() => act('approve', { note: reason || 'Approved' }, 'Approved')}>Approve</button>}
                {can('intake:approve') && i.stage === 'Approved' && <button className="btn primary" onClick={() => act('onboard', {}, 'Onboarded')}>Onboard</button>}
                {can('intake:review') && <button className="btn danger" disabled={reason.length < 3} onClick={() => act('reject', { reason }, 'Rejected')}>Reject</button>}
              </div>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function NewRequest({ onClose, onDone }: { onClose: () => void; onDone: (id: string) => void }) {
  const [f, setF] = useState({ title: '', description: '', category: 'TASK', platform: '', use_case_type: '', members: '', max_depth: '3', max_fan_out: '10' });
  const mas = f.category === 'MAS';
  const masAnswers = () => ({
    member_agents: f.members.split(/[\n,]/).map((x) => x.trim()).filter(Boolean),
    delegation_rules: { max_depth: Number(f.max_depth) || 3, max_fan_out: Number(f.max_fan_out) || 10 }
  });
  const toast = useToast();
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  return (
    <Modal title="New use-case request" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={f.title.length < 3} onClick={async () => {
      try { const r = await post('/v1/intake/items', { channel: 'use_case_request', title: f.title, description: f.description, category: f.category, platform: f.platform || undefined, use_case_type: f.use_case_type || undefined, ...(mas ? { answers: masAnswers() } : {}) }); toast(`INT-${r.ref_no} submitted`); onDone(r.item_id); }
      catch (e) { toast((e as Error).message, true); }
    }}>Submit</button></>}>
      <Field label="What should the agent do?"><input className="input" value={f.title} onChange={set('title')} autoFocus /></Field>
      <Field label="Describe the problem and who benefits"><textarea className="input" value={f.description} onChange={set('description')} /></Field>
      <div className="grid g2">
        <Field label="Category"><select className="input" value={f.category} onChange={set('category')}>{Object.entries(CATEGORY_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
        <Field label="Preferred platform"><select className="input" value={f.platform} onChange={set('platform')}><option value="">No preference</option>{Object.entries(PLATFORM_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
      </div>
      {mas && (
        <div className="stack">
          <Field label="Member agents" hint="One per line. Name an agent already registered to link it, or describe a new one; new members are registered when the request is approved."><textarea className="input" value={f.members} onChange={set('members')} placeholder={'invoice-reader\nPolicy checker\nPayment executor'} /></Field>
          <div className="grid g2">
            <Field label="Maximum delegation depth"><input className="input" type="number" min={1} max={10} value={f.max_depth} onChange={set('max_depth')} /></Field>
            <Field label="Maximum fan-out per parent"><input className="input" type="number" min={1} max={200} value={f.max_fan_out} onChange={set('max_fan_out')} /></Field>
          </div>
        </div>
      )}
      <p className="small muted">The request is triaged automatically and checked against agents already in the estate before anything is built.</p>
    </Modal>
  );
}

function ImportDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [result, setResult] = useState<any>(null);
  const toast = useToast();
  return (
    <Modal title="Import agent inventory" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Close</button><button className="btn primary" disabled={!file} onClick={async () => {
      try {
        const text = await file!.text();
        const r = await api('/v1/agents/import', { method: 'POST', body: text, headers: { 'content-type': file!.name.endsWith('.json') ? 'application/json' : 'text/csv' } });
        setResult(r); toast('Import finished'); if (!r.errors?.length) onDone();
      } catch (e) { toast((e as Error).message, true); }
    }}>Import</button></>}>
      <p className="muted">CSV with columns name, platform, category, owner_email, business_unit, purpose, risk_tier, autonomy_level, tools, models. Each row opens a bulk-import intake item.</p>
      <input type="file" accept=".csv,.json" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      {result && <pre className="mono" style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(result, null, 2).slice(0, 2000)}</pre>}
    </Modal>
  );
}
