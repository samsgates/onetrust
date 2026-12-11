import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { brand } from '../lib/brand';
import { get, qs } from '../lib/api';
import { useSession } from '../lib/session';
import { useTheme } from '../lib/theme';
import { useApi } from '../lib/useApi';
import { Icon } from './icons';

const NAV: { to: string; label: string; icon: string; perm?: string }[] = [
  { to: '/', label: 'Overview', icon: 'overview' },
  { to: '/intake', label: 'Intake', icon: 'intake', perm: 'intake:read' },
  { to: '/agents', label: 'Agents', icon: 'agents', perm: 'agents:read' },
  { to: '/mcp', label: 'MCP servers', icon: 'mcp', perm: 'mcp:read' },
  { to: '/ledger', label: 'Value ledger', icon: 'ledger', perm: 'ledger:read' },
  { to: '/contracts', label: 'Contracts', icon: 'contract', perm: 'contracts:read' },
  { to: '/policies', label: 'Policies', icon: 'policies', perm: 'policies:read' },
  { to: '/compliance', label: 'Compliance', icon: 'compliance', perm: 'compliance:read' },
  { to: '/guardrails', label: 'Guardrails', icon: 'guardrails', perm: 'telemetry:read' },
  { to: '/observe', label: 'Observe', icon: 'observe', perm: 'telemetry:read' },
  { to: '/cost', label: 'Cost', icon: 'cost', perm: 'costs:read' },
  { to: '/change', label: 'Change actions', icon: 'change', perm: 'recommendations:read' },
  { to: '/portfolio', label: 'Portfolio', icon: 'portfolio', perm: 'portfolio:read' },
  { to: '/integrations', label: 'Integrations', icon: 'integrations', perm: 'connectors:read' },
  { to: '/inbox', label: 'Inbox', icon: 'inbox' },
  { to: '/admin', label: 'Admin', icon: 'admin', perm: 'audit:read' }
];

function SideNav({ unread }: { unread: number }) {
  const { me, can } = useSession();
  const region = me?.tenant?.region ? ` · ${me.tenant.region}` : '';
  return (
    <nav className="side" aria-label="Main">
      <div className="brand">
        <div className="brand-mark"><Icon name="check" /></div>
        <div className="stack" style={{ gap: 0 }}>
          <span className="brand-name">{brand.name}</span>
          {brand.workingName && <span className="brand-sub">Working name</span>}
        </div>
      </div>
      {NAV.filter((n) => !n.perm || can(n.perm) || (n.to === '/admin' && can('admin:users'))).map((n) => (
        <NavLink key={n.to} to={n.to} end={n.to === '/'} className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
          <Icon name={n.icon} /><span>{n.label}</span>{n.to === '/inbox' && unread > 0 && <span className="nav-badge">{unread}</span>}
        </NavLink>
      ))}
      <div className="side-foot">{me?.tenant?.name ?? 'Tenant'}{region}</div>
    </nav>
  );
}

function Search() {
  const [q, setQ] = useState('');
  const [res, setRes] = useState<any>(null);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  const nav = useNavigate();
  useEffect(() => {
    const fn = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); ref.current?.focus(); } };
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, []);
  useEffect(() => {
    if (q.trim().length < 2) { setRes(null); return; }
    const t = setTimeout(() => { get(`/v1/search${qs({ q })}`).then(setRes).catch(() => setRes(null)); }, 200);
    return () => clearTimeout(t);
  }, [q]);
  const go = (to: string) => { setOpen(false); setQ(''); nav(to); };
  const hits = res ? [
    ...(res.agents ?? []).map((a: any) => ({ to: `/agents/${a.id}`, label: a.name, kind: 'Agent' })),
    ...(res.policies ?? []).map((p: any) => ({ to: `/policies?key=${p.key}`, label: p.name || p.key, kind: 'Policy' })),
    ...(res.intake ?? []).map((i: any) => ({ to: `/intake?item=${i.id}`, label: `${i.ref} ${i.title}`, kind: 'Intake' })),
    ...(res.connectors ?? []).map((c: any) => ({ to: `/integrations?connector=${c.id}`, label: c.name, kind: 'Connector' }))
  ] : [];
  return (
    <label className="search">
      <Icon name="search" />
      <span className="sr-only">Search</span>
      <input ref={ref} type="search" placeholder="Search agents, policies, intake (Ctrl K)" value={q} onChange={(e) => { setQ(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)} onKeyDown={(e) => { if (e.key === 'Enter' && hits[0]) go(hits[0].to); }} />
      {open && q.length >= 2 && (
        <div className="search-results" role="listbox">
          {hits.length === 0 ? <div className="empty small">No matches</div> : hits.map((h) => (
            <a key={h.to + h.label} href={h.to} onMouseDown={(e) => { e.preventDefault(); go(h.to); }}><span className="muted small">{h.kind}</span> {h.label}</a>
          ))}
        </div>
      )}
    </label>
  );
}

