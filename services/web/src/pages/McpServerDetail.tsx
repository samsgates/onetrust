import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Page } from '../components/Layout';
import { BarList } from '../components/charts';
import { Card, Chips, Combobox, Confirm, CopyButton, Empty, ErrorBox, Field, Loading, Modal, MultiSelect, Pill, Stat, StatusPill, Tabs, type SelectOption } from '../components/ui';
import { patch, post, put } from '../lib/api';
import { ago, date, dateTime, money, ms, num, pct } from '../lib/format';
import { mcpActions, statusSentence, toolTone, type McpAction } from '../lib/mcp';
import { CURRENCY_OPTIONS, DATA_CLASS_OPTIONS, MCP_VENDOR_OPTIONS } from '../lib/options';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

type Tab = 'tools' | 'usage' | 'agents' | 'settings' | 'history';

export default function McpServerDetail() {
  const { id } = useParams();
  const s = useApi<any>(`/v1/mcp-servers/${id}`, [id]);
  const [tab, setTab] = useState<Tab>('tools');
  const [action, setAction] = useState<McpAction | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const { can } = useSession();
  const toast = useToast();
  const srv = s.data;
  if (s.error) return <Page title="MCP server"><ErrorBox error={s.error} onRetry={s.reload} /></Page>;
  if (!srv) return <Page title="MCP server"><Loading /></Page>;
  const actions = mcpActions(srv.status).filter((a) => (a.to === 'submit' ? can('mcp:write') : a.needsApprover ? can('mcp:approve') : can('mcp:write')));
  const pending = srv.tools.filter((t: any) => t.status === 'Pending').length;
  const changed = srv.tools.filter((t: any) => t.change_note).length;
  const transition = async (a: McpAction, reason: string) => {
    try {
      await post(`/v1/mcp-servers/${srv.server_id}/transitions`, { to: a.to, reason });
      toast(`${srv.name}: ${a.label.toLowerCase()} done`); s.reload();
    } catch (e) { toast((e as Error).message, true); throw e; }
  };
  return (
    <Page title={srv.name} sub={<><span className="mono">/mcp/{srv.slug}</span> · Tier {srv.risk_tier} · {srv.endpoint_url ?? srv.transport}</>}
      actions={<>
        <CopyButton text={srv.gateway_url || `/mcp/${srv.slug}`} label="Copy URL" onCopied={() => toast('Gateway URL copied')} />
        <StatusPill status={srv.status} />
        {actions.map((a) => <button key={a.label} className={`btn ${a.danger ? 'danger' : a.to === 'submit' ? 'primary' : ''}`} onClick={() => (a.to === 'submit' ? setSubmitting(true) : setAction(a))}>{a.label}</button>)}
      </>}>
      <div className={`banner ${srv.status === 'Suspended' || srv.status === 'Rejected' ? 'neg' : srv.status === 'Approved' && !pending && !changed ? 'pos' : 'warn'}`}>
        <span>{statusSentence({ ...srv, tools_pending: pending, tools_changed: changed })}</span>
        {srv.approval_request && srv.approval_request.status === 'pending' && <Link to="/inbox" className="btn sm">Open approval</Link>}
      </div>
      <div className="grid g4">
        <Stat label="Owner" value={srv.owner?.display_name ?? <span className="warn">Unassigned</span>} note={srv.business_unit?.name} />
        <Stat label="Tools" value={`${srv.tools.filter((t: any) => t.status === 'Approved').length} approved`} note={`${pending} to review · ${srv.tools.filter((t: any) => t.status === 'Blocked').length} blocked`} tone={changed ? 'warn' : undefined} />
        <Stat label="Agents using it" value={num(srv.agents.length)} />
        <Stat label="Recertify by" value={srv.recertify_due ? date(srv.recertify_due) : '—'} note={srv.approved_at ? `Approved ${date(srv.approved_at)}` : undefined} />
      </div>
      <Tabs tabs={[{ key: 'tools', label: `Tools (${srv.tools.length})` }, { key: 'usage', label: 'Usage and cost' }, { key: 'agents', label: `Agents (${srv.agents.length})` }, { key: 'settings', label: 'Settings' }, { key: 'history', label: 'History' }]} value={tab} onChange={setTab} />
      {tab === 'tools' && <ToolsTab srv={srv} reload={s.reload} />}
      {tab === 'usage' && <UsageTab srv={srv} />}
      {tab === 'agents' && <AgentsTab srv={srv} />}
      {tab === 'settings' && <SettingsTab srv={srv} reload={s.reload} />}
      {tab === 'history' && <HistoryTab srv={srv} />}
      {action && <Confirm title={`${action.label}: ${srv.name}`} danger={action.danger} confirmLabel={action.label}
        body={<><p>{action.confirm ?? 'The gateway applies this at its next bundle refresh.'}</p>{srv.agents.length > 0 && <p className="muted small">{srv.agents.length} agent{srv.agents.length === 1 ? '' : 's'} use this server: {srv.agents.slice(0, 5).map((a: any) => a.name).join(', ')}.</p>}</>}
        requireText={action.danger ? srv.slug : undefined} onConfirm={(reason) => transition(action, reason || action.label)} onClose={() => setAction(null)} />}
      {submitting && <SubmitDialog srv={srv} onClose={() => setSubmitting(false)} onDone={() => { setSubmitting(false); s.reload(); }} />}
    </Page>
  );
}

