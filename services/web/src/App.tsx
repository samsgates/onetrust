import { lazy, Suspense, useCallback } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { Shell } from './components/Layout';
import { Loading } from './components/ui';
import { patch } from './lib/api';
import { SessionProvider, useSession } from './lib/session';
import { ThemeProvider, type ThemePref } from './lib/theme';
import { ToastProvider } from './lib/toast';
import { SignIn } from './pages/SignIn';

const Overview = lazy(() => import('./pages/Overview'));
const Agents = lazy(() => import('./pages/Agents'));
const AgentDetail = lazy(() => import('./pages/AgentDetail'));
const Ledger = lazy(() => import('./pages/Ledger'));
const Contracts = lazy(() => import('./pages/Contracts'));
const ContractNew = lazy(() => import('./pages/ContractNew'));
const Intake = lazy(() => import('./pages/Intake'));
const Policies = lazy(() => import('./pages/Policies'));
const Compliance = lazy(() => import('./pages/Compliance'));
const Guardrails = lazy(() => import('./pages/Guardrails'));
const Observe = lazy(() => import('./pages/Observe'));
const LiveMonitor = lazy(() => import('./pages/LiveMonitor'));
const Cost = lazy(() => import('./pages/Cost'));
const Change = lazy(() => import('./pages/Change'));
const Portfolio = lazy(() => import('./pages/Portfolio'));
const Integrations = lazy(() => import('./pages/Integrations'));
const Inbox = lazy(() => import('./pages/Inbox'));
const Admin = lazy(() => import('./pages/Admin'));
const ReportIncident = lazy(() => import('./pages/ReportIncident'));
const PublicReportIncident = lazy(() => import('./pages/ReportIncident').then((m) => ({ default: m.PublicReportIncident })));
const McpServers = lazy(() => import('./pages/McpServers'));
const McpServerDetail = lazy(() => import('./pages/McpServerDetail'));
const TraceDetail = lazy(() => import('./pages/TraceDetail').then((m) => ({ default: m.TraceDetail })));
const SessionDetail = lazy(() => import('./pages/TraceDetail').then((m) => ({ default: m.SessionDetail })));

function Guarded() {
  const { me, ready } = useSession();
  const loc = useLocation();
  if (!ready) return <div className="page"><Loading /></div>;
  if (!me) return <Navigate to={`/signin?next=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;
  return <Shell />;
}

function Routed() {
  return (
    <Suspense fallback={<div className="page"><Loading /></div>}>
      <Routes>
        <Route path="/signin" element={<SignIn />} />
        <Route path="/report/:tenant" element={<PublicReportIncident />} />
        <Route element={<Guarded />}>
          <Route index element={<Overview />} />
          <Route path="agents" element={<Agents />} />
          <Route path="agents/:id" element={<AgentDetail />} />
          <Route path="agents/:id/ledger" element={<Ledger />} />
          <Route path="mcp" element={<McpServers />} />
          <Route path="mcp/:id" element={<McpServerDetail />} />
          <Route path="ledger" element={<Ledger />} />
          <Route path="contracts" element={<Contracts />} />
          <Route path="contracts/new" element={<ContractNew />} />
          <Route path="intake" element={<Intake />} />
          <Route path="policies" element={<Policies />} />
          <Route path="compliance" element={<Compliance />} />
          <Route path="report-incident" element={<ReportIncident />} />
          <Route path="guardrails" element={<Guardrails />} />
          <Route path="live" element={<LiveMonitor />} />
          <Route path="observe" element={<Observe />} />
          <Route path="observe/traces/:traceId" element={<TraceDetail />} />
          <Route path="observe/sessions/:sessionId" element={<SessionDetail />} />
          <Route path="cost" element={<Cost />} />
          <Route path="change" element={<Change />} />
          <Route path="portfolio" element={<Portfolio />} />
          <Route path="integrations" element={<Integrations />} />
          <Route path="inbox" element={<Inbox />} />
          <Route path="admin" element={<Admin />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </Suspense>
  );
}

function Themed() {
  const { me } = useSession();
  // Persist the theme choice per user (FR-ADM-04); sync server preference on sign-in.
  const onChange = useCallback((p: ThemePref) => { if (me) void patch('/v1/me/preferences', { theme: p }).catch(() => {}); }, [me]);
  return <ThemeProvider serverPref={(me as any)?.theme ?? null} onChange={onChange}><ToastProvider><Routed /></ToastProvider></ThemeProvider>;
}

export function App() {
  return <BrowserRouter><SessionProvider><Themed /></SessionProvider></BrowserRouter>;
}
