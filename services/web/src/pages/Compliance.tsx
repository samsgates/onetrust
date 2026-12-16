import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Page } from '../components/Layout';
import { Bar, Card, Chips, Combobox, CopyButton, Empty, ErrorBox, Field, Loading, Modal, Pill, Stat, StatusPill, type SelectOption } from '../components/ui';
import { download, patch, post } from '../lib/api';
import { INCIDENT_CATEGORY_LABELS } from './ReportIncident';
import { date, dateTime, num, pct, platformLabel } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

const FW: Record<string, string> = {
  EU_AI_ACT: 'EU AI Act', ISO_42001: 'ISO/IEC 42001', NIST_AI_RMF: 'NIST AI RMF', ISO_23894: 'ISO/IEC 23894',
  COLORADO_ADMT: 'Colorado ADMT law', CALIFORNIA_AI: 'California AI laws'
};
/** Frameworks that only apply to agents assessed for a US state; shown even when no agent is in scope. */
const STATE_FW = ['COLORADO_ADMT', 'CALIFORNIA_AI'];

export default function Compliance() {
  const summary = useApi<any>('/v1/compliance/summary');
  const controls = useApi<any>('/v1/compliance/controls');
  const packs = useApi<any>('/v1/evidence-packs');
  const recert = useApi<any>('/v1/findings?type=recertification_due&status=open,acknowledged');
  const [fw, setFw] = useState('EU_AI_ACT');
  const [gen, setGen] = useState(false);
  const { can } = useSession();
  const toast = useToast();
  const s = summary.data;
  const frameworks: [string, any][] = s ? [...Object.entries<any>(s.frameworks), ...STATE_FW.filter((k) => !s.frameworks[k]).map((k) => [k, null] as [string, any])] : [];
  return (
    <Page title="Compliance" sub="Controls mapped to frameworks, with evidence collected from the registry, policies and runtime"
      actions={can('evidence:generate') && <button className="btn primary" onClick={() => setGen(true)}>Generate evidence pack</button>}>
      <ErrorBox error={summary.error} onRetry={summary.reload} />
      <div className="grid g4">
        {frameworks.map(([k, v]) => !v ? (
          <Card key={k}>
            <div className="stack">
              <span className="muted small">{FW[k] ?? k}</span>
              <span className="stat-value muted">n/a</span>
              <span className="small muted">No agents in scope yet. Assess agents with users in {k === 'COLORADO_ADMT' ? 'Colorado' : 'California'} to apply these controls.</span>
            </div>
          </Card>
        ) : (
          <Card key={k}>
            <div className="stack">
              <span className="muted small">{FW[k] ?? k}</span>
              <span className="stat-value">{pct(v.total ? v.met / v.total : 0)}</span>
              <Bar value={v.total ? v.met / v.total : 0} tone={v.gaps ? 'warn' : 'pos'} />
              <span className="small muted">{num(v.met)} of {num(v.total)} control checks met across {v.in_scope} agents · {num(v.gaps)} gaps</span>
            </div>
          </Card>
        ))}
        {!s && <Card><Loading /></Card>}
      </div>
      <div className="grid g4">
        <Stat label="Recertifications due this week" value={s ? num(s.recertification.due_week) : '—'} />
        <Stat label="Recertifications overdue" value={s ? num(s.recertification.overdue) : '—'} tone={s?.recertification.overdue ? 'neg' : undefined} />
        <Stat label="Agents assessed" value={s ? num(s.sampled_agents) : '—'} />
        <Stat label="Evidence packs generated" value={packs.data ? num(packs.data.items.length) : '—'} />
      </div>
      <div className="grid g-2-1">
        <Card flush title="Controls" actions={<Chips value={fw} onChange={setFw} options={Object.keys(FW).map((k) => ({ key: k, label: FW[k] }))} />}>
          <ErrorBox error={controls.error} onRetry={controls.reload} />
          {!controls.data ? <div style={{ padding: 20 }}><Loading /></div> : (
            <div className="table-wrap"><table className="t">
              <thead><tr><th>Clause</th><th>Control</th><th>Evidence</th></tr></thead>
              <tbody>{controls.data.items.filter((c: any) => c.framework === fw).map((c: any) => (
                <tr key={c.control_id}><td className="mono small">{c.clause}</td><td><strong>{c.title}</strong><div className="muted small">{c.description}</div></td>
                  <td>{c.mappings.length === 0 ? <Pill tone="warn">Not mapped</Pill> : c.mappings.map((m: any) => <Pill key={m.mapping_id}>{m.policy_key ? `policy ${m.policy_key}` : m.evidence_type}</Pill>)}</td></tr>
              ))}</tbody>
            </table></div>
          )}
        </Card>
        <div className="stack lg">
          <Card flush title="Evidence packs">
            {!packs.data ? <div style={{ padding: 20 }}><Loading /></div> : packs.data.items.length === 0 ? <Empty>No packs yet. Generate one for an agent and period.</Empty> : (
              <div className="list">{packs.data.items.map((p: any) => (
                <div key={p.pack_id} className="list-row">
                  <div className="grow"><strong>{p.agent_name}</strong><div className="muted small">{date(p.period_from)} to {date(p.period_to)} · {dateTime(p.created_at)}</div></div>
                  <StatusPill status={p.status} />
                  {p.status === 'completed' && <>
                    <button className="btn sm" onClick={() => download(`/v1/evidence-packs/${p.pack_id}/files/pdf`, `evidence-${p.pack_id}.pdf`).catch((e) => toast(e.message, true))}>PDF</button>
                    <button className="btn sm" onClick={() => download(`/v1/evidence-packs/${p.pack_id}/files/json`, `evidence-${p.pack_id}.json`).catch((e) => toast(e.message, true))}>JSON</button>
                  </>}
                </div>
              ))}</div>
            )}
          </Card>
          <Card flush title="Recertification due">
            {!recert.data ? <div style={{ padding: 20 }}><Loading /></div> : recert.data.items.length === 0 ? <Empty>Nothing due.</Empty> : (
              <div className="list">{recert.data.items.map((a: any) => (
                <Link key={a.finding_id} to={`/agents/${a.agent_id}`} className="list-row"><div className="grow"><strong>{a.agent_name}</strong><div className="muted small">{a.title} · raised {date(a.detected_at)}</div></div><StatusPill status={a.severity} /></Link>
              ))}</div>
            )}
          </Card>
        </div>
      </div>
      {can('compliance:read') && <IncidentReports />}
      {gen && <GeneratePack onClose={() => setGen(false)} onDone={() => { setGen(false); packs.reload(); }} />}
    </Page>
  );
}

