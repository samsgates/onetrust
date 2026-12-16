import { useMemo, useState } from 'react';
import { ModelKeysManager, SsoSettings, StorageSettings } from '../components/AdminConfigs';
import { ConnectEndpoints } from '../components/ConnectEndpoints';
import { Card, Combobox, Confirm, CopyButton, Empty, ErrorBox, Field, Loading, Modal, MultiSelect, Pill, SecretRefInput, StatusPill, Tabs, type SelectOption } from '../components/ui';
import { Page } from '../components/Layout';
import { del, download, patch, post, put } from '../lib/api';
import { ago, dateTime, money, num, titleCase } from '../lib/format';
import { NOTIFICATION_EVENT_OPTIONS, WEBHOOK_EVENT_OPTIONS } from '../lib/options';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi, useDebouncedValue } from '../lib/useApi';

const ROLES = ['tenant_admin', 'governance_lead', 'security_analyst', 'business_owner', 'agent_owner', 'finops_analyst', 'platform_engineer', 'auditor', 'viewer'];
const AUDIT_ACTIONS: SelectOption[] = [
  { value: 'agent.', label: 'agent.* (Registry & lifecycle)' },
  { value: 'policy.', label: 'policy.* (Policies & activations)' },
  { value: 'contract.', label: 'contract.* (Intent contracts)' },
  { value: 'approval.', label: 'approval.* (Approvals & holds)' },
  { value: 'mcp.', label: 'mcp.* (MCP servers & tools)' },
  { value: 'connector.', label: 'connector.* (Integrations)' },
  { value: 'experiment.', label: 'experiment.* (Experiments)' },
  { value: 'ledger.', label: 'ledger.* (Outcome ledger)' },
  { value: 'business_unit.', label: 'business_unit.* (Org units)' },
  { value: 'user.', label: 'user.* (Users & roles)' },
  { value: 'tenant.', label: 'tenant.* (Tenant settings)' },
  { value: 'sso.', label: 'sso.* (Single Sign-On)' },
  { value: 'storage.', label: 'storage.* (Object storage S3)' },
  { value: 'model_key.', label: 'model_key.* (Model API keys)' },
  { value: 'webhook.', label: 'webhook.* (Webhooks)' },
  { value: 'channel.', label: 'channel.* (Notification channels)' },
  { value: 'chat', label: 'chat* (Teams, Slack and ServiceNow intake)' },
];

type TabKey = 'users' | 'roles' | 'tenant' | 'sso' | 'storage' | 'model_keys' | 'units' | 'audit' | 'clients' | 'webhooks' | 'channels' | 'chat';

export default function Admin() {
  const { can } = useSession();
  const all: { key: TabKey; label: string; perm: string }[] = [
    { key: 'users', label: 'Users', perm: 'admin:users' },
    { key: 'roles', label: 'Roles', perm: 'admin:users' },
    { key: 'tenant', label: 'Tenant settings', perm: 'admin:tenant' },
    { key: 'sso', label: 'SSO', perm: 'admin:tenant' },
    { key: 'storage', label: 'Storage (S3)', perm: 'admin:tenant' },
    { key: 'model_keys', label: 'Model API keys', perm: 'admin:tenant' },
    { key: 'units', label: 'Business units', perm: 'admin:tenant' },
    { key: 'audit', label: 'Audit log', perm: 'audit:read' },
    { key: 'clients', label: 'API clients', perm: 'admin:clients' },
    { key: 'webhooks', label: 'Webhooks', perm: 'admin:webhooks' },
    { key: 'channels', label: 'Channels', perm: 'admin:tenant' },
    { key: 'chat', label: 'Chat intake', perm: 'admin:tenant' },
  ];
  const tabs = all.filter((t) => can(t.perm));
  const [tab, setTab] = useState<TabKey>(tabs[0]?.key ?? 'audit');
  return (
    <Page title="Admin" sub="Users and roles, tenant settings, SSO, S3 storage, model API keys, audit log and integrations">
      {tabs.length === 0 ? <Card><Empty>You do not have administration rights.</Empty></Card> : <>
        <Tabs value={tab} onChange={setTab} tabs={tabs} />
        {tab === 'users' && <Users />}
        {tab === 'roles' && <Roles />}
        {tab === 'tenant' && <Tenant />}
        {tab === 'sso' && <SsoSettings />}
        {tab === 'storage' && <StorageSettings />}
        {tab === 'model_keys' && <ModelKeysManager />}
        {tab === 'units' && <Units />}
        {tab === 'audit' && <Audit />}
        {tab === 'clients' && <Clients />}
        {tab === 'webhooks' && <Webhooks />}
        {tab === 'channels' && <Channels />}
        {tab === 'chat' && <ChatApps />}
      </>}
    </Page>
  );
}

