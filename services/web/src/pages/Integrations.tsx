import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Card, Confirm, Empty, ErrorBox, Field, Loading, Modal, Pill, SecretRefInput, Stat, StatusPill } from '../components/ui';
import { Page } from '../components/Layout';
import { del, patch, post } from '../lib/api';
import { ago, num, titleCase } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

export default function Integrations() {
  const [params] = useSearchParams();
  const focusConnector = params.get('connector') ?? '';
  const list = useApi<any>('/v1/connectors');
  const cat = useApi<any>('/v1/connectors/catalogue');
  const [adding, setAdding] = useState<any>(null);
  const [actScope, setActScope] = useState<any>(null);
  const [deleting, setDeleting] = useState<any>(null);
  const [catQ, setCatQ] = useState('');
  const [catCategory, setCatCategory] = useState('');
  const [catMaturity, setCatMaturity] = useState('');
  const { can } = useSession();
  const toast = useToast();
  const items = list.data?.items ?? [];

  const catItems: any[] = cat.data?.items ?? [];
  const categories = useMemo(() => Array.from(new Set(catItems.map((k) => k.category).filter(Boolean))).sort() as string[], [catItems]);
  const maturities = useMemo(() => Array.from(new Set(catItems.map((k) => k.maturity).filter(Boolean))).sort() as string[], [catItems]);
  const filteredCat = useMemo(() => {
    const q = catQ.trim().toLowerCase();
    return catItems.filter((k) => {
      if (catCategory && k.category !== catCategory) return false;
      if (catMaturity && k.maturity !== catMaturity) return false;
      if (q && !String(k.title ?? '').toLowerCase().includes(q) && !String(k.vendor ?? '').toLowerCase().includes(q) && !String(k.kind ?? '').toLowerCase().includes(q)) return false;
      return true;
    });
  }, [catItems, catQ, catCategory, catMaturity]);

  const run = async (c: any, fn: string) => {
    try {
      const r = fn === 'test' ? await post(`/v1/connectors/${c.connector_id}/test`) : await post(`/v1/connectors/${c.connector_id}/run`, { function: fn });
      toast(fn === 'test' ? (r.ok !== false ? 'Connection works' : `Test failed: ${r.detail ?? 'see connector status'}`) : `${titleCase(fn)} run queued`, fn === 'test' && r.ok === false);
      list.reload();
    } catch (e) { toast((e as Error).message, true); }
  };

  return (
    <Page title="Integrations" sub="Connectors that discover agents, pull cost and evidence, and act on source platforms">
      <ErrorBox error={list.error} onRetry={list.reload} />
      <div className="grid g4">
        <Stat label="Connectors" value={list.data ? num(items.length) : '—'} />
        <Stat label="Healthy" value={list.data ? num(items.filter((c: any) => c.status === 'healthy').length) : '—'} tone="pos" />
        <Stat label="Needing attention" value={list.data ? num(items.filter((c: any) => ['error', 'lagging'].includes(c.status)).length) : '—'} tone={items.some((c: any) => c.status === 'error') ? 'neg' : undefined} />
        <Stat label="Allowed to act" value={list.data ? num(items.filter((c: any) => c.act_enabled).length) : '—'} />
      </div>
      <Card flush title="Connected">
        {!list.data ? <div style={{ padding: 20 }}><Loading /></div> : items.length === 0 ? <Empty>No connectors yet. Add one from the catalogue below.</Empty> : (
          <div className="table-wrap"><table className="t"><thead><tr><th>Connector</th><th>Status</th><th>Last success</th><th>Act scope</th><th /></tr></thead>
            <tbody>{items.map((c: any) => {
              const fns: string[] = c.functions ?? [];
              return (
                <tr key={c.connector_id} style={c.connector_id === focusConnector ? { outline: '2px solid var(--info)', outlineOffset: -2 } : undefined}>
                  <td><strong>{c.name}</strong><div className="muted small">{c.kind} · v{c.pinned_version ?? c.version}{c.credential_ref ? ` · ${c.credential_ref.split('://')[0]} secret` : ''}</div>{c.last_error && <div className="small neg">{c.last_error}</div>}</td>
                  <td><StatusPill status={c.enabled ? c.status : 'disabled'} /></td>
                  <td className="small">{c.last_success_at ? ago(c.last_success_at) : 'Never'}</td>
                  <td>{c.act_enabled ? <Pill tone="warn">Can act</Pill> : <Pill>Read only</Pill>}</td>
                  <td className="right">{can('connectors:write') && <div className="row" style={{ justifyContent: 'flex-end' }}>
                    <button className="btn sm" onClick={() => run(c, 'test')}>Test</button>
                    {(fns.length === 0 || fns.includes('discover')) && <button className="btn sm" onClick={() => run(c, 'discover')}>Discover</button>}
                    {(fns.length === 0 || fns.includes('cost')) && <button className="btn sm" onClick={() => run(c, 'cost')}>Pull costs</button>}
                    {fns.includes('guardrails') && <button className="btn sm" onClick={() => run(c, 'guardrails')}>Import guardrails</button>}
                    <button className="btn sm ghost" onClick={async () => { await patch(`/v1/connectors/${c.connector_id}`, { enabled: !c.enabled }).catch((e) => toast(e.message, true)); list.reload(); }}>{c.enabled ? 'Disable' : 'Enable'}</button>
                    {can('connectors:act_scope') && <button className="btn sm ghost" onClick={() => setActScope(c)}>{c.act_enabled ? 'Remove act scope' : 'Allow acting'}</button>}
                    <button className="btn sm ghost" onClick={() => setDeleting(c)}>Delete</button>
                  </div>}</td>
                </tr>
              );
            })}</tbody></table></div>
        )}
      </Card>
      <Card title="Catalogue" actions={
        <div className="row" style={{ gap: 8 }}>
          <input className="input" style={{ width: 190 }} placeholder="Search catalogue…" value={catQ} onChange={(e) => setCatQ(e.target.value)} aria-label="Search connector catalogue" />
          <select className="input" style={{ width: 165 }} value={catCategory} onChange={(e) => setCatCategory(e.target.value)} aria-label="Category">
            <option value="">Category: All</option>
            {categories.map((c) => <option key={c} value={c}>{titleCase(c)}</option>)}
          </select>
          <select className="input" style={{ width: 145 }} value={catMaturity} onChange={(e) => setCatMaturity(e.target.value)} aria-label="Maturity">
            <option value="">Maturity: All</option>
            {maturities.map((m) => <option key={m} value={m}>{titleCase(m)}</option>)}
          </select>
          {(catQ || catCategory || catMaturity) && <button className="btn sm ghost" onClick={() => { setCatQ(''); setCatCategory(''); setCatMaturity(''); }}>Clear</button>}
        </div>
      }>
        {!cat.data ? <Loading /> : filteredCat.length === 0 ? <Empty>No connectors match these filters.</Empty> : (
          <div className="grid g3">{filteredCat.map((k: any) => (
            <div key={k.kind} className="card stack" style={{ background: 'var(--sf)' }}>
              <div className="row"><strong className="grow">{k.title}</strong><StatusPill status={k.maturity} label={titleCase(k.maturity)} /></div>
              <span className="muted small">{k.vendor} · {titleCase(k.category)}</span>
              <div className="row small">{k.functions.map((f: string) => <Pill key={f} dot={false}>{f}</Pill>)}</div>
              {k.maturity === 'planned' ? <span className="muted small">On the roadmap; not installable yet</span> : can('connectors:write') && <button className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={() => setAdding(k)}>Add</button>}
            </div>
          ))}</div>
        )}
      </Card>
      {adding && <AddConnector kind={adding} onClose={() => setAdding(null)} onDone={() => { setAdding(null); list.reload(); }} />}
      {actScope && <ActScope c={actScope} onClose={() => setActScope(null)} onDone={() => { setActScope(null); list.reload(); }} />}
      {deleting && (
        <Confirm
          danger
          title={`Delete connector ${deleting.name}`}
          confirmLabel="Delete connector"
          body={<p>Removing <strong>{deleting.name}</strong> stops scheduled discovery, cost syncs, and platform actions for this integration.</p>}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            try { await del(`/v1/connectors/${deleting.connector_id}`); toast('Connector deleted'); list.reload(); }
            catch (e) { toast((e as Error).message, true); }
          }}
        />
      )}
    </Page>
  );
}

