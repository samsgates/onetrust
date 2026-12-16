import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { brand } from '../lib/brand';
import { get, qs } from '../lib/api';
import { useSession } from '../lib/session';
import { useTheme } from '../lib/theme';
import { useApi } from '../lib/useApi';
import { Icon } from './icons';

interface NavGroup {
  section: string;
  items: { to: string; label: string; icon: string; perm?: string }[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    section: 'Workspace',
    items: [
      { to: '/', label: 'Overview', icon: 'overview' },
      { to: '/inbox', label: 'Inbox', icon: 'inbox' },
    ],
  },
  {
    section: 'Registry',
    items: [
      { to: '/intake', label: 'Intake', icon: 'intake', perm: 'intake:read' },
      { to: '/agents', label: 'Agents', icon: 'agents', perm: 'agents:read' },
      { to: '/mcp', label: 'MCP servers', icon: 'mcp', perm: 'mcp:read' },
      { to: '/discovery', label: 'Shadow AI', icon: 'radar', perm: 'discovery:resolve' },
    ],
  },
  {
    section: 'Governance',
    items: [
      { to: '/policies', label: 'Policies', icon: 'policies', perm: 'policies:read' },
      { to: '/compliance', label: 'Compliance', icon: 'compliance', perm: 'compliance:read' },
      { to: '/guardrails', label: 'Guardrails', icon: 'guardrails', perm: 'telemetry:read' },
    ],
  },
  {
    section: 'Operations',
    items: [
      { to: '/live', label: 'Live monitor', icon: 'live', perm: 'telemetry:read' },
      { to: '/observe', label: 'Observe', icon: 'observe', perm: 'telemetry:read' },
      { to: '/change', label: 'Change actions', icon: 'change', perm: 'recommendations:read' },
      { to: '/integrations', label: 'Integrations', icon: 'integrations', perm: 'connectors:read' },
    ],
  },
  {
    section: 'Value & Finance',
    items: [
      { to: '/ledger', label: 'Value ledger', icon: 'ledger', perm: 'ledger:read' },
      { to: '/contracts', label: 'Contracts', icon: 'contract', perm: 'contracts:read' },
      { to: '/cost', label: 'Cost', icon: 'cost', perm: 'costs:read' },
      { to: '/portfolio', label: 'Portfolio', icon: 'portfolio', perm: 'portfolio:read' },
    ],
  },
  {
    section: 'System',
    items: [
      { to: '/admin', label: 'Admin', icon: 'admin', perm: 'audit:read' },
    ],
  },
];

interface ShellCtxValue { unread: number; toggleNav: () => void }
const ShellCtx = createContext<ShellCtxValue>({ unread: 0, toggleNav: () => {} });

function SideNav({ unread, open, onClose }: { unread: number; open: boolean; onClose: () => void }) {
  const { me, can } = useSession();
  const region = me?.tenant?.region ? ` · ${me.tenant.region}` : '';
  return (
    <>
      {open && <div className="side-backdrop" onClick={onClose} />}
      <nav className={`side${open ? ' open' : ''}`} aria-label="Main">
        <div className="brand">
          <div className="brand-mark"><Icon name="check" /></div>
          <div className="stack" style={{ gap: 0 }}>
            <span className="brand-name">{brand.name}</span>
            {brand.workingName && <span className="brand-sub">Working name</span>}
          </div>
        </div>
        {NAV_GROUPS.map((g) => {
          const visible = g.items.filter((n) => !n.perm || can(n.perm) || (n.to === '/admin' && can('admin:users')));
          if (!visible.length) return null;
          return (
            <div key={g.section}>
              <div className="nav-section">{g.section}</div>
              {visible.map((n) => (
                <NavLink key={n.to} to={n.to} end={n.to === '/'} onClick={onClose} className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
                  <Icon name={n.icon} /><span>{n.label}</span>{n.to === '/inbox' && unread > 0 && <span className="nav-badge">{unread}</span>}
                </NavLink>
              ))}
            </div>
          );
        })}
        <div className="side-foot">{me?.tenant?.name ?? 'Tenant'}{region}</div>
      </nav>
    </>
  );
}

