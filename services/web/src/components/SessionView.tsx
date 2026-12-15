import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { qs } from '../lib/api';
import { compact, dateTime, money, ms, num, time } from '../lib/format';
import { parseMessages } from '../lib/messages';
import { useApi } from '../lib/useApi';
import { Card, Chips, CopyButton, Empty, ErrorBox, Loading, Modal, Stat, StatusPill } from './ui';
import { downloadJson, Messages, sessionUrl, TraceView, traceUrl } from './TraceView';
import { Annotations } from './Annotations';

/** One multi-turn conversation: each turn's input and output, with totals and a link to each turn's trace. */
export function SessionView({ sessionId, agentId, turnExtra }: { sessionId: string; agentId?: string; turnExtra?: (turn: any) => ReactNode }) {
  const s = useApi<any>(`/v1/telemetry/sessions/${encodeURIComponent(sessionId)}${qs({ agent_id: agentId })}`, [sessionId, agentId]);
  const [trace, setTrace] = useState<string | null>(null);
  const d = s.data;
  return (
    <div className="stack lg">
      <ErrorBox error={s.error} onRetry={s.reload} />
      {!d ? <Loading /> : (
        <>
          <div className="row between">
            <div className="stack" style={{ gap: 2 }}>
              <strong className="mono">{sessionId}</strong>
              <span className="small muted">
                {d.agents.map((a: any, i: number) => <span key={a.agent_id}>{i ? ', ' : ''}<Link to={`/agents/${a.agent_id}?tab=telemetry`}>{a.name}</Link></span>)}
                {d.user_id ? ` · user ${d.user_id}` : ''}{d.started_at ? ` · ${dateTime(d.started_at)}` : ''}
              </span>
            </div>
            <div className="row">
              <CopyButton text={`${window.location.origin}${sessionUrl(sessionId, agentId)}`} label="Copy link" />
              <button className="btn sm" onClick={() => downloadJson(`session-${sessionId}.json`, d)}>Download JSON</button>
            </div>
          </div>
          <div className="grid g4">
            <Stat label="Turns" value={num(d.totals.turns)} note={d.totals.errors ? `${d.totals.errors} with errors` : undefined} tone={d.totals.errors ? 'neg' : undefined} />
            <Stat label="Time in agent" value={ms(d.totals.duration_ms)} />
            <Stat label="Tokens" value={compact(d.totals.tokens)} />
            <Stat label="Cost" value={money(d.totals.cost, 'USD')} />
          </div>
          <Annotations sessionId={sessionId} agentId={agentId ?? d.agents[0]?.agent_id} />
          {d.turns.length === 0 ? <Empty>No turns found for this session in the runs you can see.</Empty> : (
            <div className="stack">
              {d.turns.map((t: any) => {
                const input = parseMessages(t.input, 'input');
                const output = parseMessages(t.output, 'output');
                const lastUser = [...input].reverse().find((m) => m.role === 'user');
                return (
                  <div key={t.run_id} className="turn">
                    <div className="row between">
                      <span className="small"><strong>Turn {t.turn}</strong> <span className="muted">· {time(t.start_ts)} · {ms(t.duration_ms)} · {compact(t.total_tokens)} tokens{t.tool_calls ? ` · ${t.tool_calls} tool call${t.tool_calls === 1 ? '' : 's'}` : ''}</span></span>
                      <div className="row">
                        <StatusPill status={t.status === 'ok' ? 'healthy' : 'error'} label={t.status === 'ok' ? 'OK' : t.error_type || 'Error'} />
                        <button className="btn sm" onClick={() => setTrace(t.trace_id)}>Open trace</button>
                      </div>
                    </div>
                    {lastUser || output.length ? (
                      <div className="stack" style={{ gap: 6 }}>
                        {lastUser && <Messages messages={[lastUser]} />}
                        {output.length > 0 && <Messages messages={output.slice(-1)} />}
                      </div>
                    ) : <span className="small muted">{t.sampled ? 'No content stored for this turn.' : 'Spans for this turn were not sampled.'}</span>}
                    {turnExtra?.(t)}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
      {trace && <Modal wide title="Trace" onClose={() => setTrace(null)}><TraceView traceId={trace} /><div className="row" style={{ marginTop: 8 }}><Link className="btn sm" to={traceUrl(trace)}>Open as page</Link></div></Modal>}
    </div>
  );
}

/** Sessions table for Observe and the agent Telemetry tab. */
export function SessionsTable({ hours, agentId, showAgent = true }: { hours: string | number; agentId?: string; showAgent?: boolean }) {
  const [status, setStatus] = useState<'' | 'ok' | 'error'>('');
  const list = useApi<any>(`/v1/telemetry/sessions${qs({ hours, agent_id: agentId || undefined, status: status || undefined, limit: 100 })}`, [hours, agentId, status]);
  const [open, setOpen] = useState<{ id: string; agent: string } | null>(null);
  const items: any[] = list.data?.items ?? [];
  return (
    <Card flush title="Sessions" actions={<Chips value={status} onChange={setStatus} options={[{ key: '', label: 'All' }, { key: 'ok', label: 'No errors' }, { key: 'error', label: 'With errors' }]} />}>
      <ErrorBox error={list.error} onRetry={list.reload} />
      {!list.data ? <div style={{ padding: 20 }}><Loading /></div> : items.length === 0 ? <Empty>No multi-turn sessions in this window. Agents group turns into a session by sending session.id or gen_ai.conversation.id on their spans.</Empty> : (
        <div className="table-wrap"><table className="t">
          <thead><tr><th>Last activity</th>{showAgent && <th>Agent</th>}<th>Session</th><th>User</th><th className="right">Turns</th><th className="right">Errors</th><th className="right">Tokens</th><th className="right">Cost</th><th className="right">Quality</th></tr></thead>
          <tbody>{items.map((x) => (
            <tr key={`${x.agent_id}/${x.session_id}`} className="clickable" onClick={() => setOpen({ id: x.session_id, agent: x.agent_id })}>
              <td className="mono small">{dateTime(x.ended_at)}</td>{showAgent && <td>{x.agent_name ?? x.agent_id.slice(0, 8)}</td>}
              <td className="mono small" title={x.session_id}>{x.session_id.length > 28 ? `${x.session_id.slice(0, 27)}…` : x.session_id}</td><td className="small">{x.user_id ?? '—'}</td>
              <td className="right num">{num(x.turns)}</td><td className="right num">{num(x.errors)}</td><td className="right num">{compact(x.tokens)}</td>
              <td className="right num">{money(x.cost, 'USD')}</td><td className="right num">{x.quality == null ? '—' : num(x.quality, 2)}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {open && <Modal wide title="Session" onClose={() => setOpen(null)}><SessionView sessionId={open.id} agentId={open.agent} /></Modal>}
    </Card>
  );
}

