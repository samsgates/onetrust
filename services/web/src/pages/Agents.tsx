import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { RegisterAgent } from '../components/AgentForm';
import { Page } from '../components/Layout';
import { Card, Combobox, Empty, ErrorBox, Field, Loading, Modal, Pill, StatusPill, type SelectOption } from '../components/ui';
import { download, get, post, qs } from '../lib/api';
import { CATEGORY_LABELS, categoryLabel, money, PLATFORM_LABELS, platformLabel } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi, useDebouncedValue } from '../lib/useApi';

const STATES = ['Discovered', 'Intake', 'Registered', 'Approved', 'Active', 'Restricted', 'Paused', 'Retiring', 'Retired'];
const EMPTY_FILTERS = { platform: '', category: '', bu_id: '', tier: '', state: '', contract: '', depth: '', q: '' };

export default function Agents() {
  const nav = useNavigate();
  const toast = useToast();
  const { can } = useSession();
  const summary = useApi<any>('/v1/agents/summary');
  const bus = useApi<any>('/v1/business-units');
  const [f, setF] = useState(EMPTY_FILTERS);
  const debouncedQ = useDebouncedValue(f.q, 250);
  const filter = useMemo(() => {
    const parts: string[] = [];
    if (f.platform) parts.push(`platform eq '${f.platform}'`);
    if (f.category) parts.push(`category eq '${f.category}'`);
    if (f.bu_id) parts.push(`bu_id eq '${f.bu_id}'`);
    if (f.tier === 'le2') parts.push('risk_tier le 2');
    else if (f.tier) parts.push(`risk_tier eq ${f.tier}`);
    if (f.state) parts.push(`state eq '${f.state}'`);
    if (f.contract) parts.push(`has_contract eq ${f.contract}`);
    if (f.depth) parts.push(`integration_depth eq '${f.depth}'`);
    return parts.join(' and ');
  }, [f.platform, f.category, f.bu_id, f.tier, f.state, f.contract, f.depth]);
  const [cursor, setCursor] = useState<string | null>(null);
  const list = useApi<any>(`/v1/agents${qs({ filter, q: debouncedQ, limit: 50, cursor })}`);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [register, setRegister] = useState(false);
  const [bulk, setBulk] = useState<null | 'assign_owner' | 'add_to_wave' | 'apply_policy_set'>(null);
  const s = summary.data;
  const items: any[] = list.data?.items ?? [];
  const hasFilters = Object.values(f).some(Boolean);
  const allVisibleSelected = items.length > 0 && items.every((a) => selected.has(a.agent_id));

  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLSelectElement | HTMLInputElement>) => { setCursor(null); setF({ ...f, [k]: e.target.value }); };
  const toggle = (id: string) => setSelected((x) => { const n = new Set(x); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const toggleAllVisible = () => setSelected((x) => {
    const n = new Set(x);
    if (allVisibleSelected) items.forEach((a) => n.delete(a.agent_id));
    else items.forEach((a) => n.add(a.agent_id));
    return n;
  });
  const runBulk = async (action: string, extra: Record<string, unknown> = {}) => {
    try {
      const r = await post('/v1/agents/bulk', { agent_ids: [...selected], action, ...extra });
      toast(`${r.updated ?? selected.size} agents updated`);
      setSelected(new Set()); setBulk(null); list.reload();
    } catch (e) { toast((e as Error).message, true); }
  };

  return (
    <Page title="Agents" sub="Every agent across platforms, with owner, risk and value"
      actions={<>
        <button className="btn" onClick={() => download(`/v1/agents/export${qs({ filter })}`, 'agents.csv').catch((e) => toast(e.message, true))}>Export CSV</button>
        {can('agents:write') && <button className="btn primary" onClick={() => setRegister(true)}>Register agent</button>}
      </>}>
      <div className="grid g5">
        {[['Active', s?.by_state?.Active], ['Approved, not live', s?.by_state?.Approved], ['In intake', (s?.by_state?.Intake ?? 0) + (s?.by_state?.Registered ?? 0)], ['Discovered, unregistered', s?.by_state?.Discovered], ['Retired this quarter', s?.retired_this_quarter]].map(([l, v]) => (
          <div key={l as string} className="card stack" style={{ gap: 4 }}><span className="stat-label">{l}</span><span className="stat-value">{v === undefined ? '—' : Number(v).toLocaleString()}</span></div>
        ))}
      </div>
      <Card flush>
        <div className="row" style={{ padding: 16, gap: 10 }}>
          <input className="input" style={{ maxWidth: 220 }} placeholder="Search by name or slug…" value={f.q} onChange={set('q')} aria-label="Filter by name" />
          <select className="input" style={{ width: 160 }} value={f.bu_id} onChange={set('bu_id')} aria-label="Business unit">
            <option value="">Unit: All</option>
            {(bus.data?.items ?? []).map((b: any) => <option key={b.bu_id} value={b.bu_id}>{b.name}</option>)}
          </select>
          <select className="input" style={{ width: 160 }} value={f.platform} onChange={set('platform')} aria-label="Platform"><option value="">Platform: All</option>{Object.entries(PLATFORM_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          <select className="input" style={{ width: 155 }} value={f.category} onChange={set('category')} aria-label="Category"><option value="">Category: All</option>{Object.entries(CATEGORY_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          <select className="input" style={{ width: 150 }} value={f.tier} onChange={set('tier')} aria-label="Risk tier">
            <option value="">Risk: Any tier</option>
            <option value="1">Tier 1 · Critical</option>
            <option value="le2">Tier 1 &amp; 2</option>
            <option value="2">Tier 2 · High</option>
            <option value="3">Tier 3 · Standard</option>
            <option value="4">Tier 4 · Low</option>
          </select>
          <select className="input" style={{ width: 145 }} value={f.state} onChange={set('state')} aria-label="State"><option value="">State: Any</option>{STATES.map((x) => <option key={x}>{x}</option>)}</select>
          <select className="input" style={{ width: 150 }} value={f.contract} onChange={set('contract')} aria-label="Contract"><option value="">Contract: Any</option><option value="true">Has contract</option><option value="false">No contract</option></select>
          <select className="input" style={{ width: 130 }} value={f.depth} onChange={set('depth')} aria-label="Integration depth"><option value="">Depth: Any</option>{['D0', 'D1', 'D2', 'D3', 'D4'].map((d) => <option key={d}>{d}</option>)}</select>
          {hasFilters && <button className="btn sm ghost" onClick={() => { setCursor(null); setF(EMPTY_FILTERS); }}>Clear filters</button>}
        </div>
        {selected.size > 0 && (
          <div className="row" style={{ padding: '0 16px 16px' }}>
            <strong>{selected.size} selected</strong>
            <button className="btn sm" onClick={() => setBulk('assign_owner')}>Assign owner</button>
            <button className="btn sm" onClick={() => setBulk('add_to_wave')}>Add to wave</button>
            <button className="btn sm" onClick={() => setBulk('apply_policy_set')}>Apply policy bundle</button>
            <button className="btn sm" onClick={() => runBulk('start_recertification')}>Start recertification</button>
            <button className="btn sm ghost" onClick={() => setSelected(new Set())}>Clear</button>
          </div>
        )}
        <ErrorBox error={list.error} onRetry={list.reload} />
        {list.loading && !list.data ? <div style={{ padding: 20 }}><Loading /></div> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr>
                <th style={{ width: 36 }}><input type="checkbox" aria-label="Select all visible agents" checked={allVisibleSelected} onChange={toggleAllVisible} disabled={items.length === 0} /></th>
                <th>Agent</th><th>Platform</th><th>Category</th><th>Owner</th><th>Risk</th><th>State</th><th className="right">Net value / month</th><th>Status</th>
              </tr></thead>
              <tbody>
                {items.length === 0 && <tr><td colSpan={9}><Empty>No agents match these filters.</Empty></td></tr>}
                {items.map((a: any) => (
                  <tr key={a.agent_id} className="clickable" onClick={() => nav(`/agents/${a.agent_id}`)}>
                    <td onClick={(e) => e.stopPropagation()}><input type="checkbox" aria-label={`Select ${a.name}`} checked={selected.has(a.agent_id)} onChange={() => toggle(a.agent_id)} /></td>
                    <td><strong>{a.name}</strong>{a.member_count > 0 && <> <Pill>Orchestrates {a.member_count}</Pill></>}<div className="muted small">{a.bu_name ?? 'No business unit'}{(a.member_of ?? []).length > 0 ? ` · member of ${a.member_of.join(', ')}` : ''}</div></td>
                    <td>{platformLabel(a.platform)}</td>
                    <td>{categoryLabel(a.category)}</td>
                    <td>{a.owner_name ?? <span className="warn">Unassigned</span>}{a.owner_status && a.owner_status !== 'active' ? <div className="small neg">Owner {a.owner_status}</div> : null}</td>
                    <td>Tier {a.risk_tier}</td>
                    <td><StatusPill status={a.lifecycle_state} /></td>
                    <td className={`right num ${a.net_value < 0 ? 'neg' : ''}`}>{a.net_value === null ? '—' : money(a.net_value)}</td>
                    <td><StatusPill status={a.status} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {list.data?.next_cursor && <div className="row" style={{ padding: 16, justifyContent: 'center' }}><button className="btn sm" onClick={() => setCursor(list.data.next_cursor)}>Next page</button></div>}
      </Card>
      {register && <RegisterAgent onClose={() => setRegister(false)} onDone={(a) => { setRegister(false); nav(`/agents/${a.agent_id}`); }} />}
      {bulk && <BulkDialog action={bulk} onClose={() => setBulk(null)} onApply={runBulk} />}
    </Page>
  );
}

function BulkDialog({ action, onClose, onApply }: { action: 'assign_owner' | 'add_to_wave' | 'apply_policy_set'; onClose: () => void; onApply: (a: string, extra: Record<string, unknown>) => void }) {
  const [v, setV] = useState('');
  const [opts, setOpts] = useState<SelectOption[] | null>(null);
  useEffect(() => {
    let active = true;
    setOpts(null);
    const path = action === 'assign_owner' ? '/v1/people?limit=200' : action === 'add_to_wave' ? '/v1/waves' : '/v1/policy-sets';
    get<any>(path)
      .then((d) => {
        if (!active) return;
        setOpts((d.items ?? []).map((x: any) =>
          action === 'assign_owner' ? { value: x.person_id, label: x.display_name, hint: x.email || undefined }
          : action === 'add_to_wave' ? { value: x.wave_id, label: x.name, hint: x.status || undefined }
          : { value: x.key, label: x.name ?? x.key, hint: x.key }
        ));
      })
      .catch(() => { if (active) setOpts([]); });
    return () => { active = false; };
  }, [action]);
  const label = action === 'assign_owner' ? 'Owner' : action === 'add_to_wave' ? 'Wave' : 'Policy bundle';
  const key = action === 'assign_owner' ? 'owner_id' : action === 'add_to_wave' ? 'wave_id' : 'policy_set';
  return (
    <Modal title={label === 'Owner' ? 'Assign owner' : label === 'Wave' ? 'Add to wave' : 'Apply policy bundle'} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!v} onClick={() => onApply(action, { [key]: v })}>Apply</button></>}>
      <Field label={label}>
        {opts === null ? <Loading rows={1} /> : (
          <Combobox value={v} onChange={setV} options={opts} placeholder={`Search ${label.toLowerCase()}…`} ariaLabel={label} />
        )}
      </Field>
    </Modal>
  );
}
