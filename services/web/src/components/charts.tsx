// Small SVG charts drawn with the design tokens, so they follow light and dark themes.
import { useId, useState } from 'react';
import { Link } from 'react-router-dom';

export interface Series { name: string; values: (number | null)[]; color?: string; dashed?: boolean; area?: boolean }

function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}

export function LineChart({ labels, series, height = 220, format = (v: number) => String(Math.round(v)), ariaLabel }: { labels: string[]; series: Series[]; height?: number; format?: (v: number) => string; ariaLabel: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const id = useId();
  const W = 800, H = height, padL = 56, padR = 12, padT = 12, padB = 28;
  const all = series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const minV = Math.min(0, ...all);
  const maxV = niceMax(Math.max(...all, 0));
  const n = Math.max(labels.length, 1);
  const x = (i: number) => padL + (n === 1 ? (W - padL - padR) / 2 : (i * (W - padL - padR)) / (n - 1));
  const y = (v: number) => padT + (H - padT - padB) * (1 - (v - minV) / (maxV - minV || 1));
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => minV + f * (maxV - minV));
  const step = Math.ceil(n / 8);
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label={ariaLabel} onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => { const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect(); if (!r.width) return; const px = ((e.clientX - r.left) / r.width) * W; setHover(Math.max(0, Math.min(n - 1, Math.round(((px - padL) / (W - padL - padR)) * (n - 1))))); }}>
        {ticks.map((t, i) => <g key={i}><line x1={padL} x2={W - padR} y1={y(t)} y2={y(t)} stroke="var(--bd)" /><text x={padL - 8} y={y(t) + 4} fontSize="11" textAnchor="end" fill="var(--t2)">{format(t)}</text></g>)}
        {labels.map((l, i) => (i % step === 0 ? <text key={i} x={x(i)} y={H - 8} fontSize="11" textAnchor="middle" fill="var(--t2)">{l}</text> : null))}
        {series.map((s, si) => {
          const pts = s.values.map((v, i) => (v === null ? null : [x(i), y(v)] as const));
          const d = pts.reduce((acc, p, i) => (p ? acc + `${acc && pts[i - 1] ? 'L' : 'M'}${p[0]},${p[1]}` : acc), '');
          const color = s.color ?? (si === 0 ? 'var(--tx)' : si === 1 ? 'var(--info)' : 'var(--t2)');
          const first = pts.findIndex(Boolean), last = pts.length - 1 - [...pts].reverse().findIndex(Boolean);
          return (
            <g key={s.name}>
              {s.area && first >= 0 && <path d={`${d}L${x(last)},${y(Math.max(minV, 0))}L${x(first)},${y(Math.max(minV, 0))}Z`} fill={color} opacity={0.08} />}
              <path d={d} fill="none" stroke={color} strokeWidth={2} strokeDasharray={s.dashed ? '5 5' : undefined} />
            </g>
          );
        })}
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={padT} y2={H - padB} stroke="var(--t2)" strokeDasharray="3 3" />}
        <defs><clipPath id={id}><rect x={0} y={0} width={W} height={H} /></clipPath></defs>
      </svg>
      <div className="row small" style={{ gap: 16, minHeight: 20 }}>
        {series.map((s, si) => (
          <span key={s.name} className="row" style={{ gap: 6 }}>
            <span style={{ width: 12, height: 2, background: s.color ?? (si === 0 ? 'var(--tx)' : si === 1 ? 'var(--info)' : 'var(--t2)'), display: 'inline-block' }} />
            {s.name}{hover !== null && s.values[hover] !== null && s.values[hover] !== undefined ? <strong className="num">{format(s.values[hover] as number)}</strong> : null}
          </span>
        ))}
        {hover !== null && <span className="muted">{labels[hover]}</span>}
      </div>
    </div>
  );
}

export function BarList({ items, format, max }: { items: { label: string; value: number; href?: string; tone?: 'pos' | 'neg' | 'warn' }[]; format: (v: number) => string; max?: number }) {
  const m = max ?? Math.max(...items.map((i) => Math.abs(i.value)), 1);
  return (
    <div className="stack" style={{ gap: 12 }}>
      {items.map((i) => (
        <div key={i.label} className="stack" style={{ gap: 6 }}>
          <div className="row between"><span>{i.href ? <Link to={i.href}>{i.label}</Link> : i.label}</span><strong className={`num ${i.value < 0 ? 'neg' : ''}`}>{format(i.value)}</strong></div>
          <div className={`bar${i.value < 0 ? ' neg' : i.tone ? ' ' + i.tone : ''}`}><span style={{ width: `${(Math.abs(i.value) / m) * 100}%` }} /></div>
        </div>
      ))}
    </div>
  );
}

