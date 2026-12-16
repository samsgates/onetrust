import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Page } from '../components/Layout';
import { Card, Chips, Empty, ErrorBox, Loading, Modal, Pill, Stat, Tabs } from '../components/ui';
import { post, qs } from '../lib/api';
import { ago, dateTime, num, pct } from '../lib/format';
import { findingUses, findingWhere, groupSignals, maskedKey, SECRET_STATUS_LABELS } from '../lib/shadow';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

type Tab = 'findings' | 'keys';
type Source = '' | 'code' | 'cloud';

export default function ShadowAi() {
  const { can } = useSession();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('findings');
  const [source, setSource] = useState<Source>('');
  const [keyStatus, setKeyStatus] = useState('open');
  const [detail, setDetail] = useState<any>(null);
  const [busy, setBusy] = useState('');
  const summary = useApi<any>('/v1/discovery/shadow/summary');
  const queue = useApi<any>(`/v1/discovery/review${qs({ source: source || 'shadow' })}`, [source]);
  const keys = useApi<any>(tab === 'keys' ? `/v1/discovery/shadow/secrets${qs({ status: keyStatus })}` : null, [tab, keyStatus]);
  const s = summary.data;
  const byKind = (src: string) => (s?.findings ?? []).filter((f: any) => f.source === src).reduce((t: number, f: any) => t + f.n, 0);

  const scan = async () => {
    try {
      const r = await post('/v1/discovery/runs', { scope: 'shadow' });
      toast(r.connector_ids?.length ? `Scanning with ${r.connector_ids.length} scanner${r.connector_ids.length === 1 ? '' : 's'}. Findings appear here when it finishes.` : 'No scanner is set up yet. Add one under Integrations.', !r.connector_ids?.length);
    } catch (e) { toast((e as Error).message, true); }
  };
  const decide = async (m: any, decision: 'new' | 'accept' | 'reject') => {
    setBusy(m.match_id);
    try {
      await post(`/v1/discovery/review/${m.match_id}`, { decision });
      toast(decision === 'new' ? `${m.payload.name} registered as a discovered agent, with an intake item for its owner` : decision === 'accept' ? `Linked to ${m.candidate_name}` : 'Dismissed. It will not be raised again.');
      setDetail(null);
      queue.reload(); summary.reload();
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(''); }
  };
  const setKey = async (k: any, status: string) => {
    setBusy(k.secret_id);
    try {
      await post(`/v1/discovery/shadow/secrets/${k.secret_id}`, { status });
      toast(status === 'open' ? 'Reopened' : `Marked ${SECRET_STATUS_LABELS[status].toLowerCase()}`);
      keys.reload(); summary.reload();
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(''); }
  };

  const noScanners = s && (s.scanners ?? []).length === 0;
  return (
    <Page title="Shadow AI" sub="AI in code repositories and cloud accounts that nobody registered, and AI keys left where they should not be"
      actions={<>
        {can('connectors:write') && <Link className="btn" to="/integrations">Add a scanner</Link>}
        {can('discovery:run') && <button className="btn primary" onClick={scan}>Scan now</button>}
      </>}>
      <ErrorBox error={summary.error} onRetry={summary.reload} />
      {noScanners && <div className="banner warn">No scanner is set up. Connect GitHub, GitLab, AWS, Azure or Google Cloud under <Link to="/integrations">Integrations</Link> to start finding unregistered AI.</div>}
      <div className="grid g5">
        <Stat label="Unregistered, to review" value={s ? num(s.open_findings) : '—'} tone={s?.open_findings ? 'warn' : undefined} />
        <Stat label="In code" value={s ? num(byKind('code')) : '—'} />
        <Stat label="In cloud accounts" value={s ? num(byKind('cloud')) : '—'} />
        <Stat label="Exposed AI keys" value={s ? num(s.exposed_keys) : '—'} tone={s?.exposed_keys ? 'neg' : undefined} note={s?.open_secrets > s?.exposed_keys ? `in ${num(s.open_secrets)} places` : undefined} />
        <Stat label="Registered from discovery" value={s ? num(s.registered_from_shadow) : '—'} tone={s?.registered_from_shadow ? 'pos' : undefined} />
      </div>
      <Tabs tabs={[{ key: 'findings', label: `Findings${s?.open_findings ? ` (${s.open_findings})` : ''}` }, { key: 'keys', label: `Exposed keys${s?.open_secrets ? ` (${s.open_secrets})` : ''}` }]} value={tab} onChange={setTab} />

      {tab === 'findings' && (
        <Card flush title="Unregistered AI waiting for a decision" actions={<Chips value={source} onChange={setSource} options={[{ key: '', label: 'All' }, { key: 'code', label: 'Code' }, { key: 'cloud', label: 'Cloud' }]} />}>
          <p className="muted small" style={{ padding: '0 16px' }}>Register a finding to add it to the registry as a discovered agent with an intake item, link it to an agent that is already registered, or dismiss it if it is not an agent.</p>
          <ErrorBox error={queue.error} onRetry={queue.reload} />
          {!queue.data ? <div style={{ padding: 20 }}><Loading /></div> : queue.data.items.length === 0 ? <Empty>Nothing to review. Every AI use the scanners found is registered or dismissed.</Empty> : (
            <div className="table-wrap"><table className="t">
              <thead><tr><th>Finding</th><th>Where</th><th>Uses</th><th className="right">Exposed keys</th><th>Looks like</th><th>Found</th><th /></tr></thead>
              <tbody>{queue.data.items.map((m: any) => {
                const sh = m.payload?.shadow;
                return (
                  <tr key={m.match_id} className="clickable" onClick={() => setDetail(m)}>
                    <td><strong>{m.payload?.name}</strong><div className="muted small mono">{sh?.location}</div></td>
                    <td className="small">{findingWhere(m)}{m.payload?.environment ? <div className="muted">{m.payload.environment}</div> : null}</td>
                    <td className="small">{findingUses(sh?.summary)}{sh?.summary?.models?.length ? <div className="muted mono">{sh.summary.models.slice(0, 3).join(', ')}</div> : null}</td>
                    <td className="right num">{sh?.summary?.secret_count ? <span className="neg">{sh.summary.secret_count}</span> : '—'}</td>
                    <td className="small">{m.candidate_name ? <>{m.candidate_name} <span className="muted">({pct(Number(m.confidence))})</span></> : <span className="muted">No registered agent</span>}</td>
                    <td className="small">{ago(m.created_at)}</td>
                    <td className="right" onClick={(e) => e.stopPropagation()}>{can('discovery:resolve') && <div className="row" style={{ justifyContent: 'flex-end' }}>
                      {m.candidate_agent_id && <button className="btn sm" disabled={busy === m.match_id} onClick={() => decide(m, 'accept')}>Link</button>}
                      <button className="btn sm primary" disabled={busy === m.match_id} onClick={() => decide(m, 'new')}>Register</button>
                      <button className="btn sm ghost" disabled={busy === m.match_id} onClick={() => decide(m, 'reject')}>Dismiss</button>
                    </div>}</td>
                  </tr>
                );
              })}</tbody>
            </table></div>
          )}
        </Card>
      )}

      {tab === 'keys' && (
        <Card flush title="AI keys found in code and cloud settings" actions={<Chips value={keyStatus} onChange={setKeyStatus} options={[{ key: 'open', label: 'Open' }, { key: 'revoked', label: 'Revoked' }, { key: 'false_positive', label: 'False positive' }, { key: 'accepted_risk', label: 'Risk accepted' }, { key: 'all', label: 'All' }]} />}>
          <p className="muted small" style={{ padding: '0 16px' }}>Only a fingerprint and the last four characters are kept. Revoke the key with its provider, move it to a secret store, then mark it revoked here.</p>
          <ErrorBox error={keys.error} onRetry={keys.reload} />
          {!keys.data ? <div style={{ padding: 20 }}><Loading /></div> : keys.data.items.length === 0 ? <Empty>No keys in this state.</Empty> : (
            <div className="table-wrap"><table className="t">
              <thead><tr><th>Key</th><th>Found in</th><th>Where exactly</th><th>First seen</th><th>Last seen</th><th>Status</th><th /></tr></thead>
              <tbody>{keys.data.items.map((k: any) => (
                <tr key={k.secret_id}>
                  <td><strong>{k.label}</strong><div className="muted small mono">{maskedKey(k)} · {k.fingerprint}</div></td>
                  <td className="small">{k.url ? <a href={k.url} target="_blank" rel="noreferrer noopener">{k.resource_name ?? k.platform_agent_id}</a> : (k.resource_name ?? k.platform_agent_id)}</td>
                  <td className="small mono">{k.location}{k.line ? `:${k.line}` : ''}</td>
                  <td className="small">{dateTime(k.first_seen_at)}</td>
                  <td className="small">{ago(k.last_seen_at)}</td>
                  <td><Pill tone={k.status === 'open' ? 'neg' : k.status === 'revoked' ? 'pos' : undefined}>{SECRET_STATUS_LABELS[k.status] ?? k.status}</Pill></td>
                  <td className="right">{can('discovery:resolve') && <div className="row" style={{ justifyContent: 'flex-end' }}>
                    {k.status === 'open' ? <>
                      <button className="btn sm primary" disabled={busy === k.secret_id} onClick={() => setKey(k, 'revoked')}>Revoked</button>
                      <button className="btn sm ghost" disabled={busy === k.secret_id} onClick={() => setKey(k, 'false_positive')}>Not a key</button>
                      <button className="btn sm ghost" disabled={busy === k.secret_id} onClick={() => setKey(k, 'accepted_risk')}>Accept risk</button>
                    </> : <button className="btn sm ghost" disabled={busy === k.secret_id} onClick={() => setKey(k, 'open')}>Reopen</button>}
                  </div>}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
        </Card>
      )}

      {detail && <FindingDetail m={detail} busy={busy === detail.match_id} canResolve={can('discovery:resolve')} onClose={() => setDetail(null)} onDecide={(d) => decide(detail, d)} />}
    </Page>
  );
}

function FindingDetail({ m, busy, canResolve, onClose, onDecide }: { m: any; busy: boolean; canResolve: boolean; onClose: () => void; onDecide: (d: 'new' | 'accept' | 'reject') => void }) {
  const sh = m.payload?.shadow ?? {};
  return (
    <Modal wide title={m.payload?.name ?? 'Finding'} onClose={onClose} footer={canResolve && <>
      <button className="btn ghost" disabled={busy} onClick={() => onDecide('reject')}>Dismiss</button>
      {m.candidate_agent_id && <button className="btn" disabled={busy} onClick={() => onDecide('accept')}>Link to {m.candidate_name}</button>}
      <button className="btn primary" disabled={busy} onClick={() => onDecide('new')}>Register</button>
    </>}>
      <div className="stack">
        <p>{m.payload?.description}</p>
        <div className="small muted">{findingWhere(m)} · <span className="mono">{sh.location}</span>{sh.url && <> · <a href={sh.url} target="_blank" rel="noreferrer noopener">Open</a></>}</div>
        {(sh.secrets ?? []).length > 0 && <div className="banner neg">
          <strong>{sh.secrets.length} exposed key{sh.secrets.length === 1 ? '' : 's'}</strong>
          <ul className="small" style={{ margin: '6px 0 0' }}>{sh.secrets.map((x: any) => <li key={x.fingerprint + x.location}>{x.label}, <span className="mono">{maskedKey(x)}</span> in <span className="mono">{x.location}{x.line ? `:${x.line}` : ''}</span></li>)}</ul>
        </div>}
        {groupSignals(sh.signals).map((g) => (
          <div key={g.group}>
            <div className="stat-label">{g.group}</div>
            <ul className="small" style={{ margin: '4px 0 0' }}>{g.items.slice(0, 12).map((x, i) => <li key={i}><span className="mono">{x.value}</span>{x.provider ? ` (${x.provider})` : ''} <span className="muted mono">{x.location}</span></li>)}{g.items.length > 12 && <li className="muted">and {g.items.length - 12} more</li>}</ul>
          </div>
        ))}
      </div>
    </Modal>
  );
}