function GeneratePack({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const agents = useApi<any>('/v1/agents?limit=500&sort=name');
  const toast = useToast();
  const today = new Date().toISOString().slice(0, 10);
  const daysAgo = (n: number) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
  const [preset, setPreset] = useState('90');
  const [f, setF] = useState({ agent_id: '', period_from: daysAgo(90), period_to: today });
  const agentOptions = useMemo<SelectOption[]>(() => (agents.data?.items ?? []).map((a: any) => ({
    value: a.agent_id,
    label: a.name,
    hint: `${platformLabel(a.platform)} · Tier ${a.risk_tier}`,
  })), [agents.data]);
  const badDates = f.period_from > f.period_to;
  return (
    <Modal title="Generate evidence pack" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={!f.agent_id || badDates} onClick={async () => {
      try { await post('/v1/evidence-packs', f); toast('Evidence pack is being generated'); onDone(); } catch (e) { toast((e as Error).message, true); }
    }}>Generate</button></>}>
      <Field label="Agent"><Combobox value={f.agent_id} onChange={(v) => setF({ ...f, agent_id: v })} options={agentOptions} placeholder="Search registered agents…" ariaLabel="Agent" /></Field>
      <Field label="Reporting period">
        <select className="input" value={preset} onChange={(e) => {
          const v = e.target.value;
          setPreset(v);
          if (v !== 'custom') setF((prev) => ({ ...prev, period_from: daysAgo(Number(v)), period_to: today }));
        }}>
          <option value="30">Last 30 days</option>
          <option value="90">Last 90 days (Quarter)</option>
          <option value="180">Last 180 days (6 months)</option>
          <option value="365">Last 365 days (Annual)</option>
          <option value="custom">Custom dates</option>
        </select>
      </Field>
      <div className="grid g2">
        <Field label="From"><input className="input" type="date" value={f.period_from} max={today} onChange={(e) => { setPreset('custom'); setF({ ...f, period_from: e.target.value }); }} /></Field>
        <Field label="To"><input className="input" type="date" value={f.period_to} max={today} onChange={(e) => { setPreset('custom'); setF({ ...f, period_to: e.target.value }); }} /></Field>
      </div>
      {badDates && <span className="small neg">Start date must be on or before end date.</span>}
    </Modal>
  );
}

