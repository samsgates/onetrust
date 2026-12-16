import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { compact, money, ms, num, pct, platformLabel } from '../../lib/format';
import { LIVE_STATES, STATE_META, type LiveSnapshot } from '../../lib/live';
import { useTheme } from '../../lib/theme';
import { Icon } from '../icons';
import { webglAvailable, World } from './world';

const STATE_ACTS: Record<string, string> = {
  working: 'Seated at the desk, typing; each run flies to the video wall',
  idle: 'Standing by the desk with a coffee',
  waiting: 'Standing, arms folded, checking the time',
  blocked: 'Leaning back with a shrug, call stopped at the gateway',
  error: 'Out of the chair, leaning over the desk, screens flashing red',
  paused: 'Seated back from the desk, arms folded',
  offline: 'Empty desk, screens off'
};

export default function LiveWorld({ snap, intervalMs, full }: { snap: LiveSnapshot; intervalMs: number; full: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const world = useRef<World | null>(null);
  const { dark } = useTheme();
  const [selected, setSelected] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [rotate, setRotate] = useState(true);
  const [labels, setLabels] = useState(true);
  const [legend, setLegend] = useState(true);
  const supported = useMemo(() => webglAvailable(), []);
  const agents = useMemo(() => snap.agents.slice(0, 120), [snap.agents]);

  useEffect(() => {
    if (!supported || !host.current) return;
    const w = new World(host.current, { dark, onSelect: setSelected, onHover: setHovered });
    world.current = w;
    return () => { w.dispose(); world.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supported]);
  useEffect(() => { world.current?.setTheme(dark); }, [dark]);
  useEffect(() => { world.current?.setAgents(agents); world.current?.setStats(snap); }, [agents, snap]);
  useEffect(() => { world.current?.pushEvents(snap.fresh, intervalMs); }, [snap.fresh, intervalMs]);
  useEffect(() => { world.current?.setAutoRotate(rotate && !selected); }, [rotate, selected]);
  useEffect(() => { world.current?.setLabels(labels); }, [labels]);

  const sel = selected ? snap.agents.find((a) => a.agent_id === selected) ?? null : null;
  const hov = hovered && hovered !== selected ? snap.agents.find((a) => a.agent_id === hovered) ?? null : null;
  const selEvents = sel ? snap.events.filter((e) => e.agent_id === sel.agent_id).slice(0, 6) : [];
  const live = snap.counts.working + snap.counts.idle + snap.counts.waiting + snap.counts.blocked + snap.counts.error;

  if (!supported) return <div className="banner warn">This browser cannot show 3D graphics (WebGL is off or unavailable). The Dashboard view shows the same live data.</div>;

  return (
    <div className={`live-3d${full ? ' full' : ''}`}>
      <div ref={host} className="live-3d-host" aria-label="3D operations room showing each agent and its live state" role="img" />
      <div className="hud hud-tl">
        <div className="hud-chip"><span className="muted">Live agents</span><strong className="num">{num(live)}</strong></div>
        <div className="hud-chip"><span className="muted">Events / min</span><strong className="num">{num(snap.eventsPerMinute, 1)}</strong></div>
        <div className="hud-chip"><span className="muted">Runs, 1 h</span><strong className="num">{compact(snap.summary?.runs)}</strong></div>
        <div className="hud-chip"><span className="muted">Blocked, 1 h</span><strong className="num" style={{ color: snap.guard?.blocked ? '#ffb36b' : undefined }}>{num(snap.guard?.blocked)}</strong></div>
        <div className="hud-chip"><span className="muted">Errors now</span><strong className="num" style={{ color: snap.counts.error ? '#ff8a8d' : undefined }}>{num(snap.counts.error)}</strong></div>
      </div>
      <div className="hud hud-tr">
        <button className={`hud-btn${rotate ? ' on' : ''}`} onClick={() => setRotate((r) => !r)} aria-pressed={rotate}><Icon name="change" size={16} />Auto rotate</button>
        <button className={`hud-btn${labels ? ' on' : ''}`} onClick={() => setLabels((l) => !l)} aria-pressed={labels}><Icon name="contract" size={16} />Labels</button>
        <button className={`hud-btn${legend ? ' on' : ''}`} onClick={() => setLegend((l) => !l)} aria-pressed={legend}><Icon name="policies" size={16} />Legend</button>
        <button className="hud-btn" onClick={() => { setSelected(null); world.current?.select(null); world.current?.resetCamera(); }}><Icon name="rollback" size={16} />Reset view</button>
      </div>
      {legend && (
        <div className="hud hud-bl hud-panel">
          <strong className="small">What each operator's posture means</strong>
          {LIVE_STATES.map((s) => (
            <div key={s} className="legend-row">
              <span className="state-dot" style={{ background: STATE_META[s].color }} />
              <span><b>{STATE_META[s].label}</b> <span className="muted">({snap.counts[s]})</span><br /><span className="muted">{STATE_ACTS[s]}</span></span>
            </div>
          ))}
          <div className="legend-packets muted"><b style={{ color: '#fff' }}>Packets</b>
            <span><i className="legend-sw" style={{ background: '#2f80ed' }} />run</span><span><i className="legend-sw" style={{ background: '#27ae60' }} />allowed</span>
            <span><i className="legend-sw" style={{ background: '#f2792b' }} />stopped at the policy gateway</span><span><i className="legend-sw" style={{ background: '#e5484d' }} />failed</span></div>
        </div>
      )}
      <div className="hud hud-br hud-panel ticker">
        <strong className="small">Latest events</strong>
        {snap.events.length === 0 ? <span className="muted small">No events in the last hour.</span> : snap.events.slice(0, 6).map((e) => (
          <div key={e.id} className="ticker-row small">
            <span className="state-dot" style={{ background: e.outcome === 'error' || e.outcome === 'deny' ? STATE_META.error.color : e.outcome === 'throttle' ? STATE_META.blocked.color : e.outcome === 'require_approval' || e.outcome === 'redact' ? STATE_META.waiting.color : e.kind === 'run' ? STATE_META.working.color : STATE_META.idle.color }} />
            <span className="mono muted">{new Date(e.ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
            <span className="grow ticker-text"><b>{e.agent_name}</b> {e.title.toLowerCase()}</span>
          </div>
        ))}
      </div>
      {hov && <div className="hud hud-hover">{hov.name} · {STATE_META[hov.state].label}</div>}
      {sel && (
        <div className="hud hud-side hud-panel">
          <div className="row between" style={{ flexWrap: 'nowrap' }}>
            <strong>{sel.name}</strong>
            <button className="hud-x" aria-label="Close" onClick={() => { setSelected(null); world.current?.select(null); }}><Icon name="close" size={16} /></button>
          </div>
          <span className="row small" style={{ gap: 6 }}><span className="state-dot" style={{ background: STATE_META[sel.state].color }} /><b>{STATE_META[sel.state].label}</b></span>
          <span className="muted small">{STATE_META[sel.state].hint}</span>
          <div className="kv-grid small" style={{ gridTemplateColumns: '1fr 1fr' }}>
            <div className="kv"><span className="muted">Platform</span>{platformLabel(sel.platform)}</div>
            <div className="kv"><span className="muted">Business unit</span>{sel.bu_name ?? '—'}</div>
            <div className="kv"><span className="muted">Runs, 1 h</span><b className="num">{num(sel.runs)}</b></div>
            <div className="kv"><span className="muted">Success</span><b className="num">{pct(sel.success_rate, 1)}</b></div>
            <div className="kv"><span className="muted">p95 latency</span><b className="num">{ms(sel.p95_ms)}</b></div>
            <div className="kv"><span className="muted">Cost, 1 h</span><b className="num">{money(sel.cost)}</b></div>
            <div className="kv"><span className="muted">Quality</span><b className="num">{sel.quality === null ? '—' : sel.quality.toFixed(2)}</b></div>
            <div className="kv"><span className="muted">Lifecycle</span>{sel.lifecycle_state ?? '—'}</div>
          </div>
          {selEvents.length > 0 && <div className="stack" style={{ gap: 4 }}>
            <span className="muted small">Recent events</span>
            {selEvents.map((e) => <div key={e.id} className="small"><span className="mono muted">{new Date(e.ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span> {e.title}</div>)}
          </div>}
          <Link className="btn sm" to={`/agents/${sel.agent_id}`}>Open agent <Icon name="arrow" size={16} /></Link>
        </div>
      )}
      {snap.agents.length > agents.length && <div className="hud hud-note small">Showing the first {agents.length} of {snap.agents.length} agents, those needing attention first.</div>}
    </div>
  );
}
