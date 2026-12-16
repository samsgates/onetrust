import { useState } from 'react';
import { Link } from 'react-router-dom';
import { post } from '../lib/api';
import { GRANT_LABELS, STATE_LABELS, identitySentence } from '../lib/access';
import { date, platformLabel } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';
import { Card, CopyButton, Empty, Field, Loading, Modal, Pill, StatusPill } from './ui';

type Verb = 'disable' | 'enable' | 'revoke';

/** The agent's identity: subject, status, sponsor, credentials, linked identities and access rules. */
export function IdentityCard({ ag, onChanged }: { ag: any; onChanged?: () => void }) {
  const id = useApi<any>(`/v1/agents/${ag.agent_id}/identity`);
  const { can } = useSession();
  const toast = useToast();
  const [verb, setVerb] = useState<Verb | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const d = id.data;

  const act = async () => {
    if (!verb) return;
    setBusy(true);
    try {
      await post(`/v1/agents/${ag.agent_id}/identity/${verb}`, reason.trim() ? { reason: reason.trim() } : {});
      toast(verb === 'enable' ? 'Identity enabled' : verb === 'disable' ? 'Identity disabled' : 'Identity revoked');
      setVerb(null); setReason(''); id.reload(); onChanged?.();
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };

  const actions = d && can('agents:keys') && d.status !== 'revoked' && (
    <div className="row" style={{ gap: 8 }}>
      {d.status === 'active' ? <button className="btn sm" onClick={() => setVerb('disable')}>Disable</button> : <button className="btn sm" onClick={() => setVerb('enable')}>Enable</button>}
      <button className="btn sm danger" onClick={() => setVerb('revoke')}>Revoke</button>
    </div>
  );

  return (
    <Card title="Identity" actions={actions}>
      {!d ? <Loading /> : (
        <div className="stack">
          <div className="row between">
            <StatusPill status={d.status} />
            <span className="small muted">Issued {date(d.created_at)}{d.status_changed_at ? ` · changed ${date(d.status_changed_at)}` : ''}</span>
          </div>
          <span className="small">{identitySentence(d.status, d.status_reason)}</span>
          <div className="list-row"><span className="small muted" style={{ width: 120 }}>Subject</span><code className="mono small" style={{ flex: 1, wordBreak: 'break-all' }}>{d.subject}</code><CopyButton text={d.subject} onCopied={() => toast('Subject copied')} /></div>
          <div className="list-row"><span className="small muted" style={{ width: 120 }}>Sponsor</span><span style={{ flex: 1 }}>{d.sponsor?.display_name ?? 'None'}{d.sponsor_is_owner && d.sponsor ? <span className="small muted"> (agent owner)</span> : null}</span></div>
          <div className="list-row"><span className="small muted" style={{ width: 120 }}>Credentials</span><span style={{ flex: 1 }}>{d.credentials.active_keys} active gateway {d.credentials.active_keys === 1 ? 'key' : 'keys'}{d.credentials.next_expiry_at ? ` · next expiry ${date(d.credentials.next_expiry_at)}` : ''}</span></div>
          {d.linked_identities.length > 0 && (
            <div className="list-row"><span className="small muted" style={{ width: 120 }}>Linked</span>
              <span style={{ flex: 1 }} className="stack">{d.linked_identities.map((l: any) => <span key={l.platform + l.identity_id} className="small">{platformLabel(l.platform)} <code className="mono">{l.identity_id}</code></span>)}</span>
            </div>
          )}
          <div>
            <div className="row between" style={{ marginTop: 8 }}><strong className="small">Access rules that apply</strong>{can('access:read') && <Link className="small" to="/access?tab=rules">Manage</Link>}</div>
            {d.access_rules.length === 0 ? <Empty>No access rules apply to this agent.</Empty> : d.access_rules.map((r: any) => (
              <div key={r.rule_id} className="list-row">
                <span style={{ flex: 1 }}>{r.name}<br /><span className="small muted">{r.conditions.length ? r.conditions.join('; ') : 'every call'}</span></span>
                <Pill tone={r.grant_control === 'block' ? 'neg' : 'warn'}>{GRANT_LABELS[r.grant_control]}</Pill>
                {r.state !== 'on' && <Pill>{STATE_LABELS[r.state]}</Pill>}
              </div>
            ))}
          </div>
        </div>
      )}
      {verb && (
        <Modal title={verb === 'enable' ? `Enable ${ag.name}'s identity` : verb === 'disable' ? `Disable ${ag.name}'s identity` : `Revoke ${ag.name}'s identity`} onClose={() => setVerb(null)}
          footer={<><button className="btn" onClick={() => setVerb(null)}>Cancel</button>
            <button className={`btn ${verb === 'enable' ? 'primary' : 'danger'}`} disabled={busy || (verb !== 'enable' && !reason.trim())} onClick={act}>{verb === 'enable' ? 'Enable' : verb === 'disable' ? 'Disable' : 'Revoke for good'}</button></>}>
          <p className="small">{verb === 'disable' ? 'Every gateway refuses the agent\'s calls within a bundle refresh. Its keys stay valid and work again when you enable the identity.'
            : verb === 'revoke' ? 'Every key is revoked and the identity can never be enabled again. To bring the agent back you would register it again.'
              : 'The agent can call again with its current keys.'}</p>
          {verb !== 'enable' && <Field label="Reason (recorded in the audit log)"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} autoFocus /></Field>}
        </Modal>
      )}
    </Card>
  );
}
