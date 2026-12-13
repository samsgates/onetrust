import { isValidElement, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ApiError } from '../lib/api';
import { SECRET_SCHEME_OPTIONS } from '../lib/options';
import { Icon } from './icons';

export interface SelectOption {
  value: string;
  label?: string;
  hint?: string;
}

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
  'On target': 'pos', Active: 'pos', active: 'pos', Healthy: 'pos', healthy: 'pos', approved: 'pos', Met: 'pos', met: 'pos', verified: 'pos', executed: 'pos', live: 'pos', completed: 'pos', running: 'info', enforce: 'info', allow: 'pos', ok: 'pos', succeeded: 'pos', Allowed: 'pos',
  Watch: 'warn', Estimated: 'info', 'Partly met': 'warn', partial: 'warn', Lagging: 'warn', degraded: 'warn', pending: 'warn', in_review: 'warn', pending_approval: 'warn', monitor: 'warn', Intake: 'info', Registered: 'info', Approved: 'info', redact: 'warn', route: 'info', throttle: 'warn', require_approval: 'warn', medium: 'warn', open: 'warn', planned: undefined, Restricted: 'warn', draft: undefined, executing: 'info', Discovered: 'info', undeclared: 'warn', unused: 'warn',
  'Below target': 'neg', Error: 'neg', error: 'neg', failed: 'neg', rejected: 'neg', Gap: 'neg', gap: 'neg', deny: 'neg', high: 'neg', critical: 'neg', Paused: 'neg', Retired: undefined, disabled: 'neg', stopped: 'warn', closed: undefined, superseded: undefined, 'No contract': undefined, breached: 'neg', expired: 'neg',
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
  return <div className="chips">{options.map((o) => <button key={o.key} type="button" className={`chip${value === o.key ? ' active' : ''}`} aria-pressed={value === o.key} onClick={() => onChange(o.key)}>{o.label}</button>)}</div>;
}

const NATIVE_CONTROLS = new Set(['input', 'select', 'textarea']);
export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  const isNative = isValidElement(children) && typeof children.type === 'string' && NATIVE_CONTROLS.has(children.type);
  if (isNative) {
    return <label className="field"><span>{label}</span>{children}{hint && <small className="muted">{hint}</small>}</label>;
  }
  return <div className="field"><span>{label}</span>{children}{hint && <small className="muted">{hint}</small>}</div>;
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

/** Searchable single-select dropdown with optional custom value entry. */
export function Combobox({
  value, onChange, options, placeholder = 'Select…', allowCustom = false, clearable = true, disabled = false, ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  allowCustom?: boolean;
  clearable?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [hi, setHi] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  const selectedOpt = useMemo(() => options.find((o) => o.value === value), [options, value]);
  const displayValue = open ? query : (selectedOpt?.label ?? value);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) =>
      o.value.toLowerCase().includes(q)
      || (o.label ?? '').toLowerCase().includes(q)
      || (o.hint ?? '').toLowerCase().includes(q)
    );
  }, [options, query]);

  const trimmed = query.trim();
  const showCustom = allowCustom && trimmed.length > 0 && !options.some((o) => o.value.toLowerCase() === trimmed.toLowerCase());
  const totalCount = filtered.length + (showCustom ? 1 : 0);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [open]);

  useEffect(() => { setHi(0); }, [query, open]);

  const pick = (v: string) => {
    onChange(v);
    setQuery('');
    setOpen(false);
  };

  return (
    <div className="combo" ref={wrapRef}>
      <div className={`combo-box${disabled ? ' disabled' : ''}`} onClick={() => { if (!disabled) { setOpen(true); inputRef.current?.focus(); } }}>
        <input
          ref={inputRef}
          className="combo-input"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-label={ariaLabel}
          disabled={disabled}
          placeholder={selectedOpt?.label || value || placeholder}
          value={displayValue}
          onFocus={() => { if (!disabled) { setOpen(true); setQuery(''); } }}
          onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setHi((i) => (totalCount ? (i + 1) % totalCount : 0)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setOpen(true); setHi((i) => (totalCount ? (i - 1 + totalCount) % totalCount : 0)); }
            else if (e.key === 'Enter' && open) {
              e.preventDefault();
              if (hi < filtered.length) pick(filtered[hi].value);
              else if (showCustom) pick(trimmed);
            } else if (e.key === 'Escape') {
              e.stopPropagation();
              setOpen(false);
              setQuery('');
            }
          }}
        />
        {clearable && value && !disabled && (
          <button type="button" className="combo-caret" aria-label="Clear selection" onClick={(e) => { e.stopPropagation(); onChange(''); setQuery(''); }}>
            <Icon name="close" size={14} />
          </button>
        )}
        <button type="button" className="combo-caret" aria-label="Toggle options" disabled={disabled} onClick={(e) => { e.stopPropagation(); if (!disabled) { setOpen((o) => !o); if (!open) { setQuery(''); inputRef.current?.focus(); } } }}>
          <Icon name="chevron" size={15} />
        </button>
      </div>
      {open && !disabled && (
        <div className="combo-menu" role="listbox" id={listId}>
          {filtered.map((o, idx) => (
            <button
              key={o.value}
              type="button"
              role="option"
              aria-selected={o.value === value}
              className={`combo-opt${idx === hi ? ' hi' : ''}${o.value === value ? ' selected' : ''}`}
              onMouseDown={(e) => { e.preventDefault(); pick(o.value); }}
              onMouseEnter={() => setHi(idx)}
            >
              <span>{o.label ?? o.value}</span>
              {o.hint && <span className="combo-opt-hint">{o.hint}</span>}
            </button>
          ))}
          {showCustom && (
            <button
              type="button"
              role="option"
              aria-selected={false}
              className={`combo-opt${hi === filtered.length ? ' hi' : ''}`}
              onMouseDown={(e) => { e.preventDefault(); pick(trimmed); }}
              onMouseEnter={() => setHi(filtered.length)}
            >
              <span>Use “{trimmed}”</span>
              <span className="combo-opt-hint">Custom value</span>
            </button>
          )}
          {totalCount === 0 && <div className="combo-empty">No matching options</div>}
        </div>
      )}
    </div>
  );
}

