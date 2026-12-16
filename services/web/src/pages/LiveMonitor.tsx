import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { LineChart } from '../components/charts';
import { Icon } from '../components/icons';
import { Page } from '../components/Layout';
import { Card, Chips, Empty, ErrorBox, Loading, Pill } from '../components/ui';
import { compact, money, ms, num, pct, platformLabel } from '../lib/format';
import { LIVE_STATES, STATE_META, useLiveMonitor, type LiveAgent, type LiveEvent, type LiveSnapshot, type MinuteBucket } from '../lib/live';

const LiveWorld = lazy(() => import('../components/live/LiveWorld'));

type View = 'dashboard' | '3d';
const INTERVALS = [{ key: '5', label: '5 s' }, { key: '15', label: '15 s' }, { key: '30', label: '30 s' }] as const;

export default function LiveMonitor() {
  const [params, setParams] = useSearchParams();
  const view: View = params.get('view') === '3d' ? '3d' : 'dashboard';
  const [every, setEvery] = useState<'5' | '15' | '30'>('5');
  const [paused, setPaused] = useState(false);
  const { snap, error, polling, refresh } = useLiveMonitor(Number(every) * 1000, paused);
  const wrap = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  useEffect(() => {
    const fn = () => setFull(document.fullscreenElement === wrap.current);
    document.addEventListener('fullscreenchange', fn);
    return () => document.removeEventListener('fullscreenchange', fn);
  }, []);
  const toggleFull = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void wrap.current?.requestFullscreen?.().catch(() => {});
  };
  const setView = (v: View) => { const p = new URLSearchParams(params); if (v === '3d') p.set('view', '3d'); else p.delete('view'); setParams(p, { replace: true }); };

  return (
    <Page title="Live monitor" sub="Every agent, run and guardrail decision across the estate, as it happens"
      actions={<div className="row" style={{ gap: 12 }}>
        <div className="seg" role="tablist" aria-label="View">
          <button role="tab" aria-selected={view === 'dashboard'} className={view === 'dashboard' ? 'active' : ''} onClick={() => setView('dashboard')}><Icon name="portfolio" size={16} />Dashboard</button>
          <button role="tab" aria-selected={view === '3d'} className={view === '3d' ? 'active' : ''} onClick={() => setView('3d')}><Icon name="cube" size={16} />3D view</button>
        </div>
      </div>}>
      <div ref={wrap} className={`live-wrap${full ? ' full' : ''}`}>
        <div className="live-bar">
          <LiveIndicator paused={paused} polling={polling} at={snap?.at ?? null} />
          <span className="grow" />
          <span className="muted small">Refresh every</span>
          <Chips value={every} onChange={setEvery} options={INTERVALS as any} />
          <button className="btn sm" onClick={() => setPaused((p) => !p)} aria-pressed={paused}><Icon name={paused ? 'play' : 'pause'} size={16} />{paused ? 'Resume' : 'Pause'}</button>
          <button className="btn sm" onClick={() => void refresh()} disabled={polling}><Icon name="change" size={16} />Refresh</button>
          <button className="btn sm" onClick={toggleFull}><Icon name={full ? 'shrink' : 'expand'} size={16} />{full ? 'Exit full screen' : 'Full screen'}</button>
        </div>
        <ErrorBox error={error} onRetry={() => void refresh()} />
        {snap && !snap.telemetryAvailable && <div className="banner warn">The telemetry store is not reachable, so live figures may be incomplete.</div>}
        {!snap ? <Loading rows={6} /> : view === 'dashboard' ? <DashboardView snap={snap} /> : (
          <Suspense fallback={<div className="live-3d-loading">Loading the 3D operations room…</div>}>
            <LiveWorld snap={snap} intervalMs={Number(every) * 1000} full={full} />
          </Suspense>
        )}
      </div>
    </Page>
  );
}

function LiveIndicator({ paused, polling, at }: { paused: boolean; polling: boolean; at: number | null }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = window.setInterval(() => tick((n) => n + 1), 1000); return () => window.clearInterval(t); }, []);
  const secs = at ? Math.max(0, Math.round((Date.now() - at) / 1000)) : null;
  return (
    <span className={`live-dot${paused ? ' paused' : ''}`}>
      <span className="pulse" aria-hidden="true" />
      <strong>{paused ? 'Paused' : 'Live'}</strong>
      <span className="muted small">{polling ? 'updating…' : secs === null ? '' : secs < 2 ? 'updated just now' : `updated ${secs} s ago`}</span>
    </span>
  );
}