function IncidentReports() {
  const list = useApi<any>('/v1/incident-reports');
  const { can, me } = useSession();
  const [open, setOpen] = useState<any>(null);
  const [filter, setFilter] = useState<'open' | 'all'>('open');
  const items = (list.data?.items ?? []).filter((r: any) => filter === 'all' || !['resolved', 'dismissed'].includes(r.status));
  const link = me?.tenant?.slug ? `${location.origin}/report/${me.tenant.slug}` : '';
  return (
    <Card flush title="AI incident reports" actions={<div className="row" style={{ gap: 8 }}>
      {link && <CopyButton text={link} label="Copy public form link" />}
      <Link className="btn sm" to="/report-incident">Report incident</Link>
      <Chips value={filter} onChange={setFilter} options={[{ key: 'open', label: 'Open' }, { key: 'all', label: 'All' }]} />
    </div>}>
      <ErrorBox error={list.error} onRetry={list.reload} />
      {list.data && <div className="grid g4" style={{ padding: '12px 16px' }}>
        <Stat label="Open reports" value={num(list.data.counts.open)} />
        <Stat label="Past a deadline" value={num(list.data.counts.overdue)} tone={list.data.counts.overdue ? 'neg' : undefined} />
        <Stat label="Sent anonymously" value={num(list.data.counts.anonymous)} />
      </div>}
      {!list.data ? <div style={{ padding: 20 }}><Loading /></div> : items.length === 0 ? <Empty>No {filter === 'open' ? 'open ' : ''}incident reports.</Empty> : (
        <div className="table-wrap"><table className="t">
          <thead><tr><th>Ref</th><th>Report</th><th>AI system</th><th>Reporter</th><th>Severity</th><th>Status</th><th>Due</th></tr></thead>
          <tbody>{items.map((r: any) => (
            <tr key={r.report_id} className="clickable" onClick={() => setOpen(r)}>
              <td className="mono small">{r.ref}</td>
              <td><strong>{r.summary}</strong><div className="muted small">{INCIDENT_CATEGORY_LABELS[r.category] ?? r.category} · {dateTime(r.created_at)}</div></td>
              <td>{r.agent_name ?? <span className="muted">{r.agent_hint || 'Not linked'}</span>}</td>
              <td>{r.anonymous ? <Pill>Anonymous</Pill> : r.reporter_name}</td>
              <td><StatusPill status={r.severity} /></td>
              <td><StatusPill status={r.status} /></td>
              <td className="small">{r.overdue ? <Pill tone="neg">Overdue</Pill> : r.regulator_due_at && !r.regulator_notified_at ? `Regulator ${dateTime(r.regulator_due_at)}` : r.status === 'new' ? `Triage ${date(r.triage_due_at)}` : '—'}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {open && <IncidentModal report={open} deadlines={list.data?.regulator_deadlines ?? []} canEdit={can('compliance:write')} onClose={() => setOpen(null)} onSaved={() => { setOpen(null); list.reload(); }} />}
    </Card>
  );
}

function IncidentModal({ report, deadlines, canEdit, onClose, onSaved }: { report: any; deadlines: { key: string; label: string }[]; canEdit: boolean; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const agents = useApi<any>('/v1/agents?limit=500&sort=name');
  const agentOptions = useMemo<SelectOption[]>(() => (agents.data?.items ?? []).map((a: any) => ({ value: a.agent_id, label: a.name })), [agents.data]);
  const [f, setF] = useState({
    status: report.status, severity: report.severity, agent_id: report.agent_id ?? '', regulator: report.regulator ?? '',
    regulator_notified: !!report.regulator_notified_at, resolution: report.resolution ?? '', reporter_note: report.reporter_note ?? ''
  });
  const closing = f.status === 'resolved' || f.status === 'dismissed';
  const save = async () => {
    const body: Record<string, unknown> = { status: f.status, severity: f.severity, agent_id: f.agent_id || null, regulator_notified: f.regulator_notified, resolution: f.resolution || null, reporter_note: f.reporter_note || null };
    if ((f.regulator || null) !== (report.regulator ?? null)) body.regulator = f.regulator || null;
    try { await patch(`/v1/incident-reports/${report.report_id}`, body); toast('Incident report updated'); onSaved(); } catch (e) { toast((e as Error).message, true); }
  };
  return (
    <Modal wide title={`${report.ref}: ${report.summary}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Close</button>{canEdit && <button className="btn primary" disabled={closing && !f.resolution.trim()} onClick={save}>Save</button>}</>}>
      <div className="stack lg">
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <Pill>{INCIDENT_CATEGORY_LABELS[report.category] ?? report.category}</Pill>
          {report.anonymous ? <Pill>Anonymous{report.source === 'public_form' ? ' (public form)' : ''}</Pill> : <Pill>From {report.reporter_name}</Pill>}
          {report.occurred_on && <span className="small muted">Happened {date(report.occurred_on)}</span>}
          <span className="small muted">Received {dateTime(report.created_at)}</span>
        </div>
        <p style={{ whiteSpace: 'pre-wrap' }}>{report.description}</p>
        {report.agent_hint && <span className="small muted">Reporter named the system as: {report.agent_hint}</span>}
        {canEdit && <>
          <div className="grid g2">
            <Field label="Status"><select className="input" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>{['new', 'triaging', 'investigating', 'resolved', 'dismissed'].map((s) => <option key={s} value={s}>{s.charAt(0).toUpperCase() + s.slice(1)}</option>)}</select></Field>
            <Field label="Severity"><select className="input" value={f.severity} onChange={(e) => setF({ ...f, severity: e.target.value })}>{['low', 'medium', 'high', 'critical'].map((s) => <option key={s} value={s}>{s.charAt(0).toUpperCase() + s.slice(1)}</option>)}</select></Field>
          </div>
          <Field label="AI system"><Combobox value={f.agent_id} onChange={(v) => setF({ ...f, agent_id: v })} options={agentOptions} placeholder="Link to an agent…" ariaLabel="Agent" /></Field>
          <div className="grid g2">
            <Field label="Regulator deadline" hint={report.regulator_due_at ? `Due ${dateTime(report.regulator_due_at)}` : 'Starts the clock from now'}>
              <select className="input" value={f.regulator} onChange={(e) => setF({ ...f, regulator: e.target.value })}>
                <option value="">Not reportable</option>
                {deadlines.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
              </select>
            </Field>
            <Field label="Regulator notified"><select className="input" value={String(f.regulator_notified)} onChange={(e) => setF({ ...f, regulator_notified: e.target.value === 'true' })}><option value="false">Not yet</option><option value="true">Yes{report.regulator_notified_at ? ` (${date(report.regulator_notified_at)})` : ''}</option></select></Field>
          </div>
          <Field label="Resolution" hint={closing ? 'Required to resolve or dismiss' : undefined}><textarea className="input" rows={3} value={f.resolution} onChange={(e) => setF({ ...f, resolution: e.target.value })} /></Field>
          <Field label="Note to the reporter" hint="Shown to the reporter when they check the status with their receipt code"><textarea className="input" rows={2} maxLength={2000} value={f.reporter_note} onChange={(e) => setF({ ...f, reporter_note: e.target.value })} /></Field>
        </>}
      </div>
    </Modal>
  );
}
