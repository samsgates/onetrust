import { useState } from 'react';
import { Card, Empty, ErrorBox, Field, Loading, Modal, Pill, StatusPill, Tabs } from '../components/ui';
import { Page } from '../components/Layout';
import { del, download, patch, post, put } from '../lib/api';
import { ago, dateTime, money, num, titleCase } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

const ROLES = ['tenant_admin', 'governance_lead', 'security_analyst', 'business_owner', 'agent_owner', 'finops_analyst', 'platform_engineer', 'auditor', 'viewer'];
const EVENT_TYPES = ['agent.discovered', 'agent.registered', 'agent.updated', 'agent.state_changed', 'agent.version_created', 'agent.members_changed', 'policy.activated', 'policy.violation', 'guardrail.blocked', 'approval.requested', 'approval.decided',
  'contract.approved', 'contract.breached', 'ledger.updated', 'ledger.period_closed', 'finding.created', 'recommendation.created', 'action.executed', 'action.verified', 'connector.degraded'];

type TabKey = 'users' | 'roles' | 'tenant' | 'units' | 'audit' | 'clients' | 'webhooks' | 'channels';

export default function Admin() {
  const { can } = useSession();
  const all: { key: TabKey; label: string; perm: string }[] = [
    { key: 'users', label: 'Users', perm: 'admin:users' }, { key: 'roles', label: 'Roles', perm: 'admin:users' }, { key: 'tenant', label: 'Tenant settings', perm: 'admin:tenant' },
    { key: 'units', label: 'Business units', perm: 'admin:tenant' }, { key: 'audit', label: 'Audit log', perm: 'audit:read' }, { key: 'clients', label: 'API clients', perm: 'admin:clients' },
    { key: 'webhooks', label: 'Webhooks', perm: 'admin:webhooks' }, { key: 'channels', label: 'Channels', perm: 'admin:tenant' },
  ];
  const tabs = all.filter((t) => can(t.perm));
  const [tab, setTab] = useState<TabKey>(tabs[0]?.key ?? 'audit');
  return (
    <Page title="Admin" sub="Users and roles, tenant settings, audit log and integrations for other systems">
      {tabs.length === 0 ? <Card><Empty>You do not have administration rights.</Empty></Card> : <>
        <Tabs value={tab} onChange={setTab} tabs={tabs} />
        {tab === 'users' && <Users />}
        {tab === 'roles' && <Roles />}
        {tab === 'tenant' && <Tenant />}
        {tab === 'units' && <Units />}
        {tab === 'audit' && <Audit />}
        {tab === 'clients' && <Clients />}
        {tab === 'webhooks' && <Webhooks />}
        {tab === 'channels' && <Channels />}
      </>}
    </Page>
  );
}

function Users() {
  const [q, setQ] = useState('');
  const users = useApi<any>(`/v1/admin/users${q ? `?q=${encodeURIComponent(q)}` : ''}`, [q]);
  const [edit, setEdit] = useState<any>(null);
  const [adding, setAdding] = useState(false);
  const toast = useToast();
  return (
    <Card flush title="Users" actions={<div className="row"><input className="input" style={{ width: 220 }} placeholder="Search name or email" value={q} onChange={(e) => setQ(e.target.value)} /><button className="btn sm primary" onClick={() => setAdding(true)}>Add user</button></div>}>
      <ErrorBox error={users.error} onRetry={users.reload} />
      {!users.data ? <div style={{ padding: 20 }}><Loading /></div> : (
        <div className="table-wrap"><table className="t"><thead><tr><th>User</th><th>Sign-in</th><th>Roles</th><th>Status</th><th>Last sign-in</th><th /></tr></thead>
          <tbody>{users.data.items.map((u: any) => (
            <tr key={u.user_id}><td><strong>{u.display_name}</strong><div className="muted small">{u.email}</div></td><td className="small">{u.auth_provider}{u.is_break_glass && <> · <Pill tone="warn">Break glass</Pill></>}</td>
              <td className="small">{u.roles.map((r: any) => titleCase(r.role) + (r.bu_ids ? ` (${r.bu_ids.length} units)` : '')).join(', ')}</td><td><StatusPill status={u.status} /></td><td className="small">{u.last_login_at ? ago(u.last_login_at) : 'Never'}</td>
              <td className="right"><div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn sm" onClick={() => setEdit(u)}>Roles</button>
                <button className="btn sm ghost" onClick={async () => { try { await post(`/v1/admin/users/${u.user_id}/status`, { status: u.status === 'active' ? 'disabled' : 'active' }); users.reload(); } catch (e) { toast((e as Error).message, true); } }}>{u.status === 'active' ? 'Disable' : 'Enable'}</button></div></td></tr>
          ))}</tbody></table></div>
      )}
      {edit && <EditRoles user={edit} onClose={() => setEdit(null)} onDone={() => { setEdit(null); users.reload(); }} />}
      {adding && <AddUser onClose={() => setAdding(false)} onDone={() => { setAdding(false); users.reload(); }} />}
    </Card>
  );
}

