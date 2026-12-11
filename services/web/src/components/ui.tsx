import { useEffect, useState, type ReactNode } from 'react';
import type { ApiError } from '../lib/api';

export function Card({ title, actions, children, flush, className = '' }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; flush?: boolean; className?: string }) {
  return (
    <section className={`card${flush ? ' flush' : ''} ${className}`}>
      {(title || actions) && <div className="card-head">{typeof title === 'string' ? <h2>{title}</h2> : title}{actions && <div className="row">{actions}</div>}</div>}
      {children}
    </section>
  );
}

export function Stat({ label, value, note, tone, large }: { label: string; value: ReactNode; note?: ReactNode; tone?: 'pos' | 'neg' | 'warn'; large?: boolean }) {
  return (
    <div className="card stack" style={{ gap: 4 }}>
      <span className="stat-label">{label}</span>
      <span className={`stat-value${large ? ' lg' : ''}${tone ? ' ' + tone : ''}`}>{value}</span>
      {note && <span className="stat-note">{note}</span>}
    </div>
  );
}

export type Tone = 'pos' | 'neg' | 'warn' | 'info' | undefined;
export function Pill({ tone, children, dot = true }: { tone?: Tone; children: ReactNode; dot?: boolean }) {
  return <span className={`pill${tone ? ' ' + tone : ''}`}>{dot && <span className="dot" />}{children}</span>;
}

const STATUS_TONES: Record<string, Tone> = {
  'On target': 'pos', Active: 'pos', Healthy: 'pos', healthy: 'pos', approved: 'pos', Met: 'pos', met: 'pos', verified: 'pos', executed: 'pos', live: 'pos', completed: 'pos', enforce: 'info', allow: 'pos', ok: 'pos', succeeded: 'pos', Allowed: 'pos',
  Watch: 'warn', Estimated: 'info', 'Partly met': 'warn', partial: 'warn', Lagging: 'warn', degraded: 'warn', pending: 'warn', in_review: 'warn', pending_approval: 'warn', monitor: 'warn', Intake: 'info', Registered: 'info', Approved: 'info', redact: 'warn', route: 'info', throttle: 'warn', require_approval: 'warn', medium: 'warn', open: 'warn', planned: undefined, Restricted: 'warn', draft: undefined, executing: 'info', Discovered: 'info',
  'Below target': 'neg', Error: 'neg', error: 'neg', failed: 'neg', rejected: 'neg', Gap: 'neg', gap: 'neg', deny: 'neg', high: 'neg', critical: 'neg', Paused: 'neg', Retired: undefined, 'No contract': undefined, breached: 'neg', expired: 'neg',
  Suspended: 'neg', Rejected: 'neg', Blocked: 'neg', Unregistered: 'neg', Pending: 'warn', Uncatalogued: 'warn', low: undefined
};
export function StatusPill({ status, label }: { status: string | null | undefined; label?: string }) {
  if (!status) return <span className="muted">—</span>;
  const text = label ?? (status.includes('_') ? status.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()) : status.charAt(0).toUpperCase() + status.slice(1));
  return <Pill tone={STATUS_TONES[status]}>{text}</Pill>;
}

export function Loading({ rows = 3 }: { rows?: number }) {
  return <div className="stack" aria-busy="true" aria-label="Loading">{Array.from({ length: rows }, (_, i) => <div key={i} className="skeleton" style={{ width: `${90 - i * 12}%` }} />)}</div>;
}

export function ErrorBox({ error, onRetry }: { error: Error | ApiError | null; onRetry?: () => void }) {
  if (!error) return null;
  const status = (error as ApiError).status;
  return (
    <div className="banner neg" role="alert">
      <div className="stack" style={{ gap: 4, flex: 1 }}>
        <strong>{status === 403 ? 'You do not have access to this' : 'Something went wrong'}</strong>
        <span className="small">{error.message}</span>
      </div>
      {onRetry && <button className="btn sm" onClick={onRetry}>Try again</button>}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) { return <div className="empty">{children}</div>; }

export function Modal({ title, onClose, children, footer, wide }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const fn = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, [onClose]);
  return (
    <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`modal${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="row between"><h2>{title}</h2><button className="btn ghost sm" onClick={onClose} aria-label="Close">✕</button></div>
        {children}
        {footer && <div className="row" style={{ justifyContent: 'flex-end' }}>{footer}</div>}
      </div>
    </div>
  );
}

export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: { key: T; label: string }[]; value: T; onChange: (k: T) => void }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t) => <button key={t.key} role="tab" aria-selected={value === t.key} className={`tab${value === t.key ? ' active' : ''}`} onClick={() => onChange(t.key)}>{t.label}</button>)}
    </div>
  );
}

export function Chips<T extends string>({ options, value, onChange }: { options: { key: T; label: string }[]; value: T; onChange: (k: T) => void }) {
  return <div className="chips">{options.map((o) => <button key={o.key} className={`chip${value === o.key ? ' active' : ''}`} aria-pressed={value === o.key} onClick={() => onChange(o.key)}>{o.label}</button>)}</div>;
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small className="muted">{hint}</small>}</label>;
}

export function Bar({ value, tone }: { value: number; tone?: 'pos' | 'warn' | 'neg' }) {
  const v = Math.max(0, Math.min(1, value || 0));
  return <div className={`bar${tone ? ' ' + tone : ''}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(v * 100)}><span style={{ width: `${v * 100}%` }} /></div>;
}

/** Runs an async action with busy state and toasts errors through the caller. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const run = async <T,>(fn: () => Promise<T>, onError?: (e: Error) => void): Promise<T | undefined> => {
    setBusy(true);
    try { return await fn(); } catch (e) { onError?.(e as Error); return undefined; } finally { setBusy(false); }
  };
  return { busy, run };
}

export function Confirm({ title, body, confirmLabel, danger, onConfirm, onClose, requireText }: { title: string; body: ReactNode; confirmLabel: string; danger?: boolean; onConfirm: (text: string) => Promise<void> | void; onClose: () => void; requireText?: string }) {
  const [text, setText] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const ok = (!requireText || text === requireText);
  return (
    <Modal title={title} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className={`btn ${danger ? 'danger' : 'primary'}`} disabled={!ok || busy} onClick={async () => { setBusy(true); try { await onConfirm(requireText ? reason : text); onClose(); } finally { setBusy(false); } }}>{confirmLabel}</button>
    </>}>
      <div>{body}</div>
      {requireText && <>
        <Field label={`Type "${requireText}" to confirm`}><input className="input" value={text} onChange={(e) => setText(e.target.value)} autoFocus /></Field>
        <Field label="Reason (recorded in the audit log)"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      </>}
    </Modal>
  );
}
