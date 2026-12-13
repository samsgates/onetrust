import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Page } from '../components/Layout';
import { Card, Confirm, Empty, ErrorBox, Field, Loading, Modal, StatusPill } from '../components/ui';
import { post } from '../lib/api';
import { date, money, platformLabel } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

export default function Contracts() {
  const c = useApi<any>('/v1/contracts');
  const nav = useNavigate();
  const toast = useToast();
  const { can } = useSession();
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [method, setMethod] = useState('');
  const [submitting, setSubmitting] = useState<any>(null);
  const [closing, setClosing] = useState<any>(null);

  const items: any[] = c.data?.items ?? [];
  const filtered = useMemo(() => {
    const query = q.trim().toLowerCase();
    return items.filter((x) => {
      if (status && x.status !== status) return false;
      if (method && x.attribution_method !== method) return false;
      if (query && !String(x.agent_name ?? '').toLowerCase().includes(query) && !String(x.outcome_statement ?? '').toLowerCase().includes(query)) return false;
      return true;
    });
  }, [items, q, status, method]);
  const hasFilters = Boolean(q || status || method);

  return (
    <Page title="Intent contracts" sub="What each agent must deliver, how it is measured and what it may cost" actions={can('contracts:write') && <Link className="btn primary" to="/contracts/new">New contract</Link>}>
      <ErrorBox error={c.error} onRetry={c.reload} />
      <Card flush>
        <div className="row" style={{ padding: '12px 16px', gap: 10, borderBottom: '1px solid var(--bd)' }}>
          <input className="input" style={{ maxWidth: 240 }} placeholder="Search agent or outcome…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search contracts" />
          <select className="input" style={{ width: 155 }} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
            <option value="">Status: All</option>
            <option value="draft">Draft</option>
            <option value="in_review">In review</option>
            <option value="approved">Approved</option>
            <option value="rejected">Rejected</option>
            <option value="closed">Closed</option>
            <option value="superseded">Superseded</option>
          </select>
          <select className="input" style={{ width: 170 }} value={method} onChange={(e) => setMethod(e.target.value)} aria-label="Attribution method">
            <option value="">Attribution: All</option>
            <option value="direct">Direct link</option>
            <option value="holdout">Holdout group</option>
            <option value="baseline">Before and after</option>
            <option value="modelled">Modelled</option>
          </select>
          {hasFilters && <button className="btn sm ghost" onClick={() => { setQ(''); setStatus(''); setMethod(''); }}>Clear</button>}
        </div>
        {!c.data ? <div style={{ padding: 20 }}><Loading /></div> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Agent</th><th>Outcome</th><th>Version</th><th>Status</th><th className="right">Target net / month</th><th className="right">Cost cap</th><th>Attribution</th><th>Approved</th>{can('contracts:write') && <th />}</tr></thead>
              <tbody>
                {filtered.length === 0 && <tr><td colSpan={can('contracts:write') ? 9 : 8}><Empty>No contracts match these filters.</Empty></td></tr>}
                {filtered.map((x: any) => (
                  <tr key={x.contract_id} className="clickable" onClick={() => nav(`/agents/${x.agent_id}/ledger`)}>
                    <td><strong>{x.agent_name}</strong><div className="muted small">{platformLabel(x.platform)} · {x.business_unit ?? '—'}</div></td>
                    <td className="small" style={{ maxWidth: 360 }}>{x.outcome_statement}</td>
                    <td>v{x.version}</td>
                    <td><StatusPill status={x.status} /></td>
                    <td className="right num">{money(Number(x.target_net_value_monthly), x.currency)}</td>
                    <td className="right num">{x.cost_cap_monthly ? money(Number(x.cost_cap_monthly), x.currency) : '—'}</td>
                    <td>{x.attribution_method}</td>
                    <td>{date(x.approved_at)}</td>
                    {can('contracts:write') && (
                      <td className="right" onClick={(e) => e.stopPropagation()}>
                        <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                          {(x.status === 'draft' || x.status === 'rejected') && (
                            <button className="btn sm primary" onClick={() => setSubmitting(x)}>Submit</button>
                          )}
                          {['draft', 'in_review', 'approved'].includes(x.status) && (
                            <button className="btn sm ghost" onClick={() => setClosing(x)}>Close</button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {submitting && (
        <Confirm
          title={`Submit contract v${submitting.version} for ${submitting.agent_name}`}
          confirmLabel="Send for approval"
          body={<p>This sends the contract to the business owner and FinOps approver in parallel.</p>}
          onClose={() => setSubmitting(null)}
          onConfirm={async () => {
            try { await post(`/v1/contracts/${submitting.contract_id}/submit`); toast('Submitted for approval'); c.reload(); }
            catch (e) { toast((e as Error).message, true); }
          }}
        />
      )}
      {closing && <CloseContractDialog contract={closing} onClose={() => setClosing(null)} onDone={() => { setClosing(null); c.reload(); }} />}
    </Page>
  );
}

function CloseContractDialog({ contract, onClose, onDone }: { contract: any; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={`Close contract v${contract.version} for ${contract.agent_name}`} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn danger" disabled={busy || reason.trim().length < 3} onClick={async () => {
        setBusy(true);
        try { await post(`/v1/contracts/${contract.contract_id}/close`, { reason: reason.trim() }); toast('Contract closed'); onDone(); }
        catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
      }}>{busy ? 'Closing…' : 'Close contract'}</button>
    </>}>
      <p className="muted small">Closing this contract ends active value tracking against its target until a new version is approved.</p>
      <Field label="Reason (recorded in the audit log)"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Agent retired or replaced by v2" autoFocus /></Field>
    </Modal>
  );
}