function RolePicker({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  return <div className="grid g3">{ROLES.map((r) => <label key={r} className="check small"><input type="checkbox" checked={value.includes(r)} onChange={(e) => onChange(e.target.checked ? [...value, r] : value.filter((x) => x !== r))} />{titleCase(r)}</label>)}</div>;
}

function EditRoles({ user, onClose, onDone }: { user: any; onClose: () => void; onDone: () => void }) {
  const [roles, setRoles] = useState<string[]>(user.roles.map((r: any) => r.role));
  const toast = useToast();
  return (
    <Modal title={`Roles for ${user.display_name}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={async () => {
      try { await put(`/v1/admin/users/${user.user_id}/roles`, { roles: roles.map((role) => ({ role, bu_ids: user.roles.find((r: any) => r.role === role)?.bu_ids ?? null })) }); toast('Roles saved'); onDone(); } catch (e) { toast((e as Error).message, true); }
    }}>Save</button></>}>
      <RolePicker value={roles} onChange={setRoles} />
      <p className="muted small">Existing business unit scopes are kept. Role changes take effect at the user's next token refresh, within 15 minutes.</p>
    </Modal>
  );
}

function AddUser({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ email: '', display_name: '', roles: ['viewer'] as string[] });
  const toast = useToast();
  return (
    <Modal title="Add user" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!/.+@.+\..+/.test(f.email) || !f.display_name || f.roles.length === 0} onClick={async () => {
      try { await post('/v1/admin/users', { email: f.email, display_name: f.display_name, roles: f.roles.map((role) => ({ role, bu_ids: null })) }); toast('User added. They sign in with single sign-on.'); onDone(); } catch (e) { toast((e as Error).message, true); }
    }}>Add</button></>}>
      <Field label="Email"><input className="input" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
      <Field label="Display name"><input className="input" value={f.display_name} onChange={(e) => setF({ ...f, display_name: e.target.value })} /></Field>
      <Field label="Roles"><RolePicker value={f.roles} onChange={(roles) => setF({ ...f, roles })} /></Field>
    </Modal>
  );
}

function Roles() {
  const roles = useApi<any>('/v1/admin/roles');
  return (
    <Card flush title="Roles and permissions">
      {!roles.data ? <div style={{ padding: 20 }}><Loading /></div> : (
        <div className="table-wrap"><table className="t"><thead><tr><th>Role</th><th className="right">Users</th><th className="right">Scoped to units</th><th>Permissions</th></tr></thead>
          <tbody>{roles.data.items.map((r: any) => (
            <tr key={r.role}><td><strong>{titleCase(r.role)}</strong></td><td className="right num">{r.users}</td><td className="right num">{r.scoped}</td><td className="small mono" style={{ whiteSpace: 'normal' }}>{r.permissions.join(', ')}</td></tr>
          ))}</tbody></table></div>
      )}
    </Card>
  );
}

function Tenant() {
  const t = useApi<any>('/v1/admin/tenant');
  const toast = useToast();
  const [draft, setDraft] = useState<any>(null);
  if (!t.data) return <Card><Loading /></Card>;
  const s = { ...t.data.settings, ...(draft ?? {}) };
  const set = (k: string, v: unknown) => setDraft({ ...(draft ?? {}), [k]: v });
  const n = (k: string, label: string, hint?: string) => <Field label={label} hint={hint}><input className="input" type="number" value={s[k] ?? ''} onChange={(e) => set(k, e.target.value === '' ? undefined : Number(e.target.value))} /></Field>;
  return (
    <Card title={t.data.name} actions={<span className="muted small">{t.data.slug} · {t.data.region} · {t.data.reporting_currency}</span>}>
      <div className="grid g3">
        <Field label="Default theme for new users"><select className="input" value={s.default_theme ?? 'system'} onChange={(e) => set('default_theme', e.target.value)}><option value="system">Follow the device</option><option value="light">Light</option><option value="dark">Dark</option></select></Field>
        {n('audit_retention_years', 'Audit retention, years', 'At least 7')}
        {n('telemetry_retention_days', 'Telemetry retention, days')}
        {n('platform_cost_monthly', `Platform cost per month (${t.data.reporting_currency})`, 'Shared across agents in the ledger')}
        {n('bundle_staleness_hours', 'Policy bundle staleness limit, hours', 'Tier 1 agents fail closed after this')}
        {n('gateway_hold_timeout_minutes', 'Approval hold timeout, minutes')}
        <Field label="MCP servers" hint="Enforce: agents may call only approved MCP servers and tools. Monitor: allow, but record and discover what would be refused"><select className="input" value={String(s.mcp_enforcement ?? 'enforce')} onChange={(e) => set('mcp_enforcement', e.target.value)}><option value="enforce">Enforce the registry</option><option value="monitor">Monitor only</option><option value="off">Off</option></select></Field>
        <Field label="Agent-supplied provider keys" hint="Off: agents hold only their gateway key; provider keys come from the gateway's vault"><select className="input" value={String(s.gateway_provider_passthrough ?? false)} onChange={(e) => set('gateway_provider_passthrough', e.target.value === 'true')}><option value="false">Blocked</option><option value="true">Allowed when the gateway holds none</option></select></Field>
        <Field label="Two-person rule for enforcing policies"><select className="input" value={String(s.two_person_policy_enforce ?? true)} onChange={(e) => set('two_person_policy_enforce', e.target.value === 'true')}><option value="true">Required</option><option value="false">Not required</option></select></Field>
        <Field label="Content capture"><select className="input" value={String(s.content_capture_allowed ?? false)} onChange={(e) => set('content_capture_allowed', e.target.value === 'true')}><option value="false">Off</option><option value="true">Allowed, redacted</option></select></Field>
        {n('content_retention_days_max', 'Captured content kept for, days', '1 to 30')}
      </div>
      <div className="row" style={{ marginTop: 16 }}>
        <button className="btn primary" disabled={!draft} onClick={async () => {
          try { await patch('/v1/admin/tenant', { settings: draft }); toast('Settings saved'); setDraft(null); t.reload(); } catch (e) { toast((e as Error).message, true); }
        }}>Save settings</button>
        {draft && <button className="btn ghost" onClick={() => setDraft(null)}>Discard</button>}
      </div>
    </Card>
  );
}

function Units() {
  const bu = useApi<any>('/v1/business-units');
  const [f, setF] = useState({ key: '', name: '', cost_centre: '', budget_monthly: '' });
  const toast = useToast();
  return (
    <Card flush title="Business units">
      {!bu.data ? <div style={{ padding: 20 }}><Loading /></div> : (
        <div className="table-wrap"><table className="t"><thead><tr><th>Name</th><th>Key</th><th>Cost centre</th><th className="right">Budget / month</th></tr></thead>
          <tbody>{bu.data.items.map((b: any) => <tr key={b.bu_id}><td><strong>{b.name}</strong></td><td className="mono small">{b.key}</td><td className="mono small">{b.cost_centre ?? '—'}</td><td className="right num">{money(b.budget_monthly == null ? null : Number(b.budget_monthly))}</td></tr>)}</tbody></table></div>
      )}
      <div className="row" style={{ padding: 16, flexWrap: 'wrap' }}>
        <input className="input mono" style={{ width: 140 }} placeholder="key" value={f.key} onChange={(e) => setF({ ...f, key: e.target.value })} />
        <input className="input" style={{ width: 200 }} placeholder="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        <input className="input" style={{ width: 140 }} placeholder="Cost centre" value={f.cost_centre} onChange={(e) => setF({ ...f, cost_centre: e.target.value })} />
        <input className="input" style={{ width: 140 }} type="number" placeholder="Budget" value={f.budget_monthly} onChange={(e) => setF({ ...f, budget_monthly: e.target.value })} />
        <button className="btn sm primary" disabled={!/^[a-z0-9-]{2,40}$/.test(f.key) || f.name.length < 2} onClick={async () => {
          try { await post('/v1/admin/business-units', { key: f.key, name: f.name, cost_centre: f.cost_centre || undefined, budget_monthly: f.budget_monthly ? Number(f.budget_monthly) : undefined }); setF({ key: '', name: '', cost_centre: '', budget_monthly: '' }); bu.reload(); } catch (e) { toast((e as Error).message, true); }
        }}>Add unit</button>
      </div>
    </Card>
  );
}

function Audit() {
  const [filters, setFilters] = useState({ actor: '', action: '' });
  const [before, setBefore] = useState<number | null>(null);
  const qsx = new URLSearchParams({ limit: '100', ...(filters.actor ? { actor: filters.actor } : {}), ...(filters.action ? { action: filters.action } : {}), ...(before ? { before_seq: String(before) } : {}) }).toString();
  const audit = useApi<any>(`/v1/audit?${qsx}`, [qsx]);
  const [verify, setVerify] = useState<any>(null);
  const toast = useToast();
  return (
    <div className="stack lg">
      {verify && <div className={`banner ${verify.ok ? 'pos' : 'neg'}`}><div>{verify.ok ? `Hash chain intact across ${num(verify.checked)} records.` : `Chain broken at record ${verify.broken_at}. Investigate immediately.`}{verify.latest_anchor && <div className="small mono">Latest external anchor: {verify.latest_anchor.head_hash ?? JSON.stringify(verify.latest_anchor)}</div>}</div></div>}
      <Card flush title="Audit log" actions={<div className="row">
        <input className="input" style={{ width: 160 }} placeholder="Actor" value={filters.actor} onChange={(e) => { setBefore(null); setFilters({ ...filters, actor: e.target.value }); }} />
        <input className="input" style={{ width: 180 }} placeholder="Action, e.g. policy." value={filters.action} onChange={(e) => { setBefore(null); setFilters({ ...filters, action: e.target.value }); }} />
        <button className="btn sm" onClick={async () => { try { setVerify(await post('/v1/audit/verify', {})); } catch (e) { toast((e as Error).message, true); } }}>Verify chain</button>
        <button className="btn sm" onClick={() => download('/v1/audit/export?from_seq=1', 'audit.jsonl')}>Export</button>
      </div>}>
        <ErrorBox error={audit.error} onRetry={audit.reload} />
        {!audit.data ? <div style={{ padding: 20 }}><Loading /></div> : audit.data.items.length === 0 ? <Empty>No matching records.</Empty> : (
          <div className="table-wrap"><table className="t"><thead><tr><th>#</th><th>When</th><th>Actor</th><th>Action</th><th>Subject</th><th>Hash</th></tr></thead>
            <tbody>{audit.data.items.map((a: any) => (
              <tr key={a.seq}><td className="num">{a.seq}</td><td className="small">{dateTime(a.at)}</td><td className="small">{a.actor_name ?? a.actor_id}<div className="muted">{a.actor_type}</div></td><td className="mono small">{a.action}</td>
                <td className="mono small">{a.subject_type ? `${a.subject_type}/${String(a.subject_id).slice(0, 8)}` : '—'}</td><td className="mono small muted">{a.hash.slice(0, 12)}</td></tr>
            ))}</tbody></table></div>
        )}
        {audit.data?.next_before_seq && <div style={{ padding: 12 }}><button className="btn sm" onClick={() => setBefore(audit.data.next_before_seq)}>Older</button>{before && <button className="btn sm ghost" onClick={() => setBefore(null)}>Newest</button>}</div>}
      </Card>
    </div>
  );
}

function Secret({ title, value, note, onClose }: { title: string; value: string; note: string; onClose: () => void }) {
  return (
    <Modal title={title} onClose={onClose} footer={<button className="btn primary" onClick={onClose}>I have stored it</button>}>
      <div className="banner warn">{note}</div>
      <textarea className="input code" readOnly rows={3} value={value} onFocus={(e) => e.target.select()} />
      <button className="btn sm" onClick={() => navigator.clipboard?.writeText(value)}>Copy</button>
    </Modal>
  );
}

function Clients() {
  const list = useApi<any>('/v1/admin/api-clients');
  const [f, setF] = useState({ name: '', roles: ['viewer'] as string[], scim: false });
  const [secret, setSecret] = useState<any>(null);
  const toast = useToast();
  return (
    <Card flush title="API clients" actions={<span className="muted small">Machine access for CI, SCIM provisioning and integrations</span>}>
      {!list.data ? <div style={{ padding: 20 }}><Loading /></div> : list.data.items.length === 0 ? <Empty>No API clients.</Empty> : (
        <div className="table-wrap"><table className="t"><thead><tr><th>Name</th><th>Client id</th><th>Roles</th><th>Scopes</th><th>Expires</th><th>Last used</th><th /></tr></thead>
          <tbody>{list.data.items.map((c: any) => (
            <tr key={c.client_id}><td><strong>{c.name}</strong></td><td className="mono small">{c.client_id}</td><td className="small">{(c.roles ?? []).map(titleCase).join(', ')}</td><td className="small">{(c.scopes ?? []).join(', ')}</td>
              <td className="small">{dateTime(c.expires_at)}</td><td className="small">{c.last_used_at ? ago(c.last_used_at) : 'Never'}</td>
              <td className="right">{!c.revoked_at ? <button className="btn sm ghost" onClick={async () => { await del(`/v1/admin/api-clients/${c.client_id}`).catch((e) => toast(e.message, true)); list.reload(); }}>Revoke</button> : <Pill>Revoked</Pill>}</td></tr>
          ))}</tbody></table></div>
      )}
      <div className="stack" style={{ padding: 16 }}>
        <Field label="New client name"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Roles"><RolePicker value={f.roles} onChange={(roles) => setF({ ...f, roles })} /></Field>
        <label className="check small"><input type="checkbox" checked={f.scim} onChange={(e) => setF({ ...f, scim: e.target.checked })} />Allow SCIM user provisioning</label>
        <button className="btn sm primary" style={{ alignSelf: 'flex-start' }} disabled={f.name.length < 2 || f.roles.length === 0} onClick={async () => {
          try { const r = await post('/v1/admin/api-clients', { name: f.name, roles: f.roles, scopes: f.scim ? ['api', 'scim'] : ['api'] }); setSecret(r); setF({ name: '', roles: ['viewer'], scim: false }); list.reload(); } catch (e) { toast((e as Error).message, true); }
        }}>Create client</button>
      </div>
      {secret && <Secret title="API key created" value={secret.api_key} note={secret.note} onClose={() => setSecret(null)} />}
    </Card>
  );
}

function Webhooks() {
  const list = useApi<any>('/v1/admin/webhooks');
  const [f, setF] = useState({ name: '', url: '', event_types: ['guardrail.blocked', 'contract.breached'] as string[] });
  const [secret, setSecret] = useState<any>(null);
  const toast = useToast();
  return (
    <Card flush title="Webhooks">
      {!list.data ? <div style={{ padding: 20 }}><Loading /></div> : list.data.items.length === 0 ? <Empty>No webhooks.</Empty> : (
        <div className="list">{list.data.items.map((w: any) => (
          <div key={w.sub_id} className="list-row"><div className="grow"><strong>{w.name}</strong><div className="muted small mono">{w.url}</div><div className="small muted">{(w.event_types ?? []).join(', ')}</div></div>
            <StatusPill status={w.active ? 'active' : 'disabled'} />
            {w.active && <><button className="btn sm" onClick={async () => { try { await post(`/v1/admin/webhooks/${w.sub_id}/test`); toast('Test event queued'); } catch (e) { toast((e as Error).message, true); } }}>Send test</button>
              <button className="btn sm ghost" onClick={async () => { await del(`/v1/admin/webhooks/${w.sub_id}`).catch((e) => toast(e.message, true)); list.reload(); }}>Disable</button></>}
          </div>
        ))}</div>
      )}
      <div className="stack" style={{ padding: 16 }}>
        <div className="grid g2"><Field label="Name"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field><Field label="HTTPS URL"><input className="input mono" value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} placeholder="https://" /></Field></div>
        <Field label="Events"><div className="grid g3">{EVENT_TYPES.map((t) => <label key={t} className="check small mono"><input type="checkbox" checked={f.event_types.includes(t)} onChange={(e) => setF({ ...f, event_types: e.target.checked ? [...f.event_types, t] : f.event_types.filter((x) => x !== t) })} />{t}</label>)}</div></Field>
        <button className="btn sm primary" style={{ alignSelf: 'flex-start' }} disabled={f.name.length < 2 || !f.url.startsWith('https://') || f.event_types.length === 0} onClick={async () => {
          try { const r = await post('/v1/admin/webhooks', f); setSecret(r); setF({ name: '', url: '', event_types: ['guardrail.blocked', 'contract.breached'] }); list.reload(); } catch (e) { toast((e as Error).message, true); }
        }}>Add webhook</button>
      </div>
      {secret && <Secret title="Webhook signing secret" value={secret.signing_secret} note={secret.note} onClose={() => setSecret(null)} />}
    </Card>
  );
}

function Channels() {
  const list = useApi<any>('/v1/admin/channels');
  const [f, setF] = useState({ kind: 'teams', name: '', target_ref: '' });
  const toast = useToast();
  return (
    <Card flush title="Notification channels" actions={<span className="muted small">Where approvals, breaches and findings are sent</span>}>
      {!list.data ? <div style={{ padding: 20 }}><Loading /></div> : list.data.items.length === 0 ? <Empty>No channels. Notifications still appear in the inbox.</Empty> : (
        <div className="list">{list.data.items.map((c: any) => (
          <div key={c.channel_id} className="list-row"><div className="grow"><strong>{c.name}</strong><div className="muted small">{titleCase(c.kind)} · {(c.event_kinds ?? []).join(', ')}</div></div><StatusPill status={c.active ? 'active' : 'disabled'} />
            {c.active && <button className="btn sm ghost" onClick={async () => { await del(`/v1/admin/channels/${c.channel_id}`).catch((e) => toast(e.message, true)); list.reload(); }}>Disable</button>}</div>
        ))}</div>
      )}
      <div className="row" style={{ padding: 16, flexWrap: 'wrap' }}>
        <select className="input" style={{ width: 120 }} value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}><option value="teams">Teams</option><option value="slack">Slack</option><option value="email">Email</option></select>
        <input className="input" style={{ width: 180 }} placeholder="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        <input className="input mono" style={{ width: 320 }} placeholder={f.kind === 'email' ? 'team@example.com' : 'Secret reference to the webhook URL, e.g. vault://…'} value={f.target_ref} onChange={(e) => setF({ ...f, target_ref: e.target.value })} />
        <button className="btn sm primary" disabled={f.name.length < 2 || f.target_ref.length < 3} onClick={async () => { try { await post('/v1/admin/channels', f); setF({ kind: 'teams', name: '', target_ref: '' }); list.reload(); } catch (e) { toast((e as Error).message, true); } }}>Add channel</button>
      </div>
    </Card>
  );
}
