import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Page } from '../components/Layout';
import { Bar, Card, Chips, Combobox, Empty, ErrorBox, Field, Loading, Modal, Pill, Stat, StatusPill, type SelectOption } from '../components/ui';
import { download, post } from '../lib/api';
import { date, dateTime, num, pct, platformLabel } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

const FW: Record<string, string> = { EU_AI_ACT: 'EU AI Act', ISO_42001: 'ISO/IEC 42001', NIST_AI_RMF: 'NIST AI RMF', ISO_23894: 'ISO/IEC 23894' };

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
  const frameworks = s ? Object.entries<any>(s.frameworks) : [];
  return (
    <Page title="Compliance" sub="Controls mapped to frameworks, with evidence collected from the registry, policies and runtime"
      actions={can('evidence:generate') && <button className="btn primary" onClick={() => setGen(true)}>Generate evidence pack</button>}>
      <ErrorBox error={summary.error} onRetry={summary.reload} />
      <div className="grid g4">
        {frameworks.map(([k, v]) => (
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