function AddConnector({ kind, onClose, onDone }: { kind: any; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(kind.title.split(' ')[0]);
  const [config, setConfig] = useState<Record<string, string>>({});
  const [cred, setCred] = useState('');
  const toast = useToast();
  const missing = (kind.config_fields ?? []).some((f: any) => f.required && !config[f.key]);
  const credOk = !cred || /^(env|file|vault|azurekv|awssm|gcpsm):\/\/.+$/.test(cred);
  return (
    <Modal title={`Add ${kind.title}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={missing || !credOk || name.trim().length < 2} onClick={async () => {
      try { await post('/v1/connectors', { kind: kind.kind, name: name.trim(), config, credential_ref: cred || undefined }); toast('Connector added; run a test to check it'); onDone(); } catch (e) { toast((e as Error).message, true); }
    }}>Add connector</button></>}>
      <Field label="Name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
      {(kind.config_fields ?? []).map((f: any) => <Field key={f.key} label={`${f.label}${f.required ? '' : ' (optional)'}`} hint={f.example}><input className="input" value={config[f.key] ?? ''} onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })} /></Field>)}
      <Field label="Credential reference" hint="Select your secret store and enter the secret path. Raw secrets are never stored here.">
        <SecretRefInput value={cred} onChange={setCred} />
      </Field>
      {!credOk && <span className="small neg">Use a vault, cloud secret manager, env:// or file:// reference.</span>}
      <div className="small muted">Read scopes: {(kind.scopes?.read ?? []).join(', ') || 'none'}</div>
    </Modal>
  );
}

function ActScope({ c, onClose, onDone }: { c: any; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const toast = useToast();
  const enable = !c.act_enabled;
  return (
    <Modal title={enable ? `Allow ${c.name} to act` : `Remove act scope from ${c.name}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className={`btn ${enable ? 'danger' : 'primary'}`} disabled={reason.length < 5} onClick={async () => {
      try { await post(`/v1/connectors/${c.connector_id}/act-scope`, { enabled: enable, reason }); toast(enable ? 'Act scope granted' : 'Act scope removed'); onDone(); } catch (e) { toast((e as Error).message, true); }
    }}>{enable ? 'Allow acting' : 'Remove'}</button></>}>
      {enable && <p className="small">The connector will be able to pause, restrict and retire agents on the source platform when a change action is approved. Grant the write scopes in the source platform too.</p>}
      <Field label="Reason (audited)"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} autoFocus /></Field>
    </Modal>
  );
}