function ToolsTab({ srv, reload }: { srv: any; reload: () => void }) {
  const { can } = useSession();
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const decide = async (name: string, status: string) => {
    try { await post(`/v1/mcp-servers/${srv.server_id}/tools/${encodeURIComponent(name)}/decision`, { status }); toast(`${name}: ${status.toLowerCase()}`); reload(); } catch (e) { toast((e as Error).message, true); }
  };
  const toggleHold = async (t: any) => {
    try { await put(`/v1/mcp-servers/${srv.server_id}/tools`, { tools: [{ name: t.name, requires_approval: !t.requires_approval }] }); reload(); } catch (e) { toast((e as Error).message, true); }
  };
  const approver = can('mcp:approve');
  return (
    <Card flush title="Tool catalogue" actions={can('mcp:write') && srv.status !== 'Retired' && <button className="btn sm" onClick={() => setAdding(true)}>Add tools</button>}>
      <p className="muted small" style={{ padding: '0 16px' }}>Agents can call a tool only when it is approved here and they hold it in their own tool list. The gateway adds tools it sees in the server's tool list as Pending, and sends an approved tool back to review if its definition changes{srv.pin_definitions ? '' : ' (pinning is off for this server)'}.</p>
      {srv.tools.length === 0 ? <Empty>No tools catalogued yet.</Empty> : (
        <div className="table-wrap"><table className="t">
          <thead><tr><th>Tool</th><th>Operation</th><th>Risk</th><th>Status</th><th>Hold each call</th><th className="right">Price</th><th>Last seen</th><th /></tr></thead>
          <tbody>{srv.tools.map((t: any) => (
            <tr key={t.tool_id}>
              <td><strong className="mono">{t.name}</strong>{t.description && <div className="muted small">{t.description.slice(0, 160)}</div>}{t.change_note && <div className="small neg">{t.change_note.slice(0, 240)}</div>}</td>
              <td>{t.operation === 'write' ? <Pill tone="warn">Write</Pill> : <Pill>Read</Pill>}</td>
              <td><StatusPill status={t.risk} /></td>
              <td><Pill tone={toolTone(t.status)}>{t.status}</Pill></td>
              <td>{approver ? <label className="check small"><input type="checkbox" checked={t.requires_approval} onChange={() => toggleHold(t)} />{t.requires_approval ? 'Yes' : 'No'}</label> : t.requires_approval ? 'Yes' : 'No'}</td>
              <td className="right num">{t.price_per_call === null ? <span className="muted">{money(Number(srv.price_per_call), srv.currency)}</span> : money(Number(t.price_per_call), srv.currency)}</td>
              <td className="small">{t.last_seen_at ? ago(t.last_seen_at) : '—'}</td>
              <td className="right">{approver && srv.status !== 'Retired' && <div className="row" style={{ justifyContent: 'flex-end' }}>
                {t.status !== 'Approved' && <button className="btn sm primary" onClick={() => decide(t.name, 'Approved')}>Approve</button>}
                {t.status !== 'Blocked' && <button className="btn sm ghost" onClick={() => decide(t.name, 'Blocked')}>Block</button>}
              </div>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {adding && <AddTools srv={srv} onClose={() => setAdding(false)} onDone={() => { setAdding(false); reload(); }} />}
    </Card>
  );
}

function AddTools({ srv, onClose, onDone }: { srv: any; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [text, setText] = useState('');
  const [op, setOp] = useState('');
  return (
    <Modal title="Add tools" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!text.trim()} onClick={async () => {
      try {
        const tools = text.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean).map((name) => ({ name, ...(op ? { operation: op } : {}) }));
        await put(`/v1/mcp-servers/${srv.server_id}/tools`, { tools }); toast(`${tools.length} tools added as Pending`); onDone();
      } catch (e) { toast((e as Error).message, true); }
    }}>Add</button></>}>
      <Field label="Tool names" hint="One per line, as the server names them."><textarea className="input mono" rows={6} value={text} onChange={(e) => setText(e.target.value)} autoFocus /></Field>
      <Field label="Operation"><select className="input" value={op} onChange={(e) => setOp(e.target.value)}><option value="">Work it out from the name</option><option value="read">Read</option><option value="write">Write</option></select></Field>
    </Modal>
  );
}

function SubmitDialog({ srv, onClose, onDone }: { srv: any; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const candidates = srv.tools.filter((t: any) => t.status !== 'Blocked');
  const [picked, setPicked] = useState<Set<string>>(new Set(candidates.map((t: any) => t.name)));
  const [note, setNote] = useState('');
  const toggle = (n: string) => setPicked((p) => { const x = new Set(p); if (x.has(n)) x.delete(n); else x.add(n); return x; });
  return (
    <Modal title={`Submit ${srv.name} for approval`} onClose={onClose} wide footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={picked.size === 0} onClick={async () => {
      try { await post(`/v1/mcp-servers/${srv.server_id}/submit`, { tools: [...picked], note: note || undefined }); toast('Submitted for approval'); onDone(); } catch (e) { toast((e as Error).message, true); }
    }}>Submit</button></>}>
      <p className="muted">{srv.risk_tier <= 2 ? 'Tier 1 and 2 servers are approved by security, then governance.' : 'Governance approves this server.'} The tools you pick are approved with it; the rest stay Pending.</p>
      <div className="stack" style={{ gap: 6, maxHeight: 280, overflow: 'auto' }}>
        {candidates.map((t: any) => <label key={t.name} className="check"><input type="checkbox" checked={picked.has(t.name)} onChange={() => toggle(t.name)} /><span className="mono">{t.name}</span> {t.operation === 'write' && <Pill tone="warn">Write</Pill>}</label>)}
      </div>
      <Field label="Note for approvers"><input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Which agents need it, and for what" /></Field>
    </Modal>
  );
}

function UsageTab({ srv }: { srv: any }) {
  const [hours, setHours] = useState('168');
  const u = useApi<any>(`/v1/mcp-servers/${srv.server_id}/usage?hours=${hours}`, [hours]);
  const d = u.data;
  const t = d?.totals;
  return (
    <div className="stack lg">
      <div className="row between"><span className="muted small">Calls through the gateway, priced at the registry's per-call prices.</span><Chips value={hours} onChange={setHours} options={[{ key: '24', label: '24 h' }, { key: '168', label: '7 days' }, { key: '720', label: '30 days' }]} /></div>
      <ErrorBox error={u.error} onRetry={u.reload} />
      {d && d.telemetry_available === false && <div className="banner warn">The telemetry store is not reachable, so figures may be incomplete.</div>}
      <div className="grid g5">
        <Stat label="Calls" value={t ? num(t.calls) : '—'} />
        <Stat label="Blocked" value={t ? num(t.blocked) : '—'} note={t ? `${pct(t.blocked_share, 1)} of calls` : undefined} tone={t?.blocked ? 'warn' : undefined} />
        <Stat label="Errors" value={t ? num(t.errors) : '—'} note={t ? pct(t.error_rate, 1) : undefined} tone={t?.error_rate > 0.05 ? 'neg' : undefined} />
        <Stat label="Latency" value={t ? ms(t.p95_ms) : '—'} note={t ? `p95 · p50 ${ms(t.p50_ms)}` : undefined} />
        <Stat label="Cost" value={t ? money(t.cost, d.currency) : '—'} />
      </div>
      <div className="grid g2">
        <Card flush title="By tool">
          {!d ? <div style={{ padding: 20 }}><Loading /></div> : d.tools.length === 0 ? <Empty>No calls in this window.</Empty> : (
            <div className="table-wrap"><table className="t">
              <thead><tr><th>Tool</th><th className="right">Calls</th><th className="right">Blocked</th><th className="right">Errors</th><th className="right">p95</th><th className="right">Cost</th></tr></thead>
              <tbody>{d.tools.map((x: any) => (
                <tr key={x.tool}><td className="mono">{x.tool}</td><td className="right num">{num(x.calls)}</td><td className={`right num ${x.blocked ? 'warn' : ''}`}>{num(x.blocked)}</td><td className="right num">{num(x.errors)}</td><td className="right num">{ms(x.p95_ms)}</td><td className="right num">{money(x.cost, d.currency)}</td></tr>
              ))}</tbody>
            </table></div>
          )}
        </Card>
        <Card title="By agent">
          {!d ? <Loading /> : d.agents.length === 0 ? <Empty>No calls in this window.</Empty> :
            <BarList items={d.agents.map((a: any) => ({ label: a.agent_name, value: a.calls, href: `/agents/${a.agent_id}`, tone: a.blocked ? 'warn' as const : undefined }))} format={(v) => `${num(v)} calls`} />}
        </Card>
      </div>
    </div>
  );
}

function AgentsTab({ srv }: { srv: any }) {
  return (
    <Card flush title="Agents that use this server" actions={<Link className="btn sm" to={`/agents?q=`}>All agents</Link>}>
      <p className="muted small" style={{ padding: '0 16px' }}>From agents' declared tools (<span className="mono">{srv.slug}.&lt;tool&gt;</span>) and from calls seen at the gateway or in telemetry. These are the agents affected if the server is suspended.</p>
      {srv.agents.length === 0 ? <Empty>No agent declares or calls this server yet.</Empty> : (
        <div className="table-wrap"><table className="t">
          <thead><tr><th>Agent</th><th>Risk</th><th>State</th><th>How we know</th></tr></thead>
          <tbody>{srv.agents.map((a: any) => (
            <tr key={a.agent_id}>
              <td><Link to={`/agents/${a.agent_id}?tab=mcp`}><strong>{a.name}</strong></Link></td>
              <td>Tier {a.risk_tier}</td>
              <td><StatusPill status={a.lifecycle_state} /></td>
              <td className="small">{(a.relations ?? []).map((r: string) => (r === 'uses_mcp_server' ? 'Declared' : 'Seen calling')).join(', ')}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </Card>
  );
}

function SettingsTab({ srv, reload }: { srv: any; reload: () => void }) {
  const { can } = useSession();
  const toast = useToast();
  const people = useApi<any>('/v1/people?limit=200');
  const bus = useApi<any>('/v1/business-units');
  const [f, setF] = useState({
    name: srv.name,
    description: srv.description ?? '',
    endpoint_url: srv.endpoint_url ?? '',
    transport: srv.transport ?? 'streamable_http',
    auth_mode: srv.auth_mode ?? 'none',
    vendor: srv.vendor ?? '',
    bu_id: srv.bu_id ?? '',
    owner_id: srv.owner_id ?? '',
    risk_tier: String(srv.risk_tier),
    price_per_call: String(Number(srv.price_per_call)),
    currency: srv.currency ?? 'USD',
    unlisted_tools: srv.unlisted_tools,
    pin_definitions: !!srv.pin_definitions,
    data_classes: (srv.data_classes ?? []) as string[],
  });
  const buOptions = useMemo<SelectOption[]>(() => (bus.data?.items ?? []).map((b: any) => ({ value: b.bu_id, label: b.name, hint: b.cost_centre || undefined })), [bus.data]);
  const ownerOptions = useMemo<SelectOption[]>(() => (people.data?.items ?? []).map((p: any) => ({ value: p.person_id, label: p.display_name, hint: p.email || undefined })), [people.data]);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    try {
      await patch(`/v1/mcp-servers/${srv.server_id}`, {
        name: f.name.trim(),
        description: f.description,
        endpoint_url: f.endpoint_url.trim() || null,
        transport: f.transport,
        auth_mode: f.auth_mode,
        vendor: f.vendor || null,
        bu_id: f.bu_id || null,
        owner_id: f.owner_id || null,
        risk_tier: Number(f.risk_tier),
        price_per_call: Number(f.price_per_call) || 0,
        currency: f.currency || 'USD',
        unlisted_tools: f.unlisted_tools,
        pin_definitions: f.pin_definitions,
        data_classes: f.data_classes,
      });
      toast('Saved'); reload();
    } catch (e) { toast((e as Error).message, true); }
  };
  const editable = can('mcp:write') && srv.status !== 'Retired';
  return (
    <Card title="Settings">
      {srv.gateway_url && (
        <div className="row" style={{ marginBottom: 12 }}>
          <span className="small">Agents call it at <span className="mono">{srv.gateway_url}</span> with their agent key.</span>
          <CopyButton text={srv.gateway_url} label="Copy URL" onCopied={() => toast('Gateway URL copied')} />
        </div>
      )}
      <div className="grid g2">
        <Field label="Name"><input className="input" value={f.name} onChange={set('name')} disabled={!editable} /></Field>
        <Field label="Endpoint URL" hint="On an approved server, only an approver can change this."><input className="input" value={f.endpoint_url} onChange={set('endpoint_url')} disabled={!editable} /></Field>
        <Field label="Transport">
          <select className="input" value={f.transport} onChange={set('transport')} disabled={!editable}>
            <option value="streamable_http">Streamable HTTP</option>
            <option value="sse">Server-Sent Events (SSE)</option>
            <option value="stdio">Standard I/O</option>
          </select>
        </Field>
        <Field label="Upstream authentication">
          <select className="input" value={f.auth_mode} onChange={set('auth_mode')} disabled={!editable}>
            <option value="none">None</option>
            <option value="gateway_credential">Gateway-managed credential</option>
            <option value="passthrough">Pass through caller token</option>
          </select>
        </Field>
        <Field label="Business unit"><Combobox value={f.bu_id} onChange={(v) => setF({ ...f, bu_id: v })} options={buOptions} disabled={!editable} placeholder="Select business unit…" ariaLabel="Business unit" /></Field>
        <Field label="Owner"><Combobox value={f.owner_id} onChange={(v) => setF({ ...f, owner_id: v })} options={ownerOptions} disabled={!editable} placeholder="Search people…" ariaLabel="Owner" /></Field>
        <Field label="Vendor"><Combobox value={f.vendor} onChange={(v) => setF({ ...f, vendor: v })} options={MCP_VENDOR_OPTIONS} allowCustom disabled={!editable} placeholder="Select or enter vendor…" ariaLabel="Vendor" /></Field>
        <Field label="Risk tier"><select className="input" value={f.risk_tier} onChange={set('risk_tier')} disabled={!editable}><option value="1">Tier 1 · critical</option><option value="2">Tier 2 · high</option><option value="3">Tier 3 · standard</option><option value="4">Tier 4 · low</option></select></Field>
        <Field label="Price per call"><input className="input" type="number" min="0" step="0.0001" value={f.price_per_call} onChange={set('price_per_call')} disabled={!editable} /></Field>
        <Field label="Currency"><Combobox value={f.currency} onChange={(v) => setF({ ...f, currency: v || 'USD' })} options={CURRENCY_OPTIONS} clearable={false} disabled={!editable} ariaLabel="Currency" /></Field>
        <Field label="Tools not in the catalogue"><select className="input" value={f.unlisted_tools} onChange={set('unlisted_tools')} disabled={!editable}><option value="deny">Refuse them</option><option value="allow">Allow and record them</option></select></Field>
        <Field label="Data classes"><MultiSelect values={f.data_classes} onChange={(v) => setF({ ...f, data_classes: v })} options={DATA_CLASS_OPTIONS} allowCustom disabled={!editable} placeholder="Select data classes…" ariaLabel="Data classes" /></Field>
      </div>
      <Field label="Description"><textarea className="input" rows={3} value={f.description} onChange={set('description')} disabled={!editable} /></Field>
      <label className="check"><input type="checkbox" checked={f.pin_definitions} onChange={(e) => setF({ ...f, pin_definitions: e.target.checked })} disabled={!editable} />Send an approved tool back to review when its definition changes</label>
      {editable && <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn primary" onClick={save}>Save</button></div>}
    </Card>
  );
}

function HistoryTab({ srv }: { srv: any }) {
  const h = useApi<any>(`/v1/mcp-servers/${srv.server_id}/transitions`);
  return (
    <Card flush title="Lifecycle history">
      <ErrorBox error={h.error} onRetry={h.reload} />
      {!h.data ? <div style={{ padding: 20 }}><Loading /></div> : (
        <div className="table-wrap"><table className="t">
          <thead><tr><th>When</th><th>Change</th><th>By</th><th>Reason</th></tr></thead>
          <tbody>{h.data.items.map((x: any) => (
            <tr key={x.transition_id}><td className="small">{dateTime(x.at)}</td><td>{x.from_status ? `${x.from_status} → ` : ''}<StatusPill status={x.to_status} /></td><td className="small mono">{x.actor}</td><td className="small">{x.reason ?? '—'}</td></tr>
          ))}</tbody>
        </table></div>
      )}
    </Card>
  );
}