export function TopBar({ title, sub, actions }: { title: string; sub?: ReactNode; actions?: ReactNode }) {
  const { me, signOut } = useSession();
  const { dark, toggle } = useTheme();
  const [menu, setMenu] = useState(false);
  const inbox = useApi<any>('/v1/inbox?limit=1');
  useEffect(() => { const h = () => inbox.reload(); window.addEventListener('inbox-changed', h); const t = window.setInterval(h, 60_000); return () => { window.removeEventListener('inbox-changed', h); window.clearInterval(t); }; }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const unread = (inbox.data?.counts ?? []).reduce((s: number, c: any) => s + (c.unread ?? 0), 0) + (inbox.data?.approvals?.length ?? 0);
  useEffect(() => { document.title = `${title} · ${brand.name}`; }, [title]);
  return (
    <header className="topbar">
      <div className="topbar-title"><h1>{title}</h1>{sub && <span className="sub">{sub}</span>}</div>
      {actions}
      <Search />
      <button type="button" className="btn sm" style={{ borderRadius: 999 }} onClick={toggle} aria-label="Switch theme"><Icon name={dark ? 'sun' : 'moon'} />{dark ? 'Light' : 'Dark'}</button>
      <Link to="/inbox" className="icon-btn" aria-label={`Notifications, ${unread} unread`}><Icon name="bell" />{unread > 0 && <span className="dot-badge" />}</Link>
      <div style={{ position: 'relative' }}>
        <button className="avatar" aria-label={`Signed in as ${me?.display_name ?? ''}`} onClick={() => setMenu((m) => !m)}>{(me?.display_name ?? '?').charAt(0).toUpperCase()}</button>
        {menu && (
          <div className="search-results" style={{ left: 'auto', right: 0, width: 240 }} onMouseLeave={() => setMenu(false)}>
            <div style={{ padding: '8px 10px' }}><strong>{me?.display_name}</strong><div className="muted small">{me?.email}</div><div className="muted small">{me?.roles.map((r) => r.role.replace(/_/g, ' ')).join(', ')}</div></div>
            <a href="/admin" onMouseDown={(e) => e.preventDefault()} onClick={() => setMenu(false)}>Settings</a>
            <a href="#" onClick={(e) => { e.preventDefault(); void signOut(); }}>Sign out</a>
          </div>
        )}
      </div>
    </header>
  );
}

export function Shell() {
  const inbox = useApi<any>('/v1/inbox?limit=1');
  useEffect(() => { const h = () => inbox.reload(); window.addEventListener('inbox-changed', h); const t = window.setInterval(h, 60_000); return () => { window.removeEventListener('inbox-changed', h); window.clearInterval(t); }; }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const unread = (inbox.data?.counts ?? []).reduce((s: number, c: any) => s + (c.unread ?? 0), 0) + (inbox.data?.approvals?.length ?? 0);
  return (
    <div className="shell">
      <SideNav unread={unread} />
      <div className="main"><Outlet /></div>
    </div>
  );
}

export function Page({ title, sub, actions, children }: { title: string; sub?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (<><TopBar title={title} sub={sub} actions={actions} /><main className="page">{children}</main></>);
}
