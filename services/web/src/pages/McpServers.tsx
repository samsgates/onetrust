import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Page } from '../components/Layout';
import { Card, Chips, Combobox, Empty, ErrorBox, Field, Loading, Modal, MultiSelect, Pill, Stat, StatusPill, Tabs, type SelectOption } from '../components/ui';
import { post, qs } from '../lib/api';
import { ago, money, num, pct } from '../lib/format';
import { MCP_STATES, SOURCE_LABELS } from '../lib/mcp';
import { CURRENCY_OPTIONS, DATA_CLASS_OPTIONS, MCP_VENDOR_OPTIONS } from '../lib/options';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi, useDebouncedValue } from '../lib/useApi';

type Tab = 'registry' | 'discovered' | 'usage';
const EMPTY_FILTERS = { status: '', q: '', tier: '', bu_id: '' };

export default function McpServers() {
  const nav = useNavigate();
  const { can } = useSession();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('registry');
  const [f, setF] = useState(EMPTY_FILTERS);
  const debouncedQ = useDebouncedValue(f.q, 250);
  const [hours, setHours] = useState('168');
  const summary = useApi<any>('/v1/mcp-servers/summary');
  const bus = useApi<any>('/v1/business-units');
  const list = useApi<any>(`/v1/mcp-servers${qs({
    status: f.status || undefined,
    q: debouncedQ || undefined,
    bu_id: f.bu_id || undefined,
    risk_tier: f.tier && f.tier !== 'le2' ? f.tier : undefined,
    max_risk_tier: f.tier === 'le2' ? '2' : undefined,
  })}`);
  const usage = useApi<any>(`/v1/mcp/usage?hours=${hours}`, [hours]);
  const sightings = useApi<any>(tab === 'discovered' ? '/v1/mcp/sightings' : null, [tab]);
  const [register, setRegister] = useState<any>(null);
  const [ignore, setIgnore] = useState<any>(null);
  const s = summary.data;
  const u = usage.data;
  const hasFilters = Object.values(f).some(Boolean);
  const scan = async () => {
    try {
      const r = await post('/v1/mcp/discovery/scan');
      toast(r.new_servers ? `${r.new_servers} new servers found` : 'No new servers found');
      sightings.reload(); summary.reload();
    } catch (e) { toast((e as Error).message, true); }
  };
  const usageBySlug = useMemo(() => new Map<string, any>((u?.items ?? []).map((x: any) => [x.server, x])), [u]);

  return (
    <Page title="MCP servers" sub="Every MCP server agents use: owner, risk, approved tools, and what calls cost"
      actions={<>
        {s && <Pill tone={s.enforcement === 'enforce' ? 'pos' : s.enforcement === 'monitor' ? 'warn' : undefined}>Gateway: {s.enforcement === 'enforce' ? 'approved servers only' : s.enforcement === 'monitor' ? 'monitoring' : 'registry off'}</Pill>}
        {can('mcp:write') && <button className="btn primary" onClick={() => setRegister({})}>Register server</button>}
      </>}>
      <ErrorBox error={summary.error} onRetry={summary.reload} />
      <div className="grid g5">
        <Stat label="Approved" value={s ? num((s.by_status?.Approved ?? 0) + (s.by_status?.Restricted ?? 0)) : '—'} note={s?.by_status?.Restricted ? `${s.by_status.Restricted} restricted` : undefined} />
        <Stat label="Waiting for approval" value={s ? num(s.by_status?.Intake) : '—'} />
        <Stat label="Tools to review" value={s ? num((s.tools?.pending ?? 0)) : '—'} note={s?.tools?.changed ? `${s.tools.changed} changed since approval` : undefined} tone={s?.tools?.changed ? 'warn' : undefined} />
        <Stat label="Unregistered, in use" value={s ? num(s.open_sightings) : '—'} tone={s?.open_sightings ? 'neg' : undefined} />
        <Stat label={`Spend, ${hours === '24' ? 'last 24 h' : hours === '720' ? 'last 30 days' : 'last 7 days'}`} value={u ? money(u.totals?.cost ?? 0) : '—'} note={u ? `${num(u.totals?.calls)} calls, ${num(u.totals?.blocked)} blocked` : undefined} />
      </div>
      <Tabs tabs={[{ key: 'registry', label: 'Registry' }, { key: 'discovered', label: `Discovered in use${s?.open_sightings ? ` (${s.open_sightings})` : ''}` }, { key: 'usage', label: 'Usage and cost' }]} value={tab} onChange={setTab} />

      {tab === 'registry' && (
        <Card flush>
          <div className="row" style={{ padding: 16, gap: 10 }}>
            <input className="input" style={{ maxWidth: 240 }} placeholder="Search by name, slug or URL…" value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} aria-label="Filter by name or URL" />
            <select className="input" style={{ width: 165 }} value={f.bu_id} onChange={(e) => setF({ ...f, bu_id: e.target.value })} aria-label="Business unit">
              <option value="">Unit: All</option>
              {(bus.data?.items ?? []).map((b: any) => <option key={b.bu_id} value={b.bu_id}>{b.name}</option>)}
            </select>
            <select className="input" style={{ width: 165 }} value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })} aria-label="Status"><option value="">Status: Any</option>{MCP_STATES.map((x) => <option key={x}>{x}</option>)}</select>
            <select className="input" style={{ width: 155 }} value={f.tier} onChange={(e) => setF({ ...f, tier: e.target.value })} aria-label="Risk tier">
              <option value="">Risk: Any tier</option>
              <option value="1">Tier 1 · Critical</option>
              <option value="le2">Tier 1 &amp; 2</option>
              <option value="2">Tier 2 · High</option>
              <option value="3">Tier 3 · Standard</option>
              <option value="4">Tier 4 · Low</option>
            </select>
            {hasFilters && <button className="btn sm ghost" onClick={() => setF(EMPTY_FILTERS)}>Clear filters</button>}
          </div>
          <ErrorBox error={list.error} onRetry={list.reload} />
          {list.loading && !list.data ? <div style={{ padding: 20 }}><Loading /></div> : (
            <div className="table-wrap"><table className="t">
              <thead><tr><th>Server</th><th>Owner</th><th>Risk</th><th>State</th><th>Tools</th><th className="right">Agents</th><th className="right">Calls</th><th className="right">Cost</th></tr></thead>
              <tbody>
                {(list.data?.items ?? []).length === 0 && <tr><td colSpan={8}><Empty>No MCP servers match. Register one, or look at the servers discovered in use.</Empty></td></tr>}
                {(list.data?.items ?? []).map((x: any) => {
                  const us = usageBySlug.get(x.slug);
                  return (
                    <tr key={x.server_id} className="clickable" onClick={() => nav(`/mcp/${x.server_id}`)}>
                      <td><strong>{x.name}</strong> <span className="muted small mono">/mcp/{x.slug}</span><div className="muted small">{x.endpoint_url ?? x.transport}{x.vendor ? ` · ${x.vendor}` : ''}</div></td>
                      <td>{x.owner_name ?? <span className="warn">Unassigned</span>}{x.owner_status && x.owner_status !== 'active' ? <div className="small neg">Owner {x.owner_status}</div> : null}</td>
                      <td>Tier {x.risk_tier}</td>
                      <td><StatusPill status={x.status} /></td>
                      <td className="small">{x.tools_approved} approved{x.tools_pending ? <>, <span className="warn">{x.tools_pending} to review</span></> : ''}{x.tools_blocked ? `, ${x.tools_blocked} blocked` : ''}{x.tools_changed ? <div className="neg">{x.tools_changed} changed since approval</div> : null}</td>
                      <td className="right num">{x.agent_count}</td>
                      <td className="right num">{us ? num(us.calls) : '—'}{us?.blocked ? <div className="small warn">{num(us.blocked)} blocked</div> : null}</td>
                      <td className="right num">{us ? money(us.cost, x.currency) : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table></div>
          )}
        </Card>
      )}

      {tab === 'discovered' && (
        <Card flush title="MCP servers agents use that are not registered" actions={can('mcp:write') && <button className="btn sm" onClick={scan}>Scan telemetry now</button>}>
          <p className="muted small" style={{ padding: '0 16px' }}>Found in gateway traffic, in agent telemetry (calls that bypass the gateway) and in agents' declared tools. With enforcement on, the gateway already refuses these servers.</p>
          <ErrorBox error={sightings.error} onRetry={sightings.reload} />
          {!sightings.data ? <div style={{ padding: 20 }}><Loading /></div> : sightings.data.items.length === 0 ? <Empty>Nothing unregistered seen. Agents only use registered MCP servers.</Empty> : (
            <div className="table-wrap"><table className="t">
              <thead><tr><th>Server</th><th>Seen through</th><th>Agents</th><th>Tools</th><th className="right">Calls</th><th>Last seen</th><th /></tr></thead>
              <tbody>{sightings.data.items.map((g: any) => (
                <tr key={g.sighting_id}>
                  <td><strong className="mono">{g.server_key}</strong>{g.endpoint && <div className="muted small">{g.endpoint}</div>}</td>
                  <td>{SOURCE_LABELS[g.source] ?? g.source}</td>
                  <td className="small">{(g.agent_names ?? []).join(', ') || '—'}</td>
                  <td className="small mono">{(g.tools ?? []).slice(0, 6).join(', ')}{(g.tools ?? []).length > 6 ? ` +${g.tools.length - 6}` : ''}</td>
                  <td className="right num">{num(g.calls)}</td>
                  <td className="small">{ago(g.last_seen_at)}</td>
                  <td className="right">{can('mcp:write') && <div className="row" style={{ justifyContent: 'flex-end' }}>
                    <button className="btn sm primary" onClick={() => setRegister({ sighting: g, name: g.server_key, endpoint_url: g.endpoint ?? '' })}>Register</button>
                    <button className="btn sm ghost" onClick={() => setIgnore(g)}>Ignore</button>
                  </div>}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
        </Card>
      )}

      {tab === 'usage' && (
        <Card flush title="Calls and spend by server" actions={<Chips value={hours} onChange={setHours} options={[{ key: '24', label: '24 h' }, { key: '168', label: '7 days' }, { key: '720', label: '30 days' }]} />}>
          {u && u.telemetry_available === false && <div className="banner warn">The telemetry store is not reachable, so figures may be incomplete.</div>}
          <ErrorBox error={usage.error} onRetry={usage.reload} />
          {!u ? <div style={{ padding: 20 }}><Loading /></div> : u.items.length === 0 ? <Empty>No MCP calls through the gateway in this window.</Empty> : (
            <div className="table-wrap"><table className="t">
              <thead><tr><th>Server</th><th>State</th><th className="right">Calls</th><th className="right">Errors</th><th className="right">Blocked</th><th className="right">Tools used</th><th className="right">Agents</th><th className="right">Cost</th></tr></thead>
              <tbody>{u.items.map((x: any) => (
                <tr key={x.server} className={x.server_id ? 'clickable' : ''} onClick={() => x.server_id && nav(`/mcp/${x.server_id}`)}>
                  <td><strong>{x.name}</strong> <span className="muted small mono">{x.server}</span></td>
                  <td><StatusPill status={x.status} /></td>
                  <td className="right num">{num(x.calls)}</td>
                  <td className="right num">{num(x.errors)}<div className="small muted">{pct(x.calls ? x.errors / x.calls : null, 1)}</div></td>
                  <td className={`right num ${x.blocked ? 'warn' : ''}`}>{num(x.blocked)}</td>
                  <td className="right num">{num(x.tools_used)}</td>
                  <td className="right num">{num(x.agents)}</td>
                  <td className="right num">{money(x.cost)}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
        </Card>
      )}

      {register && <RegisterServer initial={register} onClose={() => setRegister(null)} onDone={(srv) => { setRegister(null); nav(`/mcp/${srv.server_id}`); }} />}
      {ignore && <IgnoreSighting sighting={ignore} onClose={() => setIgnore(null)} onDone={() => { setIgnore(null); sightings.reload(); summary.reload(); }} />}
    </Page>
  );
}

function RegisterServer({ initial, onClose, onDone }: { initial: any; onClose: () => void; onDone: (s: any) => void }) {
  const toast = useToast();
  const people = useApi<any>('/v1/people?limit=200');
  const bus = useApi<any>('/v1/business-units');
  const sighting = initial.sighting;
  const [form, setForm] = useState({
    name: initial.name ?? '',
    slug: sighting?.server_key ?? '',
    endpoint_url: initial.endpoint_url ?? '',
    transport: 'streamable_http',
    auth_mode: 'none',
    risk_tier: '3',
    bu_id: '',
    owner_id: '',
    source: 'internal',
    vendor: '',
    data_classes: ['internal'] as string[],
    price_per_call: '0',
    currency: 'USD',
    tools: String((sighting?.tools ?? []).join('\n')),
    unlisted_tools: 'deny',
  });
  const [busy, setBusy] = useState(false);

  const buOptions = useMemo<SelectOption[]>(() => (bus.data?.items ?? []).map((b: any) => ({ value: b.bu_id, label: b.name, hint: b.cost_centre || undefined })), [bus.data]);
  const ownerOptions = useMemo<SelectOption[]>(() => (people.data?.items ?? []).map((p: any) => ({ value: p.person_id, label: p.display_name, hint: p.email || undefined })), [people.data]);

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setForm({ ...form, [k]: e.target.value });
  const submit = async () => {
    setBusy(true);
    try {
      const tools = form.tools.split(/[\n,]+/).map((t) => t.trim()).filter(Boolean).map((name) => ({ name }));
      const body: Record<string, unknown> = {
        name: form.name.trim(),
        endpoint_url: form.endpoint_url.trim() || null,
        transport: form.transport,
        auth_mode: form.auth_mode,
        risk_tier: Number(form.risk_tier),
        bu_id: form.bu_id || null,
        owner_id: form.owner_id || null,
        source: form.source,
        vendor: form.vendor || null,
        data_classes: form.data_classes,
        price_per_call: Number(form.price_per_call) || 0,
        currency: form.currency || 'USD',
        unlisted_tools: form.unlisted_tools,
      };
      if (form.slug.trim()) body.slug = form.slug.trim();
      const srv = sighting ? await post(`/v1/mcp/sightings/${sighting.sighting_id}/register`, { ...body, tools }) : await post('/v1/mcp-servers', { ...body, tools });
      toast(`${srv.name} registered`);
      onDone(srv);
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  return (
    <Modal title={sighting ? `Register ${sighting.server_key}` : 'Register MCP server'} onClose={onClose} wide
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || form.name.trim().length < 2} onClick={submit}>Register</button></>}>
      <div className="grid g2">
        <Field label="Name"><input className="input" value={form.name} onChange={set('name')} placeholder="e.g. GitHub Enterprise MCP" autoFocus /></Field>
        <Field label="Gateway name" hint="Agents call <gateway>/mcp/<name>. Lowercase letters, digits, - and _."><input className="input mono" value={form.slug} onChange={set('slug')} placeholder="github" /></Field>
        <Field label="Endpoint URL"><input className="input" value={form.endpoint_url} onChange={set('endpoint_url')} placeholder="https://mcp.example.com/mcp" /></Field>
        <Field label="Transport">
          <select className="input" value={form.transport} onChange={set('transport')}>
            <option value="streamable_http">Streamable HTTP (recommended)</option>
            <option value="sse">Server-Sent Events (SSE)</option>
            <option value="stdio">Standard I/O (local)</option>
          </select>
        </Field>
        <Field label="Business unit"><Combobox value={form.bu_id} onChange={(v) => setForm({ ...form, bu_id: v })} options={buOptions} placeholder="Select business unit…" ariaLabel="Business unit" /></Field>
        <Field label="Owner"><Combobox value={form.owner_id} onChange={(v) => setForm({ ...form, owner_id: v })} options={ownerOptions} placeholder="Search people…" ariaLabel="Owner" /></Field>
        <Field label="Risk tier" hint="Tier 1 and 2 need security and governance approval.">
          <select className="input" value={form.risk_tier} onChange={set('risk_tier')}>
            <option value="1">Tier 1 · critical</option><option value="2">Tier 2 · high</option><option value="3">Tier 3 · standard</option><option value="4">Tier 4 · low</option>
          </select>
        </Field>
        <Field label="Upstream authentication">
          <select className="input" value={form.auth_mode} onChange={set('auth_mode')}>
            <option value="none">None</option>
            <option value="gateway_credential">Gateway-managed credential</option>
            <option value="passthrough">Pass through caller token</option>
          </select>
        </Field>
        <Field label="Source">
          <select className="input" value={form.source} onChange={set('source')}>
            <option value="internal">Built in-house</option><option value="vendor">Vendor</option><option value="community">Community</option>
          </select>
        </Field>
        <Field label="Vendor">
          <Combobox value={form.vendor} onChange={(v) => setForm({ ...form, vendor: v })} options={MCP_VENDOR_OPTIONS} allowCustom placeholder="Select or enter vendor…" ariaLabel="Vendor" />
        </Field>
        <Field label="Price per call" hint="Used for per-server and per-tool cost.">
          <input className="input" type="number" min="0" step="0.0001" value={form.price_per_call} onChange={set('price_per_call')} />
        </Field>
        <Field label="Currency">
          <Combobox value={form.currency} onChange={(v) => setForm({ ...form, currency: v || 'USD' })} options={CURRENCY_OPTIONS} clearable={false} ariaLabel="Currency" />
        </Field>
        <Field label="Tools not in the catalogue">
          <select className="input" value={form.unlisted_tools} onChange={set('unlisted_tools')}>
            <option value="deny">Refuse them (recommended)</option><option value="allow">Allow and record them</option>
          </select>
        </Field>
        <Field label="Data classes">
          <MultiSelect values={form.data_classes} onChange={(v) => setForm({ ...form, data_classes: v })} options={DATA_CLASS_OPTIONS} allowCustom placeholder="Select data classes…" ariaLabel="Data classes" />
        </Field>
      </div>
      <Field label="Tools" hint="One per line. They start as Pending; approvers approve them, or the gateway adds the rest from the server's tool list."><textarea className="input mono" rows={4} value={form.tools} onChange={set('tools')} /></Field>
    </Modal>
  );
}

function IgnoreSighting({ sighting, onClose, onDone }: { sighting: any; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [reason, setReason] = useState('');
  return (
    <Modal title={`Ignore ${sighting.server_key}`} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={reason.trim().length < 3} onClick={async () => {
        try { await post(`/v1/mcp/sightings/${sighting.sighting_id}/ignore`, { reason }); toast('Ignored'); onDone(); } catch (e) { toast((e as Error).message, true); }
      }}>Ignore</button></>}>
      <p className="muted">It stays blocked at the gateway when enforcement is on. A new sighting opens if it is seen again from another source.</p>
      <Field label="Reason (recorded in the audit log)"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} autoFocus /></Field>
    </Modal>
  );
}
