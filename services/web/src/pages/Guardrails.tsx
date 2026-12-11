import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Page } from '../components/Layout';
import { Card, Chips, Confirm, Empty, ErrorBox, Loading, Stat, StatusPill } from '../components/ui';
import { post } from '../lib/api';
import { ms, num, pct, time } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

export default function Guardrails() {
  const [hours, setHours] = useState('24');
  const [blockedOnly, setBlockedOnly] = useState(false);
  const summary = useApi<any>(`/v1/guardrails/summary?hours=${hours}`, [hours]);
  const decisions = useApi<any>(`/v1/guardrails/decisions?hours=${hours}&limit=100${blockedOnly ? '&blocked_only=true' : ''}`, [hours, blockedOnly]);
  const agents = useApi<any>('/v1/agents?filter=lifecycle_state:Active&limit=200');
  const [kill, setKill] = useState<any>(null);
  const { can } = useSession();
  const toast = useToast();
  const s = summary.data;
  return (
    <Page title="Runtime guardrails" sub="Every model call, tool call and output decided at the gateway, in real time"
      actions={<Chips value={hours} onChange={setHours} options={[{ key: '1', label: '1 h' }, { key: '24', label: '24 h' }, { key: '168', label: '7 days' }]} />}>
      <ErrorBox error={summary.error} onRetry={summary.reload} />
      {s && s.telemetry_available === false && <div className="banner warn">The decision store is not reachable, so figures below may be incomplete.</div>}
      <div className="grid g4">
        <Stat label="Decisions" value={s ? num(s.decisions) : '—'} note={s ? `p99 ${ms(s.p99_ms)} added latency` : undefined} />
        <Stat label="Blocked" value={s ? num(s.blocked) : '—'} note={s ? `${pct(s.blocked_share, 2)} of decisions` : undefined} tone={s?.blocked ? 'warn' : undefined} />
        <Stat label="Redacted" value={s ? num(s.redacted) : '—'} />
        <Stat label="Waiting for a person" value={s ? num(s.waiting_for_person) : '—'} note={s ? `${num(s.approvals)} approval holds in window` : undefined} />
      </div>
      <div className="grid g-2-1">
        <Card flush title="Live decisions" actions={<label className="check small"><input type="checkbox" checked={blockedOnly} onChange={(e) => setBlockedOnly(e.target.checked)} />Blocked only</label>}>
          <ErrorBox error={decisions.error} onRetry={decisions.reload} />
          {!decisions.data ? <div style={{ padding: 20 }}><Loading /></div> : decisions.data.items.length === 0 ? <Empty>No decisions in this window.</Empty> : (
            <div className="table-wrap"><table className="t">
              <thead><tr><th>Time</th><th>Agent</th><th>Phase</th><th>Target</th><th>Decision</th><th>Rule</th><th className="right">Latency</th></tr></thead>
              <tbody>{decisions.data.items.map((d: any) => (
                <tr key={d.decision_id}>
                  <td className="mono small">{time(d.ts)}</td>
                  <td>{d.agent_id ? <Link to={`/agents/${d.agent_id}`}>{d.agent_name ?? d.agent_id.slice(0, 8)}</Link> : '—'}</td>
                  <td className="small">{d.phase?.replace('_', ' ')}</td>
                  <td className="mono small">{d.tool || d.model || '—'}</td>
                  <td><StatusPill status={d.decision} label={d.decision?.replace('_', ' ')} /></td>
                  <td className="mono small">{d.rule ? `${d.policy}/${d.rule}` : '—'}</td>
                  <td className="right num">{ms(d.latency_ms)}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
        </Card>
        <div className="stack lg">
          <Card flush title="Top rules">
            {!s ? <div style={{ padding: 20 }}><Loading /></div> : (s.top_rules ?? []).length === 0 ? <Empty>No rules fired.</Empty> : (
              <div className="list">{s.top_rules.map((r: any) => <div key={r.policy + r.rule} className="list-row"><span className="grow mono small">{r.policy}/{r.rule}</span><strong className="num">{num(r.hits)}</strong></div>)}</div>
            )}
          </Card>
          {can('killswitch:execute') && (
            <Card flush title="Kill switch">
              <div style={{ padding: '0 16px 8px' }} className="muted small">Pausing an agent revokes its keys and denies every call at the gateway within seconds. It is audited and reversible.</div>
              <div className="list">{(agents.data?.items ?? []).slice(0, 12).map((a: any) => (
                <div key={a.agent_id} className="list-row"><div className="grow"><strong>{a.name}</strong><div className="muted small">Tier {a.risk_tier}</div></div><button className="btn sm danger" onClick={() => setKill(a)}>Pause</button></div>
              ))}</div>
            </Card>
          )}
        </div>
      </div>
      {kill && <Confirm danger title={`Pause ${kill.name}`} confirmLabel="Pause agent now" requireText={kill.name}
        body="The agent's keys stop working at every gateway and all in-flight approvals are rejected." onClose={() => setKill(null)}
        onConfirm={async (reason) => { try { await post(`/v1/agents/${kill.agent_id}/kill`, { confirm_name: kill.name, reason: reason || 'Paused from runtime guardrails' }); toast(`${kill.name} paused`); agents.reload(); } catch (e) { toast((e as Error).message, true); } }} />}
    </Page>
  );
}