function Users() {
  const [q, setQ] = useState('');
  const debouncedQ = useDebouncedValue(q, 250);
  const users = useApi<any>(`/v1/admin/users${debouncedQ ? `?q=${encodeURIComponent(debouncedQ)}` : ''}`, [debouncedQ]);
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
  const bus = useApi<any>('/v1/business-units');
  const [roles, setRoles] = useState<string[]>(user.roles.map((r: any) => r.role));
  const initialBus = Array.from(new Set((user.roles ?? []).flatMap((r: any) => r.bu_ids ?? []))) as string[];
  const [buIds, setBuIds] = useState<string[]>(initialBus);
  const toast = useToast();
  const buOptions = useMemo<SelectOption[]>(() => (bus.data?.items ?? []).map((b: any) => ({ value: b.bu_id, label: b.name, hint: b.cost_centre || undefined })), [bus.data]);
  return (
    <Modal title={`Roles for ${user.display_name}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={roles.length === 0} onClick={async () => {
      try { await put(`/v1/admin/users/${user.user_id}/roles`, { roles: roles.map((role) => ({ role, bu_ids: buIds.length ? buIds : null })) }); toast('Roles saved'); onDone(); } catch (e) { toast((e as Error).message, true); }
    }}>Save</button></>}>
      <Field label="Roles"><RolePicker value={roles} onChange={setRoles} /></Field>
      <Field label="Business unit scope" hint="Leave empty for tenant-wide access across all business units">
        <MultiSelect values={buIds} onChange={setBuIds} options={buOptions} placeholder="All business units" ariaLabel="Business unit scope" />
      </Field>
      <p className="muted small">Role changes take effect at the user&apos;s next token refresh, within 15 minutes.</p>
    </Modal>
  );
}

function AddUser({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const bus = useApi<any>('/v1/business-units');
  const [f, setF] = useState({ email: '', display_name: '', roles: ['viewer'] as string[], bu_ids: [] as string[] });
  const toast = useToast();
  const buOptions = useMemo<SelectOption[]>(() => (bus.data?.items ?? []).map((b: any) => ({ value: b.bu_id, label: b.name, hint: b.cost_centre || undefined })), [bus.data]);
  return (
    <Modal title="Add user" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!/.+@.+\..+/.test(f.email) || !f.display_name.trim() || f.roles.length === 0} onClick={async () => {
      try { await post('/v1/admin/users', { email: f.email.trim(), display_name: f.display_name.trim(), roles: f.roles.map((role) => ({ role, bu_ids: f.bu_ids.length ? f.bu_ids : null })) }); toast('User added. They sign in with single sign-on.'); onDone(); } catch (e) { toast((e as Error).message, true); }
    }}>Add</button></>}>
      <Field label="Email"><input className="input" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
      <Field label="Display name"><input className="input" value={f.display_name} onChange={(e) => setF({ ...f, display_name: e.target.value })} /></Field>
      <Field label="Roles"><RolePicker value={f.roles} onChange={(roles) => setF({ ...f, roles })} /></Field>
      <Field label="Business unit scope" hint="Leave empty for access across all business units">
        <MultiSelect values={f.bu_ids} onChange={(bu_ids) => setF({ ...f, bu_ids })} options={buOptions} placeholder="All business units" ariaLabel="Business unit scope" />
      </Field>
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
    <div className="stack lg">
      <Card title={t.data.name} actions={<span className="muted small">{t.data.slug} · {t.data.region} · {t.data.reporting_currency}</span>}>
        <div className="grid g3">
          <Field label="Default theme for new users"><select className="input" value={s.default_theme ?? 'system'} onChange={(e) => set('default_theme', e.target.value)}><option value="system">Follow the device</option><option value="light">Light</option><option value="dark">Dark</option></select></Field>
          {n('audit_retention_years', 'Audit retention, years', 'At least 7')}
          {n('telemetry_retention_days', 'Telemetry retention, days')}
          {n('platform_cost_monthly', `Platform cost per month (${t.data.reporting_currency})`, 'Shared across agents in the ledger')}
          {n('bundle_staleness_hours', 'Policy bundle staleness limit, hours', 'Tier 1 agents fail closed after this')}
          {n('gateway_hold_timeout_minutes', 'Approval hold timeout, minutes')}
          <Field label="MCP servers" hint="Enforce: agents may call only approved MCP servers and tools. Monitor: allow, but record and discover what would be refused"><select className="input" value={String(s.mcp_enforcement ?? 'enforce')} onChange={(e) => set('mcp_enforcement', e.target.value)}><option value="enforce">Enforce the registry</option><option value="monitor">Monitor only</option><option value="off">Off</option></select></Field>
          <Field label="Agent-supplied provider keys" hint="Off: agents hold only their gateway key; provider keys come from Admin → Model API keys (or Vault)"><select className="input" value={String(s.gateway_provider_passthrough ?? false)} onChange={(e) => set('gateway_provider_passthrough', e.target.value === 'true')}><option value="false">Blocked</option><option value="true">Allowed when the gateway holds none</option></select></Field>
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
      <ConnectEndpoints />
    </div>
  );
}

const slugifyBu = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

function Units() {
  const bu = useApi<any>('/v1/business-units');
  const [f, setF] = useState({ key: '', name: '', cost_centre: '', budget_monthly: '' });
  const [manualKey, setManualKey] = useState(false);
  const [editing, setEditing] = useState<any>(null);
  const toast = useToast();
  const items: any[] = bu.data?.items ?? [];
  return (
    <Card flush title="Business units">
      {!bu.data ? <div style={{ padding: 20 }}><Loading /></div> : (
        <div className="table-wrap"><table className="t"><thead><tr><th>Name</th><th>Key</th><th>Cost centre</th><th className="right">Budget / month</th><th /></tr></thead>
          <tbody>{items.map((b: any) => (
            <tr key={b.bu_id}>
              <td><strong>{b.name}</strong></td>
              <td className="mono small">{b.key}</td>
              <td className="mono small">{b.cost_centre ?? '—'}</td>
              <td className="right num">{money(b.budget_monthly == null ? null : Number(b.budget_monthly))}</td>
              <td className="right"><button className="btn sm ghost" onClick={() => setEditing(b)}>Edit</button></td>
            </tr>
          ))}</tbody></table></div>
      )}
      <div className="row" style={{ padding: 16, flexWrap: 'wrap' }}>
        <input className="input" style={{ width: 200 }} placeholder="Name" value={f.name} onChange={(e) => { const name = e.target.value; setF((p) => ({ ...p, name, key: manualKey ? p.key : slugifyBu(name) })); }} />
        <input className="input mono" style={{ width: 150 }} placeholder="key" value={f.key} onChange={(e) => { setManualKey(true); setF({ ...f, key: e.target.value }); }} />
        <input className="input" style={{ width: 140 }} placeholder="Cost centre" value={f.cost_centre} onChange={(e) => setF({ ...f, cost_centre: e.target.value })} />
        <input className="input" style={{ width: 140 }} type="number" min="0" placeholder="Budget / mo" value={f.budget_monthly} onChange={(e) => setF({ ...f, budget_monthly: e.target.value })} />
        <button className="btn sm primary" disabled={!/^[a-z0-9-]{2,40}$/.test(f.key) || f.name.trim().length < 2} onClick={async () => {
          try { await post('/v1/admin/business-units', { key: f.key, name: f.name.trim(), cost_centre: f.cost_centre || undefined, budget_monthly: f.budget_monthly ? Number(f.budget_monthly) : undefined }); setF({ key: '', name: '', cost_centre: '', budget_monthly: '' }); setManualKey(false); toast('Business unit added'); bu.reload(); } catch (e) { toast((e as Error).message, true); }
        }}>Add unit</button>
      </div>
      {editing && <EditUnitModal unit={editing} units={items} onClose={() => setEditing(null)} onDone={() => { setEditing(null); bu.reload(); }} />}
    </Card>
  );
}

function EditUnitModal({ unit, units, onClose, onDone }: { unit: any; units: any[]; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({
    name: unit.name ?? '',
    cost_centre: unit.cost_centre ?? '',
    parent_bu_id: unit.parent_bu_id ?? '',
    budget_monthly: unit.budget_monthly != null ? String(unit.budget_monthly) : '',
  });
  const [busy, setBusy] = useState(false);
  const parentOptions = useMemo<SelectOption[]>(() => units.filter((u) => u.bu_id !== unit.bu_id).map((u) => ({ value: u.bu_id, label: u.name, hint: u.key })), [units, unit.bu_id]);
  return (
    <Modal title={`Edit business unit: ${unit.name}`} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={busy || f.name.trim().length < 2} onClick={async () => {
        setBusy(true);
        try {
          await patch(`/v1/admin/business-units/${unit.bu_id}`, {
            name: f.name.trim(),
            cost_centre: f.cost_centre.trim() || null,
            parent_bu_id: f.parent_bu_id || null,
            budget_monthly: f.budget_monthly === '' ? null : Number(f.budget_monthly),
          });
          toast('Business unit updated');
          onDone();
        } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
      }}>{busy ? 'Saving…' : 'Save'}</button>
    </>}>
      <Field label="Name"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
      <Field label="Cost centre"><input className="input mono" value={f.cost_centre} onChange={(e) => setF({ ...f, cost_centre: e.target.value })} /></Field>
      <Field label="Parent business unit"><Combobox value={f.parent_bu_id} onChange={(v) => setF({ ...f, parent_bu_id: v })} options={parentOptions} placeholder="None (top-level)" ariaLabel="Parent business unit" /></Field>
      <Field label="Monthly budget"><input className="input" type="number" min="0" value={f.budget_monthly} onChange={(e) => setF({ ...f, budget_monthly: e.target.value })} /></Field>
    </Modal>
  );
}

function Audit() {
  const [filters, setFilters] = useState({ actor: '', action: '' });
  const [before, setBefore] = useState<number | null>(null);
  const people = useApi<any>('/v1/people?limit=500');
  const qsx = new URLSearchParams({ limit: '100', ...(filters.actor ? { actor: filters.actor } : {}), ...(filters.action ? { action: filters.action } : {}), ...(before ? { before_seq: String(before) } : {}) }).toString();
  const audit = useApi<any>(`/v1/audit?${qsx}`, [qsx]);
  const [verify, setVerify] = useState<any>(null);
  const toast = useToast();

  const actorOptions = useMemo<SelectOption[]>(() => (people.data?.items ?? []).map((p: any) => ({
    value: p.email || p.person_id,
    label: p.display_name,
    hint: p.email || undefined,
  })), [people.data]);

  return (
    <div className="stack lg">
      {verify && <div className={`banner ${verify.ok ? 'pos' : 'neg'}`}><div>{verify.ok ? `Hash chain intact across ${num(verify.checked)} records.` : `Chain broken at record ${verify.broken_at}. Investigate immediately.`}{verify.latest_anchor && <div className="small mono">Latest external anchor: {verify.latest_anchor.head_hash ?? JSON.stringify(verify.latest_anchor)}</div>}</div></div>}
      <Card flush title="Audit log" actions={<div className="row" style={{ gap: 8 }}>
        <div style={{ width: 190 }}>
          <Combobox value={filters.actor} onChange={(v) => { setBefore(null); setFilters({ ...filters, actor: v }); }} options={actorOptions} allowCustom placeholder="Actor: All" ariaLabel="Filter by actor" />
        </div>
        <div style={{ width: 210 }}>
          <Combobox value={filters.action} onChange={(v) => { setBefore(null); setFilters({ ...filters, action: v }); }} options={AUDIT_ACTIONS} allowCustom placeholder="Action: All" ariaLabel="Filter by action" />
        </div>
        <button className="btn sm" onClick={async () => { try { setVerify(await post('/v1/audit/verify', {})); } catch (e) { toast((e as Error).message, true); } }}>Verify chain</button>
        <button className="btn sm" onClick={() => download('/v1/audit/export?from_seq=1', 'audit.jsonl').catch((e) => toast(e.message, true))}>Export</button>
      </div>}>
        <ErrorBox error={audit.error} onRetry={audit.reload} />
        {!audit.data ? <div style={{ padding: 20 }}><Loading /></div> : audit.data.items.length === 0 ? <Empty>No matching records.</Empty> : (
          <div className="table-wrap"><table className="t"><thead><tr><th>#</th><th>When</th><th>Actor</th><th>Action</th><th>Subject</th><th>Hash</th></tr></thead>
            <tbody>{audit.data.items.map((a: any) => (
              <tr key={a.seq}><td className="num">{a.seq}</td><td className="small">{dateTime(a.at)}</td><td className="small">{a.actor_name ?? a.actor_id}<div className="muted">{a.actor_type}</div></td><td className="mono small">{a.action}</td>
                <td className="mono small">{a.subject_type ? `${a.subject_type}/${String(a.subject_id).slice(0, 8)}` : '—'}</td><td className="mono small muted">{a.hash.slice(0, 12)}</td></tr>
            ))}</tbody></table></div>
        )}
        {audit.data?.next_before_seq && <div className="row" style={{ padding: 12 }}><button className="btn sm" onClick={() => setBefore(audit.data.next_before_seq)}>Older</button>{before && <button className="btn sm ghost" onClick={() => setBefore(null)}>Newest</button>}</div>}
      </Card>
    </div>
  );
}

function Secret({ title, value, note, onClose }: { title: string; value: string; note: string; onClose: () => void }) {
  const toast = useToast();
  return (
    <Modal title={title} onClose={onClose} footer={<button className="btn primary" onClick={onClose}>I have stored it</button>}>
      <div className="banner warn">{note}</div>
      <textarea className="input code" readOnly rows={3} value={value} onFocus={(e) => e.target.select()} />
      <div className="row">
        <CopyButton text={value} label="Copy secret" onCopied={() => toast('Copied to clipboard')} />
      </div>
    </Modal>
  );
}

function Clients() {
  const list = useApi<any>('/v1/admin/api-clients');
  const [f, setF] = useState({ name: '', roles: ['viewer'] as string[], scim: false });
  const [secret, setSecret] = useState<any>(null);
  const [revoking, setRevoking] = useState<any>(null);
  const toast = useToast();
  return (
    <Card flush title="API clients" actions={<span className="muted small">Machine access for CI, SCIM provisioning and integrations</span>}>
      {!list.data ? <div style={{ padding: 20 }}><Loading /></div> : list.data.items.length === 0 ? <Empty>No API clients.</Empty> : (
        <div className="table-wrap"><table className="t"><thead><tr><th>Name</th><th>Client id</th><th>Roles</th><th>Scopes</th><th>Expires</th><th>Last used</th><th /></tr></thead>
          <tbody>{list.data.items.map((c: any) => (
            <tr key={c.client_id}><td><strong>{c.name}</strong></td><td className="mono small">{c.client_id}</td><td className="small">{(c.roles ?? []).map(titleCase).join(', ')}</td><td className="small">{(c.scopes ?? []).join(', ')}</td>
              <td className="small">{dateTime(c.expires_at)}</td><td className="small">{c.last_used_at ? ago(c.last_used_at) : 'Never'}</td>
              <td className="right">{!c.revoked_at ? <button className="btn sm ghost" onClick={() => setRevoking(c)}>Revoke</button> : <Pill>Revoked</Pill>}</td></tr>
          ))}</tbody></table></div>
      )}
      <div className="stack" style={{ padding: 16 }}>
        <Field label="New client name"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Roles"><RolePicker value={f.roles} onChange={(roles) => setF({ ...f, roles })} /></Field>
        <label className="check small"><input type="checkbox" checked={f.scim} onChange={(e) => setF({ ...f, scim: e.target.checked })} />Allow SCIM user provisioning</label>
        <button className="btn sm primary" style={{ alignSelf: 'flex-start' }} disabled={f.name.trim().length < 2 || f.roles.length === 0} onClick={async () => {
          try { const r = await post('/v1/admin/api-clients', { name: f.name.trim(), roles: f.roles, scopes: f.scim ? ['api', 'scim'] : ['api'] }); setSecret(r); setF({ name: '', roles: ['viewer'], scim: false }); list.reload(); } catch (e) { toast((e as Error).message, true); }
        }}>Create client</button>
      </div>
      {secret && <Secret title="API key created" value={secret.api_key} note={secret.note} onClose={() => setSecret(null)} />}
      {revoking && (
        <Confirm
          danger
          title={`Revoke API client ${revoking.name}`}
          confirmLabel="Revoke client"
          body={<p>All requests using <strong>{revoking.name}</strong>&apos;s API key will fail immediately.</p>}
          onClose={() => setRevoking(null)}
          onConfirm={async () => {
            try { await del(`/v1/admin/api-clients/${revoking.client_id}`); toast('API client revoked'); list.reload(); }
            catch (e) { toast((e as Error).message, true); }
          }}
        />
      )}
    </Card>
  );
}

function Webhooks() {
  const list = useApi<any>('/v1/admin/webhooks');
  const [f, setF] = useState({ name: '', url: '', event_types: ['guardrail.blocked', 'contract.breached'] as string[] });
  const [secret, setSecret] = useState<any>(null);
  const [disabling, setDisabling] = useState<any>(null);
  const toast = useToast();
  return (
    <Card flush title="Webhooks">
      {!list.data ? <div style={{ padding: 20 }}><Loading /></div> : list.data.items.length === 0 ? <Empty>No webhooks.</Empty> : (
        <div className="list">{list.data.items.map((w: any) => (
          <div key={w.sub_id} className="list-row"><div className="grow"><strong>{w.name}</strong><div className="muted small mono">{w.url}</div><div className="small muted">{(w.event_types ?? []).join(', ')}</div></div>
            <StatusPill status={w.active ? 'active' : 'disabled'} />
            {w.active && <><button className="btn sm" onClick={async () => { try { await post(`/v1/admin/webhooks/${w.sub_id}/test`); toast('Test event queued'); } catch (e) { toast((e as Error).message, true); } }}>Send test</button>
              <button className="btn sm ghost" onClick={() => setDisabling(w)}>Disable</button></>}
          </div>
        ))}</div>
      )}
      <div className="stack" style={{ padding: 16 }}>
        <div className="grid g2"><Field label="Name"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field><Field label="HTTPS URL"><input className="input mono" value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} placeholder="https://" /></Field></div>
        <Field label="Events">
          <MultiSelect values={f.event_types} onChange={(event_types) => setF({ ...f, event_types })} options={WEBHOOK_EVENT_OPTIONS} placeholder="Select events to subscribe…" ariaLabel="Webhook events" />
        </Field>
        <button className="btn sm primary" style={{ alignSelf: 'flex-start' }} disabled={f.name.trim().length < 2 || !f.url.startsWith('https://') || f.event_types.length === 0} onClick={async () => {
          try { const r = await post('/v1/admin/webhooks', { ...f, name: f.name.trim() }); setSecret(r); setF({ name: '', url: '', event_types: ['guardrail.blocked', 'contract.breached'] }); list.reload(); } catch (e) { toast((e as Error).message, true); }
        }}>Add webhook</button>
      </div>
      {secret && <Secret title="Webhook signing secret" value={secret.signing_secret} note={secret.note} onClose={() => setSecret(null)} />}
      {disabling && (
        <Confirm
          danger
          title={`Disable webhook ${disabling.name}`}
          confirmLabel="Disable webhook"
          body={<p>Stop delivering events to <code className="mono">{disabling.url}</code>?</p>}
          onClose={() => setDisabling(null)}
          onConfirm={async () => {
            try { await del(`/v1/admin/webhooks/${disabling.sub_id}`); toast('Webhook disabled'); list.reload(); }
            catch (e) { toast((e as Error).message, true); }
          }}
        />
      )}
    </Card>
  );
}

function Channels() {
  const list = useApi<any>('/v1/admin/channels');
  const [f, setF] = useState({ kind: 'teams', name: '', target_ref: '', event_kinds: ['approval', 'breach', 'finding'] as string[] });
  const toast = useToast();
  return (
    <Card flush title="Notification channels" actions={<span className="muted small">Where approvals, breaches and findings are sent</span>}>
      {!list.data ? <div style={{ padding: 20 }}><Loading /></div> : list.data.items.length === 0 ? <Empty>No channels. Notifications still appear in the inbox.</Empty> : (
        <div className="list">{list.data.items.map((c: any) => (
          <div key={c.channel_id} className="list-row"><div className="grow"><strong>{c.name}</strong><div className="muted small">{titleCase(c.kind)} · {(c.event_kinds ?? []).join(', ')}</div></div><StatusPill status={c.active ? 'active' : 'disabled'} />
            {c.active && <button className="btn sm ghost" onClick={async () => { await del(`/v1/admin/channels/${c.channel_id}`).catch((e) => toast(e.message, true)); list.reload(); }}>Disable</button>}</div>
        ))}</div>
      )}
      <div className="stack" style={{ padding: 16 }}>
        <div className="grid g2">
          <Field label="Channel type">
            <select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value, target_ref: '' })}>
              <option value="teams">Microsoft Teams</option>
              <option value="slack">Slack</option>
              <option value="email">Email</option>
            </select>
          </Field>
          <Field label="Name"><input className="input" placeholder="e.g. governance-approvals" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        </div>
        <Field label={f.kind === 'email' ? 'Recipient email address' : 'Webhook secret reference'} hint={f.kind === 'email' ? 'Notifications are delivered to this inbox' : 'Select your secret store and enter the path to the Teams/Slack webhook URL'}>
          {f.kind === 'email'
            ? <input className="input" type="email" placeholder="team@example.com" value={f.target_ref} onChange={(e) => setF({ ...f, target_ref: e.target.value })} />
            : <SecretRefInput value={f.target_ref} onChange={(target_ref) => setF({ ...f, target_ref })} />}
        </Field>
        <Field label="Notification types">
          <MultiSelect values={f.event_kinds} onChange={(event_kinds) => setF({ ...f, event_kinds })} options={NOTIFICATION_EVENT_OPTIONS} placeholder="Select notification types…" ariaLabel="Notification types" />
        </Field>
        <button className="btn sm primary" style={{ alignSelf: 'flex-start' }} disabled={f.name.trim().length < 2 || f.target_ref.trim().length < 3 || f.event_kinds.length === 0} onClick={async () => {
          try { await post('/v1/admin/channels', { kind: f.kind, name: f.name.trim(), target_ref: f.target_ref.trim(), event_kinds: f.event_kinds }); setF({ kind: 'teams', name: '', target_ref: '', event_kinds: ['approval', 'breach', 'finding'] }); toast('Channel added'); list.reload(); } catch (e) { toast((e as Error).message, true); }
        }}>Add channel</button>
      </div>
    </Card>
  );
}

const CHAT_KIND_LABEL: Record<string, string> = { slack: 'Slack', teams: 'Microsoft Teams', servicenow: 'ServiceNow' };
const CHAT_EXTERNAL: Record<string, { label: string; hint: string; placeholder: string }> = {
  slack: { label: 'Workspace id (optional)', hint: 'Only requests from this Slack workspace are accepted', placeholder: 'T0123ABCD' },
  teams: { label: 'Bot Microsoft App id', hint: 'The Azure Bot registration app id (a GUID)', placeholder: '00000000-0000-0000-0000-000000000000' },
  servicenow: { label: 'Instance URL', hint: 'Status updates are written back to records on this instance', placeholder: 'https://acme.service-now.com' }
};

/** Teams, Slack and ServiceNow apps that take intake requests and approval decisions. */
function ChatApps() {
  const list = useApi<any>('/v1/admin/chat-apps');
  const empty = { kind: 'slack', name: '', signing_secret_ref: '', bot_token_ref: '', external_id: '', approvals_channel: '', aad_tenant_id: '', allow_intake: true, allow_approvals: true };
  const [f, setF] = useState(empty);
  const [disabling, setDisabling] = useState<any>(null);
  const toast = useToast();
  const needsSigning = f.kind !== 'teams';
  const needsBot = f.kind === 'teams';
  const valid = f.name.trim().length >= 2 && (!needsSigning || f.signing_secret_ref.length > 8) && (!needsBot || f.bot_token_ref.length > 8) && (f.kind === 'slack' || f.external_id.trim().length > 4);
  return (
    <Card flush title="Chat and ServiceNow intake" actions={<span className="muted small">Let people request agents and decide reviews from Teams, Slack and ServiceNow</span>}>
      {!list.data ? <div style={{ padding: 20 }}><Loading /></div> : list.data.items.length === 0 ? <Empty>No apps yet. Requests and approvals happen in the console only.</Empty> : (
        <div className="list">{list.data.items.map((a: any) => (
          <div key={a.app_id} className="list-row" style={{ alignItems: 'flex-start' }}>
            <div className="grow stack" style={{ gap: 4 }}>
              <div><strong>{a.name}</strong> <span className="muted small">{CHAT_KIND_LABEL[a.kind]} · {a.requests} requests · {a.linked_users} linked users · {a.last_event_at ? `last used ${ago(a.last_event_at)}` : 'not used yet'}</span></div>
              <div className="small muted">{[a.allow_intake && 'intake', a.allow_approvals && 'approvals'].filter(Boolean).join(' and ') || 'nothing enabled'}
                {a.kind === 'slack' && ` · approvals channel ${a.settings?.approvals_channel ?? 'not set (use the subscribe command)'}`}
                {a.kind === 'teams' && ` · approvals ${a.settings?.approvals_conversation ? 'channel set' : 'channel not set (add the bot to a channel or send subscribe)'}`}</div>
              {a.active && Object.entries(a.endpoints ?? {}).map(([k, url]) => (
                <div key={k} className="row small" style={{ gap: 8 }}><span className="muted" style={{ minWidth: 130 }}>{titleCase(k)}</span><code className="mono">{String(url)}</code><CopyButton text={String(url)} label="Copy" className="btn sm ghost" onCopied={() => toast('Copied')} /></div>
              ))}
            </div>
            <StatusPill status={a.active ? 'active' : 'disabled'} />
            {a.active && <button className="btn sm ghost" onClick={() => setDisabling(a)}>Disable</button>}
          </div>
        ))}</div>
      )}
      <div className="stack" style={{ padding: 16 }}>
        <div className="grid g2">
          <Field label="Platform">
            <select className="input" value={f.kind} onChange={(e) => setF({ ...empty, kind: e.target.value, name: f.name })}>
              <option value="slack">Slack</option><option value="teams">Microsoft Teams</option><option value="servicenow">ServiceNow</option>
            </select>
          </Field>
          <Field label="Name"><input className="input" placeholder="e.g. Acme Slack" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        </div>
        <Field label={CHAT_EXTERNAL[f.kind].label} hint={CHAT_EXTERNAL[f.kind].hint}><input className="input mono" placeholder={CHAT_EXTERNAL[f.kind].placeholder} value={f.external_id} onChange={(e) => setF({ ...f, external_id: e.target.value })} /></Field>
        {needsSigning && <Field label={f.kind === 'slack' ? 'Signing secret reference' : 'Shared HMAC secret reference'} hint="Inbound calls are verified with this secret"><SecretRefInput value={f.signing_secret_ref} onChange={(signing_secret_ref) => setF({ ...f, signing_secret_ref })} /></Field>}
        <Field label={f.kind === 'slack' ? 'Bot token reference (xoxb-, recommended)' : f.kind === 'teams' ? 'Bot app password reference' : 'Integration user reference (user:password or token, optional)'}
          hint={f.kind === 'slack' ? 'Needed for the request form, approval cards and status updates' : f.kind === 'teams' ? 'Used to reply and to post approval cards' : 'Used to write status work notes back to the record'}>
          <SecretRefInput value={f.bot_token_ref} onChange={(bot_token_ref) => setF({ ...f, bot_token_ref })} />
        </Field>
        {f.kind === 'slack' && <Field label="Approvals channel id (optional)" hint="Approval cards are posted here; you can also send the subscribe command in a channel"><input className="input mono" placeholder="C0123456789" value={f.approvals_channel} onChange={(e) => setF({ ...f, approvals_channel: e.target.value.trim() })} /></Field>}
        {f.kind === 'teams' && <Field label="Microsoft Entra tenant id (optional)" hint="Only activities from this tenant are accepted"><input className="input mono" value={f.aad_tenant_id} onChange={(e) => setF({ ...f, aad_tenant_id: e.target.value.trim() })} /></Field>}
        <div className="row" style={{ gap: 16 }}>
          <label className="check small"><input type="checkbox" checked={f.allow_intake} onChange={(e) => setF({ ...f, allow_intake: e.target.checked })} />Accept intake requests</label>
          <label className="check small"><input type="checkbox" checked={f.allow_approvals} onChange={(e) => setF({ ...f, allow_approvals: e.target.checked })} />Accept approval decisions</label>
        </div>
        <button className="btn sm primary" style={{ alignSelf: 'flex-start' }} disabled={!valid} onClick={async () => {
          const settings: Record<string, string> = {};
          if (f.kind === 'slack' && f.approvals_channel) settings.approvals_channel = f.approvals_channel;
          if (f.kind === 'teams' && f.aad_tenant_id) settings.aad_tenant_id = f.aad_tenant_id;
          try {
            await post('/v1/admin/chat-apps', { kind: f.kind, name: f.name.trim(), external_id: f.external_id.trim() || null, signing_secret_ref: f.signing_secret_ref || null,
              bot_token_ref: f.bot_token_ref || null, settings, allow_intake: f.allow_intake, allow_approvals: f.allow_approvals });
            setF(empty); toast('App added. Copy its endpoints into the platform settings.'); list.reload();
          } catch (e) { toast((e as Error).message, true); }
        }}>Add app</button>
      </div>
      {disabling && (
        <Confirm danger title={`Disable ${disabling.name}`} confirmLabel="Disable app"
          body={<p>Requests and decisions from <strong>{disabling.name}</strong> will be refused. Existing requests stay in the queue.</p>}
          onClose={() => setDisabling(null)}
          onConfirm={async () => { try { await del(`/v1/admin/chat-apps/${disabling.app_id}`); toast('App disabled'); list.reload(); } catch (e) { toast((e as Error).message, true); } }} />
      )}
    </Card>
  );
}