/** Searchable multi-select dropdown displaying selected items as removable chips. */
export function MultiSelect({
  values, onChange, options, placeholder = 'Select options…', allowCustom = false, disabled = false, ariaLabel,
}: {
  values: string[];
  onChange: (values: string[]) => void;
  options: SelectOption[];
  placeholder?: string;
  allowCustom?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [hi, setHi] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  const labelByValue = useMemo(() => new Map(options.map((o) => [o.value, o.label ?? o.value])), [options]);
  const selectedSet = useMemo(() => new Set(values), [values]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return options.filter((o) => !q || o.value.toLowerCase().includes(q) || (o.label ?? '').toLowerCase().includes(q) || (o.hint ?? '').toLowerCase().includes(q));
  }, [options, query]);

  const trimmed = query.trim();
  const showCustom = allowCustom && trimmed.length > 0 && !selectedSet.has(trimmed) && !options.some((o) => o.value.toLowerCase() === trimmed.toLowerCase());
  const totalCount = filtered.length + (showCustom ? 1 : 0);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [open]);

  useEffect(() => { setHi(0); }, [query, open]);

  const toggle = (v: string) => {
    if (selectedSet.has(v)) onChange(values.filter((x) => x !== v));
    else onChange([...values, v]);
    setQuery('');
  };

  return (
    <div className="combo" ref={wrapRef}>
      <div className={`combo-box multiselect-box${disabled ? ' disabled' : ''}`} onClick={() => { if (!disabled) { setOpen(true); inputRef.current?.focus(); } }}>
        {values.map((v) => (
          <span key={v} className="chip-tag">
            <span>{labelByValue.get(v) ?? v}</span>
            {!disabled && (
              <button type="button" aria-label={`Remove ${labelByValue.get(v) ?? v}`} onClick={(e) => { e.stopPropagation(); onChange(values.filter((x) => x !== v)); }}>
                ×
              </button>
            )}
          </span>
        ))}
        <input
          ref={inputRef}
          className="combo-input"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-label={ariaLabel}
          disabled={disabled}
          placeholder={values.length === 0 ? placeholder : 'Add more…'}
          value={query}
          onFocus={() => { if (!disabled) setOpen(true); }}
          onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setHi((i) => (totalCount ? (i + 1) % totalCount : 0)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setOpen(true); setHi((i) => (totalCount ? (i - 1 + totalCount) % totalCount : 0)); }
            else if (e.key === 'Enter' || (allowCustom && e.key === ',' && trimmed)) {
              if (open || (allowCustom && trimmed)) {
                e.preventDefault();
                if (e.key === ',' && allowCustom && trimmed) { toggle(trimmed); }
                else if (hi < filtered.length) toggle(filtered[hi].value);
                else if (showCustom) toggle(trimmed);
              }
            } else if (e.key === 'Backspace' && !query && values.length > 0) {
              onChange(values.slice(0, -1));
            } else if (e.key === 'Escape') {
              e.stopPropagation();
              setOpen(false);
              setQuery('');
            }
          }}
        />
        <button type="button" className="combo-caret" aria-label="Toggle options" disabled={disabled} onClick={(e) => { e.stopPropagation(); if (!disabled) setOpen((o) => !o); }}>
          <Icon name="chevron" size={15} />
        </button>
      </div>
      {open && !disabled && (
        <div className="combo-menu" role="listbox" aria-multiselectable="true" id={listId}>
          {filtered.map((o, idx) => {
            const checked = selectedSet.has(o.value);
            return (
              <button
                key={o.value}
                type="button"
                role="option"
                aria-selected={checked}
                className={`combo-opt${idx === hi ? ' hi' : ''}${checked ? ' selected' : ''}`}
                onMouseDown={(e) => { e.preventDefault(); toggle(o.value); }}
                onMouseEnter={() => setHi(idx)}
              >
                <span className="row" style={{ gap: 8 }}>
                  <span style={{ width: 16, display: 'inline-flex', justifyContent: 'center', color: checked ? 'var(--pos)' : 'var(--t2)' }}>{checked ? '✓' : ''}</span>
                  <span>{o.label ?? o.value}</span>
                </span>
                {o.hint && <span className="combo-opt-hint">{o.hint}</span>}
              </button>
            );
          })}
          {showCustom && (
            <button
              type="button"
              role="option"
              aria-selected={false}
              className={`combo-opt${hi === filtered.length ? ' hi' : ''}`}
              onMouseDown={(e) => { e.preventDefault(); toggle(trimmed); }}
              onMouseEnter={() => setHi(filtered.length)}
            >
              <span>+ Add “{trimmed}”</span>
              <span className="combo-opt-hint">Custom</span>
            </button>
          )}
          {totalCount === 0 && <div className="combo-empty">No matching options</div>}
        </div>
      )}
    </div>
  );
}

