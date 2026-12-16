import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Page } from '../components/Layout';
import { Card, Chips, Combobox, Empty, ErrorBox, Field, Loading, Modal, MultiSelect, Pill, StatusPill, type SelectOption } from '../components/ui';
import { api, del, post, qs } from '../lib/api';
import { dateTime, pct, platformLabel, titleCase } from '../lib/format';
import { CATEGORY_OPTIONS, PLATFORM_OPTIONS } from '../lib/options';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

const USE_CASE_OPTIONS: SelectOption[] = [
  { value: 'customer_support', label: 'Customer support & service' },
  { value: 'it_service_desk', label: 'IT service desk & ITSM' },
  { value: 'finance_invoicing', label: 'Finance, billing & invoicing' },
  { value: 'code_devops', label: 'Software engineering & DevOps' },
  { value: 'data_analytics', label: 'Data & analytics' },
  { value: 'sales_crm', label: 'Sales & CRM' },
  { value: 'hr_people', label: 'HR & employee operations' },
  { value: 'legal_compliance', label: 'Legal, risk & compliance' },
  { value: 'procurement_ops', label: 'Procurement & supply chain' },
];

const CHANNELS: Record<string, string> = { use_case_request: 'Use-case requests', developer_registration: 'Developer registration', platform_sync: 'Platform sync', discovery: 'Shadow AI found', vendor: 'Vendor products', bulk_import: 'Bulk import' };
const SOURCE_APPS: Record<string, string> = { teams: 'Teams', slack: 'Slack', servicenow: 'ServiceNow', api: 'API' };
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
  const [linking, setLinking] = useState(false);
  const { can } = useSession();
  const open = params.get('item');
  const reuse = (list.data?.items ?? []).find((i: any) => i.reuse_matches > 0);
  return (
    <Page title="Intake and onboarding" sub="Every way an agent enters the estate, triaged into fast, standard or full review"
      actions={<><button className="btn" onClick={() => setLinking(true)}>Connect chat account</button>{can('agents:import') && <button className="btn" onClick={() => setImporting(true)}>Import inventory</button>}{can('intake:submit') && <button className="btn primary" onClick={() => setNewReq(true)}>New request</button>}</>}>
      {linking && <ConnectChat onClose={() => setLinking(false)} />}
      <div className="channel-grid">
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
                      <td>{CHANNELS[i.channel] ?? i.channel}{SOURCE_APPS[i.source_app] && <> <Pill dot={false}>{`via ${SOURCE_APPS[i.source_app]}`}</Pill></>}</td>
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
  const bus = useApi<any>('/v1/business-units');
  const people = useApi<any>('/v1/people?limit=200');
  const agents = useApi<any>('/v1/agents?limit=200&sort=name');
  const [f, setF] = useState({
    title: '',
    description: '',
    category: 'TASK',
    platform: '',
    use_case_type: '',
    bu_id: '',
    owner_id: '',
    members: [] as string[],
    max_depth: '3',
    max_fan_out: '10',
  });
  const mas = f.category === 'MAS';
  const buOptions = useMemo<SelectOption[]>(() => (bus.data?.items ?? []).map((b: any) => ({ value: b.bu_id, label: b.name, hint: b.cost_centre || undefined })), [bus.data]);
  const ownerOptions = useMemo<SelectOption[]>(() => (people.data?.items ?? []).map((p: any) => ({ value: p.person_id, label: p.display_name, hint: p.email || undefined })), [people.data]);
  const memberOptions = useMemo<SelectOption[]>(() => (agents.data?.items ?? []).filter((a: any) => a.lifecycle_state !== 'Retired').map((a: any) => ({
    value: a.slug || a.name,
    label: a.name,
    hint: `${platformLabel(a.platform)} · Tier ${a.risk_tier}`,
  })), [agents.data]);
  const masAnswers = () => ({
    member_agents: f.members,
    delegation_rules: { max_depth: Number(f.max_depth) || 3, max_fan_out: Number(f.max_fan_out) || 10 },
  });
  const toast = useToast();
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  return (
    <Modal wide title="New use-case request" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={f.title.trim().length < 3} onClick={async () => {
      try {
        const r = await post('/v1/intake/items', {
          channel: 'use_case_request',
          title: f.title.trim(),
          description: f.description,
          category: f.category,
          platform: f.platform || undefined,
          use_case_type: f.use_case_type || undefined,
          bu_id: f.bu_id || undefined,
          owner_id: f.owner_id || undefined,
          ...(mas ? { answers: masAnswers() } : {}),
        });
        toast(`INT-${r.ref_no} submitted`);
        onDone(r.item_id);
      } catch (e) { toast((e as Error).message, true); }
    }}>Submit</button></>}>
      <Field label="What should the agent do?"><input className="input" value={f.title} onChange={set('title')} placeholder="e.g. Triage incoming billing disputes" autoFocus /></Field>
      <Field label="Describe the problem and who benefits"><textarea className="input" value={f.description} onChange={set('description')} /></Field>
      <div className="grid g2">
        <Field label="Category"><Combobox value={f.category} onChange={(v) => setF({ ...f, category: v || 'TASK' })} options={CATEGORY_OPTIONS} clearable={false} ariaLabel="Category" /></Field>
        <Field label="Use-case area"><Combobox value={f.use_case_type} onChange={(v) => setF({ ...f, use_case_type: v })} options={USE_CASE_OPTIONS} allowCustom placeholder="Select use case…" ariaLabel="Use-case area" /></Field>
        <Field label="Preferred platform"><Combobox value={f.platform} onChange={(v) => setF({ ...f, platform: v })} options={PLATFORM_OPTIONS} allowCustom placeholder="No preference" ariaLabel="Preferred platform" /></Field>
        <Field label="Business unit"><Combobox value={f.bu_id} onChange={(v) => setF({ ...f, bu_id: v })} options={buOptions} placeholder="Select business unit…" ariaLabel="Business unit" /></Field>
        <Field label="Proposed owner"><Combobox value={f.owner_id} onChange={(v) => setF({ ...f, owner_id: v })} options={ownerOptions} placeholder="Search people…" ariaLabel="Proposed owner" /></Field>
      </div>
      {mas && (
        <div className="stack">
          <Field label="Member agents" hint="Select existing agents to link, or type a new member name and press Enter (new members are registered on approval).">
            <MultiSelect values={f.members} onChange={(v) => setF({ ...f, members: v })} options={memberOptions} allowCustom placeholder="Select or add member agents…" ariaLabel="Member agents" />
          </Field>
          <div className="grid g2">
            <Field label="Maximum delegation depth">
              <select className="input" value={f.max_depth} onChange={set('max_depth')}>
                {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((d) => <option key={d} value={d}>{d} {d === 1 ? 'hop' : 'hops'}</option>)}
              </select>
            </Field>
            <Field label="Maximum fan-out per parent">
              <select className="input" value={f.max_fan_out} onChange={set('max_fan_out')}>
                {[1, 2, 3, 5, 10, 15, 25, 50, 100, 200].map((n) => <option key={n} value={n}>{n} sub-agent{n === 1 ? '' : 's'}</option>)}
              </select>
            </Field>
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

/** Link the signed-in user's Slack or Teams account so they can request and approve from chat. */
function ConnectChat({ onClose }: { onClose: () => void }) {
  const ids = useApi<any>('/v1/me/chat-identities');
  const [code, setCode] = useState<{ code: string; expires_at: string } | null>(null);
  const toast = useToast();
  const apps: any[] = ids.data?.apps ?? [];
  return (
    <Modal title="Connect chat account" onClose={onClose} footer={<button className="btn" onClick={onClose}>Close</button>}>
      <div className="stack">
        <p className="small">Connect Slack or Microsoft Teams to request agents and approve reviews from chat. Accounts whose email matches your console email connect automatically.</p>
        {!ids.data ? <Loading /> : apps.length === 0 ? <Empty>No Slack or Teams app is set up yet. An admin can add one under Admin, Chat intake.</Empty> : <>
          <div className="small muted">Available: {apps.map((a) => `${a.name} (${a.kind === 'teams' ? 'Teams' : 'Slack'})`).join(', ')}</div>
          {(ids.data.items ?? []).map((i: any) => (
            <div key={i.app_id} className="list-row"><div className="grow"><strong>{i.app_name}</strong><div className="muted small">{i.display_name ?? i.external_user_id} · linked by {i.linked_via}</div></div>
              <button className="btn sm ghost" onClick={async () => { try { await del(`/v1/me/chat-identities/${i.app_id}`); ids.reload(); } catch (e) { toast((e as Error).message, true); } }}>Disconnect</button></div>
          ))}
          {code ? (
            <div className="banner info"><div>In Slack send <code className="mono">/agents link {code.code}</code> (use your app&apos;s command), or in Teams message the bot <code className="mono">link {code.code}</code>. The code works once and expires {dateTime(code.expires_at)}.</div></div>
          ) : (
            <button className="btn sm primary" style={{ alignSelf: 'flex-start' }} onClick={async () => { try { setCode(await post('/v1/me/chat-link-code')); } catch (e) { toast((e as Error).message, true); } }}>Get a link code</button>
          )}
        </>}
      </div>
    </Modal>
  );
}