export function Sparkline({ values, width = 120, height = 32, color = 'var(--tx)' }: { values: number[]; width?: number; height?: number; color?: string }) {
  if (values.length < 2) return <svg width={width} height={height} aria-hidden="true" />;
  const max = Math.max(...values), min = Math.min(...values);
  const d = values.map((v, i) => `${i ? 'L' : 'M'}${(i * width) / (values.length - 1)},${height - 2 - ((v - min) / (max - min || 1)) * (height - 4)}`).join('');
  return <svg width={width} height={height} aria-hidden="true"><path d={d} fill="none" stroke={color} strokeWidth={1.5} /></svg>;
}

export function StackedBar({ parts, format }: { parts: { label: string; value: number; color: string }[]; format: (v: number) => string }) {
  const total = parts.reduce((s, p) => s + Math.max(0, p.value), 0) || 1;
  return (
    <div className="stack">
      <div style={{ display: 'flex', height: 12, borderRadius: 999, overflow: 'hidden', background: 'var(--sf)' }} role="img" aria-label={parts.map((p) => `${p.label} ${format(p.value)}`).join(', ')}>
        {parts.map((p) => <span key={p.label} style={{ width: `${(Math.max(0, p.value) / total) * 100}%`, background: p.color }} />)}
      </div>
      <div className="stack" style={{ gap: 10 }}>
        {parts.map((p) => (
          <div key={p.label} className="row between"><span className="row" style={{ gap: 8 }}><span style={{ width: 10, height: 10, borderRadius: 3, background: p.color }} />{p.label}</span><strong className="num">{format(p.value)}</strong></div>
        ))}
      </div>
    </div>
  );
}

export function Quadrant({ points, onPick }: { points: { id: string; label: string; x: number; y: number; quadrant: string }[]; onPick?: (id: string) => void }) {
  const [active, setActive] = useState<{ id: string; label: string; x: number; y: number; quadrant: string } | null>(null);
  const W = 800, H = 360, pad = 44;
  const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
  const xMax = Math.max(1, ...xs), yMin = Math.min(0, ...ys), yMax = Math.max(1, ...ys);
  const X = (v: number) => pad + (v / xMax) * (W - pad * 2);
  const Y = (v: number) => H - pad - ((v - yMin) / (yMax - yMin || 1)) * (H - pad * 2);
  const colors: Record<string, string> = { Scale: 'var(--pos)', 'Govern closely': 'var(--info)', 'Fix or retire': 'var(--warn)', 'Retire candidates': 'var(--neg)' };
  return (
    <div className="stack" style={{ gap: 8 }}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="Value against risk">
        <line x1={pad} x2={W - pad} y1={Y(0)} y2={Y(0)} stroke="var(--bd)" />
        <line x1={W / 2} x2={W / 2} y1={pad} y2={H - pad} stroke="var(--bd)" strokeDasharray="4 4" />
        <text x={pad + 8} y={pad + 14} fontSize="11" fontWeight="600" fill="var(--pos)" opacity="0.8">Scale</text>
        <text x={W - pad - 8} y={pad + 14} fontSize="11" fontWeight="600" fill="var(--info)" textAnchor="end" opacity="0.8">Govern closely</text>
        <text x={pad + 8} y={H - pad - 8} fontSize="11" fontWeight="600" fill="var(--warn)" opacity="0.8">Fix or retire</text>
        <text x={W - pad - 8} y={H - pad - 8} fontSize="11" fontWeight="600" fill="var(--neg)" textAnchor="end" opacity="0.8">Retire candidates</text>
        <text x={pad} y={H - 12} fontSize="11" fill="var(--t2)">Lower risk</text>
        <text x={W - pad} y={H - 12} fontSize="11" fill="var(--t2)" textAnchor="end">Higher risk</text>
        <text x={pad} y={pad - 16} fontSize="11" fill="var(--t2)">Net value a month</text>
        {points.map((p) => (
          <g key={p.id} style={{ cursor: onPick ? 'pointer' : 'default' }} onClick={() => onPick?.(p.id)} onMouseEnter={() => setActive(p)} onMouseLeave={() => setActive(null)}>
            <circle cx={X(p.x)} cy={Y(p.y)} r={active?.id === p.id ? 8 : 6} fill={colors[p.quadrant] ?? 'var(--tx)'} opacity={0.88}><title>{`${p.label}: ${p.quadrant}`}</title></circle>
          </g>
        ))}
      </svg>
      <div className="row between small muted" style={{ minHeight: 20 }}>
        <span>{active ? <><strong>{active.label}</strong> · {active.quadrant} · Net {Math.round(active.y).toLocaleString()}</> : 'Hover a dot to inspect, click to open agent.'}</span>
        <span>{points.length} agents plotted</span>
      </div>
    </div>
  );
}