function Search() {
  const [q, setQ] = useState('');
  const [res, setRes] = useState<any>(null);
  const [searching, setSearching] = useState(false);
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const ref = useRef<HTMLInputElement>(null);
  const nav = useNavigate();
  useEffect(() => {
    const fn = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); ref.current?.focus(); } };
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, []);
  useEffect(() => {
    if (q.trim().length < 2) { setRes(null); setSearching(false); return; }
    setSearching(true);
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      get(`/v1/search${qs({ q })}`, ctrl.signal)
        .then((d) => { setRes(d); setHi(0); })
        .catch((e) => { if (e?.name !== 'AbortError') setRes(null); })
        .finally(() => setSearching(false));
    }, 200);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [q]);
  const go = (to: string) => { setOpen(false); setQ(''); setHi(0); nav(to); };
  const hits = res ? [
    ...(res.agents ?? []).map((a: any) => ({ to: `/agents/${a.id}`, label: a.name, kind: 'Agent' })),
    ...(res.mcp_servers ?? []).map((m: any) => ({ to: `/mcp/${m.id}`, label: m.name, kind: 'MCP' })),
    ...(res.policies ?? []).map((p: any) => ({ to: `/policies?key=${encodeURIComponent(p.key)}`, label: p.name || p.key, kind: 'Policy' })),
    ...(res.intake ?? []).map((i: any) => ({ to: `/intake?item=${encodeURIComponent(i.id)}`, label: `${i.ref} ${i.title}`, kind: 'Intake' })),
    ...(res.connectors ?? []).map((c: any) => ({ to: `/integrations?connector=${encodeURIComponent(c.id)}`, label: c.name, kind: 'Connector' }))
  ] : [];
  return (
    <label className="search">
      <Icon name="search" />
      <span className="sr-only">Search</span>
      <input
        ref={ref}
        type="search"
        placeholder="Search agents, MCP, policies, intake (Ctrl K)"
        value={q}
        onChange={(e) => { setQ(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && hits.length) { e.preventDefault(); setHi((i) => (i + 1) % hits.length); }
          else if (e.key === 'ArrowUp' && hits.length) { e.preventDefault(); setHi((i) => (i - 1 + hits.length) % hits.length); }
          else if (e.key === 'Enter' && hits[hi]) { e.preventDefault(); go(hits[hi].to); }
          else if (e.key === 'Escape') { setOpen(false); ref.current?.blur(); }
        }}
      />
      {open && q.trim().length >= 2 && (
        <div className="search-results" role="listbox">
          {searching ? <div className="empty small">Searching…</div>
            : hits.length === 0 ? <div className="empty small">No matches</div>
            : hits.map((h, i) => (
              <a key={h.to + h.label} href={h.to} className={i === hi ? 'active' : undefined} onMouseEnter={() => setHi(i)} onMouseDown={(e) => { e.preventDefault(); go(h.to); }}>
                <span className="muted small">{h.kind}</span> {h.label}
              </a>
            ))}
        </div>
      )}
    </label>
  );
}

export function TopBar({ title, sub, actions }: { title: string; sub?: ReactNode; actions?: ReactNode }) {
  const { me, signOut } = useSession();
  const { dark, toggle } = useTheme();
  const { unread, toggleNav } = useContext(ShellCtx);
  const [menu, setMenu] = useState(false);
  useEffect(() => { document.title = `${title} · ${brand.name}`; }, [title]);
  return (
    <header className="topbar">
      <button type="button" className="icon-btn mobile-menu-btn" aria-label="Open menu" onClick={toggleNav}><Icon name="menu" /></button>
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
            <Link to="/admin" onClick={() => setMenu(false)}>Settings</Link>
            <a href="#signout" onClick={(e) => { e.preventDefault(); setMenu(false); void signOut(); }}>Sign out</a>
          </div>
        )}
      </div>
    </header>
  );
}

export function Shell() {
  const inbox = useApi<any>('/v1/inbox?limit=1');
  const [navOpen, setNavOpen] = useState(false);
  useEffect(() => {
    const h = () => inbox.reload();
    window.addEventListener('inbox-changed', h);
    const t = window.setInterval(h, 60_000);
    return () => { window.removeEventListener('inbox-changed', h); window.clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const unread = (inbox.data?.counts ?? []).reduce((s: number, c: any) => s + (c.unread ?? 0), 0) + (inbox.data?.approvals?.length ?? 0);
  return (
    <ShellCtx.Provider value={{ unread, toggleNav: () => setNavOpen((o) => !o) }}>
      <div className="shell">
        <SideNav unread={unread} open={navOpen} onClose={() => setNavOpen(false)} />
        <div className="main"><Outlet /></div>
      </div>
    </ShellCtx.Provider>
  );
}

export function Page({ title, sub, actions, children }: { title: string; sub?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (<><TopBar title={title} sub={sub} actions={actions} /><main className="page">{children}</main></>);
}
