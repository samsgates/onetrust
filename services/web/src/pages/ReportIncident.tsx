import { useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';
import { Page } from '../components/Layout';
import { Icon } from '../components/icons';
import { Card, Combobox, CopyButton, Field, StatusPill, type SelectOption } from '../components/ui';
import { ApiError, post } from '../lib/api';
import { brand } from '../lib/brand';
import { useSession } from '../lib/session';
import { useTheme } from '../lib/theme';
import { useApi } from '../lib/useApi';

export const INCIDENT_CATEGORY_LABELS: Record<string, string> = {
  algorithmic_discrimination: 'Unfair or discriminatory outcome',
  safety: 'Safety risk or harm to a person',
  privacy: 'Personal data exposed or misused',
  security: 'Security problem (prompt injection, data leak)',
  misleading_output: 'Wrong or misleading answer',
  unauthorized_action: 'Action the AI should not have taken',
  other: 'Something else'
};
export const INCIDENT_SEVERITY_LABELS: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High', critical: 'Critical (someone could be hurt)' };

/**
 * Anonymous calls go to the public routes with no credentials at all: no bearer token and no
 * cookies, so nothing ties the report to the signed-in user.
 */
async function anonymousCall<T>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method, credentials: 'omit', referrerPolicy: 'no-referrer',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  let json: any = null;
  try { json = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) throw new ApiError(res.status, json);
  return json as T;
}

interface Draft { category: string; severity: string; summary: string; description: string; occurred_on: string; agent_id: string; agent_hint: string }
const EMPTY: Draft = { category: '', severity: 'medium', summary: '', description: '', occurred_on: '', agent_id: '', agent_hint: '' };

