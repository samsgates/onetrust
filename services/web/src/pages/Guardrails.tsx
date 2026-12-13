import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Page } from '../components/Layout';
import { Card, Chips, Combobox, Confirm, Empty, ErrorBox, Loading, Stat, StatusPill, type SelectOption } from '../components/ui';
import { post, qs } from '../lib/api';
import { ms, num, pct, platformLabel, time } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

export default function Guardrails() {
  const [hours, setHours] = useState('24');
  const [blockedOnly, setBlockedOnly] = useState(false);
  const [agentId, setAgentId] = useState('');
  const [policy, setPolicy] = useState('');
  const [phase, setPhase] = useState('');
  const [mode, setMode] = useState('');
  const [decision, setDecision] = useState('');

  const summary = useApi<any>(`/v1/guardrails/summary${qs({ hours, agent_id: agentId || undefined })}`, [hours, agentId]);
  const decisions = useApi<any>(
    `/v1/guardrails/decisions${qs({
      hours,
      limit: 100,
      blocked_only: blockedOnly ? 'true' : undefined,
      agent_id: agentId || undefined,
      policy: policy || undefined,
      phase: phase || undefined,
      mode: mode || undefined,
      decision: decision || undefined,
    })}`,
    [hours, blockedOnly, agentId, policy, phase, mode, decision],
  );
  const activeAgents = useApi<any>(`/v1/agents${qs({ filter: "state eq 'Active'", limit: 200 })}`);
  const allAgents = useApi<any>('/v1/agents?limit=200&sort=name');
  const policiesApi = useApi<any>('/v1/policies?limit=200');
  const [kill, setKill] = useState<any>(null);
  const { can } = useSession();
  const toast = useToast();
  const s = summary.data;

  const agentOptions = useMemo<SelectOption[]>(() => (allAgents.data?.items ?? []).map((a: any) => ({
    value: a.agent_id,
    label: a.name,
    hint: platformLabel(a.platform),
  })), [allAgents.data]);

  const policyOptions = useMemo<SelectOption[]>(() => (policiesApi.data?.items ?? []).map((p: any) => ({
    value: p.key,
    label: p.name ?? p.key,
    hint: p.key,
  })), [policiesApi.data]);

  const hasFilters = Boolean(agentId || policy || phase || mode || decision || blockedOnly);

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
          <div className="row" style={{ padding: '12px 16px', gap: 10, borderBottom: '1px solid var(--bd)' }}>
            <div style={{ width: 210 }}>
              <Combobox value={agentId} onChange={setAgentId} options={agentOptions} placeholder="Agent: All" ariaLabel="Filter by agent" />
            </div>
            <div style={{ width: 200 }}>
              <Combobox value={policy} onChange={setPolicy} options={policyOptions} placeholder="Policy: All" ariaLabel="Filter by policy" />
            </div>
            <select className="input" style={{ width: 140 }} value={phase} onChange={(e) => setPhase(e.target.value)} aria-label="Phase">
              <option value="">Phase: All</option>
              <option value="model_call">Model call</option>
              <option value="tool_call">Tool call</option>
              <option value="output">Output</option>
              <option value="delegate">Delegation</option>
            </select>
            <select className="input" style={{ width: 135 }} value={mode} onChange={(e) => setMode(e.target.value)} aria-label="Mode">
              <option value="">Mode: All</option>
              <option value="enforce">Enforce</option>
              <option value="monitor">Monitor</option>
            </select>
            <select className="input" style={{ width: 155 }} value={decision} onChange={(e) => setDecision(e.target.value)} aria-label="Decision">
              <option value="">Decision: All</option>
              <option value="allow">Allow</option>
              <option value="deny">Deny</option>
              <option value="redact">Redact</option>
              <option value="route">Route</option>
              <option value="throttle">Throttle</option>
              <option value="require_approval">Require approval</option>
            </select>
            {hasFilters && <button className="btn sm ghost" onClick={() => { setAgentId(''); setPolicy(''); setPhase(''); setMode(''); setDecision(''); setBlockedOnly(false); }}>Clear</button>}
          </div>
          <ErrorBox error={decisions.error} onRetry={decisions.reload} />
          {!decisions.data ? <div style={{ padding: 20 }}><Loading /></div> : decisions.data.items.length === 0 ? <Empty>No decisions match these filters.</Empty> : (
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
              <div className="list">{(activeAgents.data?.items ?? []).length === 0 ? <Empty>No active agents.</Empty> : (activeAgents.data?.items ?? []).slice(0, 12).map((a: any) => (
                <div key={a.agent_id} className="list-row"><div className="grow"><strong>{a.name}</strong><div className="muted small">Tier {a.risk_tier}</div></div><button className="btn sm danger" onClick={() => setKill(a)}>Pause</button></div>
              ))}</div>
            </Card>
          )}
        </div>
      </div>
      {kill && <Confirm danger title={`Pause ${kill.name}`} confirmLabel="Pause agent now" requireText={kill.name}
        body="The agent's keys stop working at every gateway and all in-flight approvals are rejected." onClose={() => setKill(null)}
        onConfirm={async (reason) => { try { await post(`/v1/agents/${kill.agent_id}/kill`, { confirm_name: kill.name, reason: reason || 'Paused from runtime guardrails' }); toast(`${kill.name} paused`); activeAgents.reload(); } catch (e) { toast((e as Error).message, true); } }} />}
    </Page>
  );
}