function Kpi({ label, value, note, tone }: { label: string; value: string; note?: string; tone?: 'pos' | 'neg' | 'warn' }) {
  return (
    <div className="card stack live-kpi" style={{ gap: 2 }}>
      <span className="stat-label">{label}</span>
      <span className={`stat-value${tone ? ' ' + tone : ''}`}>{value}</span>
      {note && <span className="stat-note">{note}</span>}
    </div>
  );
}

function DashboardView({ snap }: { snap: LiveSnapshot }) {
  const s = snap.summary ?? {};
  const g = snap.guard ?? {};
  const live = snap.counts.working + snap.counts.idle + snap.counts.waiting + snap.counts.blocked + snap.counts.error;
  const attention = snap.agents.filter((a) => a.state === 'error' || a.state === 'blocked' || a.state === 'waiting');
  return (
    <>
      <div className="live-kpis">
        <Kpi label="Agents live now" value={num(live)} note={`${num(snap.counts.working)} working · ${num(snap.counts.idle)} idle`} />
        <Kpi label="Events a minute" value={num(snap.eventsPerMinute, 1)} note="Runs and gateway decisions, last 5 minutes" />
        <Kpi label="Runs, last hour" value={num(s.runs)} note={s.runs_change !== null && s.runs_change !== undefined ? `${s.runs_change >= 0 ? '+' : ''}${pct(s.runs_change)} on the hour before` : undefined} />
        <Kpi label="Success rate" value={pct(s.success_rate, 1)} tone={s.success_rate !== null && s.success_rate < 0.95 ? 'warn' : undefined} note={`p95 ${ms(s.p95_ms)}`} />
        <Kpi label="Blocked at the gateway" value={num(g.blocked)} tone={g.blocked ? 'warn' : undefined} note={`${num(g.decisions)} decisions · p99 ${ms(g.p99_ms)}`} />
        <Kpi label="Waiting for a person" value={num(g.waiting_for_person)} tone={g.waiting_for_person ? 'warn' : undefined} note="Approval holds open now" />
        <Kpi label="Cost, last hour" value={money(s.cost ?? 0)} note={`${compact(s.tokens)} tokens`} />
        <Kpi label="Needs attention" value={num(attention.length)} tone={attention.length ? 'neg' : 'pos'} note={attention.length ? 'Agents in error, blocked or waiting' : 'All agents healthy'} />
      </div>

      <div className="grid g-2-1">
        <Card title="Activity, last 30 minutes" actions={<span className="muted small">Each bar is one minute</span>}>
          <MinuteChart buckets={snap.perMinute} />
        </Card>
        <Card title="Agents by live state">
          <StateBreakdown snap={snap} />
        </Card>
      </div>

      <div className="grid g-2-1">
        <Card flush title={`Agent status board · ${snap.agents.length}`} actions={<Link className="btn sm" to="/agents">All agents</Link>}>
          {snap.agents.length === 0 ? <Empty>No agents are registered or sending telemetry yet.</Empty> : (
            <div className="agent-board">{snap.agents.map((a) => <AgentTile key={a.agent_id} a={a} />)}</div>
          )}
        </Card>
        <Card flush title="Live event stream" actions={<Link className="btn sm" to="/guardrails">Guardrails</Link>}>
          <EventStream events={snap.events} />
        </Card>
      </div>

      <div className="grid g-2-1" style={{ alignItems: 'start' }}>
        <Card title="Runs and errors, last 24 hours">
          {snap.trend.length ? (
            <LineChart ariaLabel="Runs and errors by hour" height={240} labels={snap.trend.map((p) => new Date(p.t.includes('T') ? p.t : p.t.replace(' ', 'T') + 'Z').toLocaleTimeString(undefined, { hour: '2-digit' }))}
              series={[{ name: 'Runs', values: snap.trend.map((p) => p.runs), color: STATE_META.working.color, area: true }, { name: 'Errors', values: snap.trend.map((p) => p.errors), color: STATE_META.error.color }]} format={(v) => compact(v)} />
          ) : <Empty>No runs in the last 24 hours.</Empty>}
        </Card>
        <div className="stack lg">
          <Card flush title="Needs attention">
            {attention.length === 0 ? <Empty>Nothing needs attention right now.</Empty> : (
              <div className="list">{attention.slice(0, 6).map((a) => (
                <Link key={a.agent_id} to={`/agents/${a.agent_id}`} className="list-row">
                  <span className="state-dot" style={{ background: STATE_META[a.state].color }} aria-hidden="true" />
                  <span className="grow"><strong>{a.name}</strong><div className="muted small">{STATE_META[a.state].label}{a.recent_errors ? ` · ${a.recent_errors} failed runs` : ''}{a.recent_blocks ? ` · ${a.recent_blocks} blocked calls` : ''}</div></span>
                  <Icon name="arrow" size={16} />
                </Link>
              ))}{attention.length > 6 && <div className="list-row muted small">And {attention.length - 6} more on the status board</div>}</div>
            )}
          </Card>
          <Card flush title="Guardrail rules firing, last hour">
            {(g.top_rules ?? []).length === 0 ? <Empty>No rules fired in the last hour.</Empty> : (
              <div className="list">{g.top_rules.slice(0, 6).map((r: any) => (
                <div key={r.policy + r.rule} className="list-row"><span className="grow mono small">{r.policy}/{r.rule}</span><strong className="num">{num(r.hits)}</strong></div>
              ))}</div>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}

// Same colours as the agent states and the 3D packets, so one colour means one thing on both views.
const SERIES: { key: keyof Omit<MinuteBucket, 't'>; label: string; color: string }[] = [
  { key: 'ok', label: 'Runs completed', color: STATE_META.working.color },
  { key: 'allowed', label: 'Calls allowed', color: STATE_META.idle.color },
  { key: 'blocked', label: 'Calls blocked', color: STATE_META.blocked.color },
  { key: 'errors', label: 'Runs failed', color: STATE_META.error.color }
];

function MinuteChart({ buckets }: { buckets: MinuteBucket[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 800, H = 220, padL = 40, padB = 24, padT = 8;
  const totals = buckets.map((b) => b.ok + b.allowed + b.blocked + b.errors);
  const max = Math.max(4, ...totals);
  const nice = Math.ceil(max / 4) * 4;
  const bw = (W - padL) / buckets.length;
  const y = (v: number) => padT + (H - padT - padB) * (1 - v / nice);
  const hb = hover !== null ? buckets[hover] : null;
  return (
    <div className="stack" style={{ gap: 8 }}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label="Events per minute for the last 30 minutes" onMouseLeave={() => setHover(null)}>
        {[0, 0.5, 1].map((f) => <g key={f}><line x1={padL} x2={W} y1={y(nice * f)} y2={y(nice * f)} stroke="var(--bd)" /><text x={padL - 6} y={y(nice * f) + 4} fontSize="11" textAnchor="end" fill="var(--t2)">{Math.round(nice * f)}</text></g>)}
        {buckets.map((b, i) => {
          let acc = 0;
          const x = padL + i * bw + 2;
          return (
            <g key={b.t} onMouseEnter={() => setHover(i)}>
              <rect x={padL + i * bw} y={padT} width={bw} height={H - padT - padB} fill="transparent" />
              {hover === i && <rect x={padL + i * bw} y={padT} width={bw} height={H - padT - padB} fill="var(--sf)" />}
              {SERIES.map((s) => {
                const v = b[s.key];
                if (!v) return null;
                const y1 = y(acc + v), y0 = y(acc);
                acc += v;
                return <rect key={s.key} x={x} y={y1} width={Math.max(2, bw - 4)} height={Math.max(1, y0 - y1 - 2)} rx={2} fill={s.color} />;
              })}
              {i % 5 === 0 && <text x={padL + i * bw + bw / 2} y={H - 6} fontSize="11" textAnchor="middle" fill="var(--t2)">{new Date(b.t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</text>}
            </g>
          );
        })}
      </svg>
      <div className="row small" style={{ gap: 16, minHeight: 20 }}>
        {SERIES.map((s) => <span key={s.key} className="row" style={{ gap: 6 }}><span className="legend-sw" style={{ background: s.color }} />{s.label}{hb ? <strong className="num">{hb[s.key]}</strong> : null}</span>)}
        {hb && <span className="muted">{new Date(hb.t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</span>}
      </div>
    </div>
  );
}

function StateBreakdown({ snap }: { snap: LiveSnapshot }) {
  const total = snap.agents.length || 1;
  return (
    <div className="stack" style={{ gap: 14 }}>
      <div className="state-bar" role="img" aria-label={LIVE_STATES.map((s) => `${STATE_META[s].label} ${snap.counts[s]}`).join(', ')}>
        {LIVE_STATES.map((s) => snap.counts[s] ? <span key={s} style={{ width: `${(snap.counts[s] / total) * 100}%`, background: STATE_META[s].color }} title={`${STATE_META[s].label}: ${snap.counts[s]}`} /> : null)}
      </div>
      <div className="stack" style={{ gap: 8 }}>
        {LIVE_STATES.map((s) => (
          <div key={s} className="row between" title={STATE_META[s].hint}>
            <span className="row" style={{ gap: 8 }}><span className="state-dot" style={{ background: STATE_META[s].color }} />{STATE_META[s].label}</span>
            <strong className="num">{snap.counts[s]}</strong>
          </div>
        ))}
      </div>
    </div>
  );
}

function AgentTile({ a }: { a: LiveAgent }) {
  const m = STATE_META[a.state];
  return (
    <Link to={`/agents/${a.agent_id}`} className={`agent-tile st-${a.state}`} style={{ ['--st' as any]: m.color }} title={m.hint}>
      <div className="row between" style={{ flexWrap: 'nowrap' }}>
        <strong className="agent-tile-name">{a.name}</strong>
        <span className="state-dot live" style={{ background: m.color }} aria-hidden="true" />
      </div>
      <span className="muted small">{platformLabel(a.platform)}{a.bu_name ? ` · ${a.bu_name}` : ''}</span>
      <span className="small" style={{ fontWeight: 600, color: 'var(--tx)' }}>{m.label}</span>
      <div className="agent-tile-stats small">
        <span><b className="num">{compact(a.runs)}</b> runs</span>
        <span><b className="num">{a.success_rate === null ? '—' : pct(a.success_rate)}</b> ok</span>
        <span><b className="num">{ms(a.p95_ms)}</b> p95</span>
      </div>
    </Link>
  );
}

const OUTCOME_TONE: Record<string, 'pos' | 'neg' | 'warn' | 'info' | undefined> = { ok: 'pos', error: 'neg', allow: 'pos', deny: 'neg', throttle: 'warn', redact: 'warn', require_approval: 'warn', route: 'info', reroute: 'info' };

function EventStream({ events }: { events: LiveEvent[] }) {
  const firstIds = useRef<Set<string> | null>(null);
  const known = useRef(new Set<string>());
  const flashing = useMemo(() => {
    const next = new Set<string>();
    if (firstIds.current === null) { firstIds.current = new Set(events.map((e) => e.id)); events.forEach((e) => known.current.add(e.id)); return next; }
    for (const e of events) if (!known.current.has(e.id)) { next.add(e.id); known.current.add(e.id); }
    return next;
  }, [events]);
  if (!events.length) return <Empty>No runs or gateway decisions in the last hour.</Empty>;
  return (
    <div className="event-stream" aria-live="polite">
      {events.slice(0, 60).map((e) => (
        <div key={e.id} className={`event-row${flashing.has(e.id) ? ' fresh' : ''}`}>
          <span className="mono small muted event-time">{new Date(e.ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
          <div className="grow">
            <div className="row" style={{ gap: 6 }}>
              <Pill tone={OUTCOME_TONE[e.outcome]}>{e.kind === 'run' ? 'Run' : 'Gateway'}</Pill>
              <strong className="small">{e.agent_id ? <Link to={`/agents/${e.agent_id}`}>{e.agent_name}</Link> : e.agent_name}</strong>
            </div>
            <div className="small">{e.title}{e.latency_ms !== null ? <span className="muted"> · {ms(e.latency_ms)}</span> : null}</div>
            {e.detail && <div className="muted small mono event-detail">{e.detail}</div>}
          </div>
          {e.trace_id && /^[0-9a-f]{32}$/i.test(e.trace_id) && <Link className="small" to={`/observe/traces/${e.trace_id}`}>Trace</Link>}
        </div>
      ))}
    </div>
  );
}