function ReportForm({ tenant, signedIn }: { tenant: string; signedIn: boolean }) {
  const [f, setF] = useState<Draft>(EMPTY);
  const [anonymous, setAnonymous] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState<{ ref: string; receipt?: string; anonymous: boolean } | null>(null);
  const agents = useApi<any>(signedIn ? '/v1/agents?limit=500&sort=name' : null);
  const agentOptions = useMemo<SelectOption[]>(() => (agents.data?.items ?? []).map((a: any) => ({ value: a.agent_id, label: a.name })), [agents.data]);
  const today = new Date().toISOString().slice(0, 10);
  const valid = f.category && f.summary.trim() && f.description.trim();

  const submit = async () => {
    setBusy(true); setError('');
    const body = {
      category: f.category, severity: f.severity, summary: f.summary.trim(), description: f.description.trim(),
      occurred_on: f.occurred_on || null, agent_id: f.agent_id || null, agent_hint: f.agent_hint.trim() || null
    };
    try {
      if (anonymous) {
        const r = await anonymousCall<any>('/v1/public/incident-reports', 'POST', { ...body, tenant });
        setDone({ ref: r.ref, receipt: r.receipt, anonymous: true });
      } else {
        const r = await post<any>('/v1/incident-reports', body);
        setDone({ ref: r.ref, anonymous: false });
      }
      setF(EMPTY);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <Card>
        <div className="stack lg">
          <h3>Report {done.ref} received</h3>
          {done.anonymous ? <>
            <p>Your report was sent anonymously. We did not record your name, account, or address.</p>
            <p>To check on it later, keep this receipt code. It is shown only once.</p>
            <div className="row" style={{ gap: 8 }}><code className="mono" style={{ fontSize: 18 }}>{done.receipt}</code><CopyButton text={done.receipt!} /></div>
          </> : <p>The compliance team can see that you sent it and may contact you.</p>}
          <div><button className="btn" onClick={() => setDone(null)}>Report another incident</button></div>
        </div>
      </Card>
    );
  }

  return (
    <Card>
      <div className="stack lg">
        {signedIn && (
          <Field label="Who is reporting" hint={anonymous ? 'Your name, account and address are not stored. Keep the receipt code to follow up.' : 'Your name is attached so the team can follow up with you.'}>
            <select className="input" value={anonymous ? 'anon' : 'named'} onChange={(e) => setAnonymous(e.target.value === 'anon')}>
              <option value="anon">Report anonymously</option>
              <option value="named">Report with my name</option>
            </select>
          </Field>
        )}
        <Field label="What happened?">
          <select className="input" value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>
            <option value="">Choose a type</option>
            {Object.entries(INCIDENT_CATEGORY_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </Field>
        <Field label="How serious is it?">
          <select className="input" value={f.severity} onChange={(e) => setF({ ...f, severity: e.target.value })}>
            {Object.entries(INCIDENT_SEVERITY_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </Field>
        {signedIn && agentOptions.length > 0
          ? <Field label="Which AI system? (optional)"><Combobox value={f.agent_id} onChange={(v) => setF({ ...f, agent_id: v })} options={agentOptions} placeholder="Search agents…" ariaLabel="Agent" /></Field>
          : <Field label="Which AI system? (optional)"><input className="input" maxLength={200} value={f.agent_hint} onChange={(e) => setF({ ...f, agent_hint: e.target.value })} placeholder="For example, the HR chatbot" /></Field>}
        <Field label="Short summary"><input className="input" maxLength={200} value={f.summary} onChange={(e) => setF({ ...f, summary: e.target.value })} /></Field>
        <Field label="Details" hint={anonymous ? 'Leave out anything that would identify you if you want to stay anonymous.' : undefined}>
          <textarea className="input" rows={6} maxLength={20000} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
        </Field>
        <Field label="When did it happen? (optional)"><input className="input" type="date" max={today} value={f.occurred_on} onChange={(e) => setF({ ...f, occurred_on: e.target.value })} /></Field>
        {error && <div className="banner warn small">{error}</div>}
        <div><button className="btn primary" disabled={!valid || busy} onClick={submit}>{busy ? 'Sending…' : 'Send report'}</button></div>
      </div>
    </Card>
  );
}

function StatusCheck({ tenant }: { tenant: string }) {
  const [receipt, setReceipt] = useState('');
  const [res, setRes] = useState<any>(null);
  const [error, setError] = useState('');
  return (
    <Card title="Check a report">
      <div className="stack">
        <Field label="Receipt code"><input className="input mono" value={receipt} onChange={(e) => setReceipt(e.target.value.trim())} /></Field>
        <div><button className="btn" disabled={receipt.length < 8} onClick={async () => {
          setError(''); setRes(null);
          try { setRes(await anonymousCall('/v1/public/incident-reports/status', 'POST', { tenant, receipt })); } catch (e) { setError((e as ApiError).status === 404 ? 'No report matches that code.' : (e as Error).message); }
        }}>Check status</button></div>
        {error && <span className="small neg">{error}</span>}
        {res && <div className="stack">
          <div className="row" style={{ gap: 8 }}><strong>{res.ref}</strong><StatusPill status={res.status} /></div>
          {res.reporter_note && <p>{res.reporter_note}</p>}
        </div>}
      </div>
    </Card>
  );
}

/** In-app page: signed-in users choose anonymous or named. */
export default function ReportIncident() {
  const { me } = useSession();
  const tenant = me?.tenant?.slug ?? '';
  const link = tenant ? `${location.origin}/report/${tenant}` : '';
  return (
    <Page title="Report an AI incident" sub="Tell the compliance team about harm, unfair outcomes, or unsafe behaviour from any AI system. You can stay anonymous.">
      <div className="grid g-2-1">
        <ReportForm tenant={tenant} signedIn />
        <div className="stack lg">
          <StatusCheck tenant={tenant} />
          {link && <Card title="Share the public form">
            <div className="stack">
              <span className="small muted">People without an account, such as contractors or customers, can report here.</span>
              <div className="row" style={{ gap: 8 }}><code className="mono small" style={{ wordBreak: 'break-all' }}>{link}</code><CopyButton text={link} /></div>
            </div>
          </Card>}
        </div>
      </div>
    </Page>
  );
}

/** Public page at /report/:tenant, no sign-in. Every report from here is anonymous. */
export function PublicReportIncident() {
  const { tenant = '' } = useParams();
  const { dark, toggle } = useTheme();
  const [info, setInfo] = useState<{ tenant_name: string } | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    anonymousCall<any>(`/v1/public/incident-reporting/${encodeURIComponent(tenant)}`, 'GET').then(setInfo).catch(() => setMissing(true));
  }, [tenant]);
  return (
    <div className="page" style={{ maxWidth: 760, margin: '0 auto' }}>
      <div className="stack lg">
        <div className="row between">
          <div className="row" style={{ gap: 10 }}>
            <div className="brand-mark"><Icon name="check" /></div>
            <strong>{info?.tenant_name ?? brand.name}</strong>
          </div>
          <button className="btn sm" onClick={toggle} aria-label="Switch theme"><Icon name={dark ? 'sun' : 'moon'} />{dark ? 'Light' : 'Dark'}</button>
        </div>
        <div className="stack">
          <h1 style={{ fontSize: 26 }}>Report an AI incident</h1>
          <p className="muted">Tell us about harm, unfair outcomes, or unsafe behaviour from one of our AI systems. This form is anonymous: we do not record your name, account, or address.</p>
        </div>
        {missing ? <Card><p>This reporting form is not available. Check the link with the organisation that shared it.</p></Card> : <>
          <ReportForm tenant={tenant} signedIn={false} />
          <StatusCheck tenant={tenant} />
        </>}
      </div>
    </div>
  );
}