/** Secret reference picker with a store scheme dropdown + path input (e.g. vault://secret/path). */
export function SecretRefInput({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  const matched = SECRET_SCHEME_OPTIONS.find((s) => value.startsWith(s.value));
  const [scheme, setScheme] = useState<string>(matched?.value ?? 'vault://');
  useEffect(() => {
    if (matched && matched.value !== scheme) setScheme(matched.value);
  }, [matched, scheme]);
  const path = matched ? value.slice(matched.value.length) : value;
  const activeOpt = SECRET_SCHEME_OPTIONS.find((s) => s.value === scheme) ?? SECRET_SCHEME_OPTIONS[0];
  return (
    <div className="secret-ref">
      <select
        className="input"
        aria-label="Secret store"
        value={scheme}
        onChange={(e) => {
          const next = e.target.value;
          setScheme(next);
          if (path.trim()) onChange(`${next}${path}`);
        }}
      >
        {SECRET_SCHEME_OPTIONS.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
      </select>
      <input
        className="input mono"
        value={path}
        placeholder={placeholder ?? activeOpt.hint}
        onChange={(e) => {
          const v = e.target.value;
          const pasted = SECRET_SCHEME_OPTIONS.find((s) => v.startsWith(s.value));
          if (pasted) {
            setScheme(pasted.value);
            onChange(v);
          } else {
            onChange(v.trim() ? `${scheme}${v}` : '');
          }
        }}
      />
    </div>
  );
}

/** Copy-to-clipboard button with instant visual confirmation. */
export function CopyButton({ text, label = 'Copy', className = 'btn sm', onCopied }: { text: string; label?: string; className?: string; onCopied?: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopied(true);
      onCopied?.();
      window.setTimeout(() => setCopied(false), 1800);
    } catch { /* ignore */ }
  };
  return (
    <button type="button" className={className} onClick={() => void copy()}>
      <Icon name={copied ? 'check' : 'copy'} size={14} />
      {copied ? 'Copied' : label}
    </button>
  );
}
