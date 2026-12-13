import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Card, Chips, Empty, ErrorBox, Field, Loading, Modal, StatusPill } from '../components/ui';
import { Page } from '../components/Layout';
import { post } from '../lib/api';
import { ago, dateTime, titleCase } from '../lib/format';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

const KINDS = ['', 'approval', 'breach', 'finding', 'policy', 'recertify', 'connector', 'change', 'system'];

/** Internal links only: notification links are relative paths written by the platform. */
const safeLink = (l: string | null | undefined) => (l && l.startsWith('/') && !l.startsWith('//') ? l : null);

function approvalLink(a: any): { to: string; label: string } | null {
  if (a.subject_type === 'mcp_server' && a.subject_id) return { to: `/mcp/${a.subject_id}`, label: 'Open MCP server' };
  if (a.subject_type === 'contract') return { to: a.agent_id ? `/agents/${a.agent_id}?tab=value` : '/contracts', label: 'Open contract' };
  if (a.subject_type === 'policy_activation') return { to: '/policies', label: 'Open policies' };
  if (a.subject_type === 'intake_item' && a.subject_id) return { to: `/intake?item=${a.subject_id}`, label: 'Open intake item' };
  if (a.agent_id) return { to: `/agents/${a.agent_id}`, label: 'Open agent' };
  return null;
}

export default function Inbox() {
  const [kind, setKind] = useState('');
  const [unread, setUnread] = useState(false);
  const [q, setQ] = useState('');
  const [readIds, setReadIds] = useState<Set<string>>(new Set());
  const inbox = useApi<any>(`/v1/inbox?limit=100${kind ? `&kind=${kind}` : ''}${unread ? '&unread=true' : ''}`, [kind, unread]);
  const [deciding, setDeciding] = useState<{ a: any; decision: 'approved' | 'rejected' } | null>(null);
  const toast = useToast();
  const approvals = inbox.data?.approvals ?? [];
  const items = useMemo(() => {
    const query = q.trim().toLowerCase();
    return (inbox.data?.items ?? []).filter((n: any) =>
      !query || String(n.title ?? '').toLowerCase().includes(query) || String(n.body ?? '').toLowerCase().includes(query)
    );
  }, [inbox.data, q]);
  const markAll = async () => { try { await post('/v1/inbox/read', { all: true }); inbox.reload(); window.dispatchEvent(new Event('inbox-changed')); } catch (e) { toast((e as Error).message, true); } };
  return (
    <Page title="Inbox" sub="Approvals waiting for you and notifications for your roles" actions={<button className="btn" onClick={markAll}>Mark all read</button>}>
      <ErrorBox error={inbox.error} onRetry={inbox.reload} />
      <Card flush title={`Waiting for your decision (${approvals.length})`}>
        {!inbox.data ? <div style={{ padding: 20 }}><Loading /></div> : approvals.length === 0 ? <Empty>Nothing waiting for you.</Empty> : (
          <div className="list">{approvals.map((a: any) => {
            const target = approvalLink(a);
            return (
              <div key={a.step_id} className="list-row">
                <div className="grow"><strong>{a.title}</strong>
                  <div className="muted small">{titleCase(a.subject_type ?? 'request')} · raised {ago(a.created_at)}{a.step_due_at ? ` · due ${dateTime(a.step_due_at)}` : ''}</div>
                  {(a.context?.reason || a.context?.summary) && <div className="small">{a.context.reason ?? a.context.summary}</div>}
                  {target && <Link className="small" to={target.to}>{target.label}</Link>}
                </div>
                <button className="btn sm" onClick={() => setDeciding({ a, decision: 'rejected' })}>Reject</button>
                <button className="btn sm primary" onClick={() => setDeciding({ a, decision: 'approved' })}>Approve</button>
              </div>
            );
          })}</div>
        )}
      </Card>
      <Card flush title="Notifications" actions={<div className="row" style={{ gap: 10 }}>
        <input className="input" style={{ width: 190 }} placeholder="Search notifications…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search notifications" />
        <Chips value={kind} onChange={setKind} options={KINDS.map((k) => ({ key: k, label: k ? titleCase(k) : 'All' }))} />
        <label className="check small"><input type="checkbox" checked={unread} onChange={(e) => setUnread(e.target.checked)} />Unread</label>
      </div>}>
        {!inbox.data ? <div style={{ padding: 20 }}><Loading /></div> : items.length === 0 ? <Empty>No notifications.</Empty> : (
          <div className="list">{items.map((n: any) => {
            const isRead = !!n.read_at || readIds.has(n.notification_id);
            const link = safeLink(n.link);
            const body = <><div className="grow"><strong style={{ fontWeight: isRead ? 500 : 700 }}>{n.title}</strong>{n.body && <div className="muted small">{n.body}</div>}</div><StatusPill status={n.severity} /><span className="muted small" style={{ minWidth: 70, textAlign: 'right' }}>{ago(n.created_at)}</span></>;
            const markRead = () => {
              if (!isRead) {
                setReadIds((prev) => new Set(prev).add(n.notification_id));
                post('/v1/inbox/read', { ids: [n.notification_id] }).then(() => window.dispatchEvent(new Event('inbox-changed'))).catch(() => undefined);
              }
            };
            return link ? <Link key={n.notification_id} to={link} className="list-row" onClick={markRead}>{body}</Link> : <div key={n.notification_id} className="list-row" onClick={markRead}>{body}</div>;
          })}</div>
        )}
      </Card>
      {deciding && <Decide {...deciding} onClose={() => setDeciding(null)} onDone={() => { setDeciding(null); inbox.reload(); window.dispatchEvent(new Event('inbox-changed')); }} />}
    </Page>
  );
}

function Decide({ a, decision, onClose, onDone }: { a: any; decision: 'approved' | 'rejected'; onClose: () => void; onDone: () => void }) {
  const [comment, setComment] = useState('');
  const toast = useToast();
  return (
    <Modal title={`${decision === 'approved' ? 'Approve' : 'Reject'}: ${a.title}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className={`btn ${decision === 'approved' ? 'primary' : 'danger'}`} disabled={decision === 'rejected' && comment.length < 3} onClick={async () => {
      try { await post(`/v1/approvals/${a.request_id}/decision`, { decision, comment: comment || undefined }); toast(decision === 'approved' ? 'Approved' : 'Rejected'); onDone(); } catch (e) { toast((e as Error).message, true); }
    }}>{decision === 'approved' ? 'Approve' : 'Reject'}</button></>}>
      <Field label={decision === 'rejected' ? 'Reason (required)' : 'Comment (optional)'}><textarea className="input" rows={3} value={comment} onChange={(e) => setComment(e.target.value)} autoFocus /></Field>
      <p className="muted small">Your decision is recorded in the tamper-evident audit log.</p>
    </Modal>
  );
}
