import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Page } from '../components/Layout';
import { PeriodSelect } from '../components/PeriodSelect';
import { Card, Combobox, Confirm, Empty, ErrorBox, Field, Loading, Modal, Pill, Stat, StatusPill, type SelectOption } from '../components/ui';
import { download, post, qs } from '../lib/api';
import { currentPeriod, date, money, monthLabel, num, pct, platformLabel } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

const METHOD: Record<string, string> = { direct_link: 'Direct', direct: 'Direct', billing_tag: 'Allocated by tag', metered: 'Metered', allocation_rule: 'Allocation rule', declared: 'Declared', timesheet: 'Timesheet', amortised: 'Amortised', platform_share: 'Platform share', modelled: 'Modelled', baseline: 'Baseline', holdout: 'Holdout', correction: 'Reversal' };
const PAGE = 100;

export default function Ledger() {
  const { id } = useParams();
  const nav = useNavigate();
  const contracts = useApi<any>('/v1/contracts?status=approved');
  const agentId = id ?? contracts.data?.items?.[0]?.agent_id ?? null;
  const directAgent = useApi<any>(id && !(contracts.data?.items ?? []).some((c: any) => c.agent_id === id) ? `/v1/agents/${id}` : null, [id, contracts.data]);
  const [period, setPeriod] = useState(currentPeriod(-1));
  const [offset, setOffset] = useState(0);
  const [type, setType] = useState('');
  const [correct, setCorrect] = useState<any>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const toast = useToast();
  const { can } = useSession();
  useEffect(() => setOffset(0), [agentId, period, type]);
  const value = useApi<any>(agentId ? `/v1/agents/${agentId}/value${qs({ period })}` : null);
  const entries = useApi<any>(agentId ? `/v1/ledger/entries${qs({ agent_id: agentId, period, entry_type: type, limit: PAGE, offset })}` : null);
  const periods = useApi<any>('/v1/ledger/periods');
  const pstate = (periods.data?.items ?? []).find((p: any) => p.period === period);

  const agentOptions = useMemo<SelectOption[]>(() => {
    const opts: SelectOption[] = (contracts.data?.items ?? []).map((c: any) => ({
      value: c.agent_id,
      label: c.agent_name,
      hint: platformLabel(c.platform),
    }));
    if (id && !opts.some((o) => o.value === id)) {
      opts.unshift({ value: id, label: directAgent.data?.name ?? id.slice(0, 8), hint: 'No approved contract' });
    }
    return opts;
  }, [contracts.data, id, directAgent.data]);

  const agentName = agentOptions.find((o) => o.value === agentId)?.label ?? '';
  const v = value.data;
  const kpi = Object.entries(v?.benefit_by_kpi ?? {})[0];
  return (
    <Page title={agentName ? `Outcome ledger · ${agentName}` : 'Outcome ledger'} sub={v ? `${monthLabel(period)}: ${money(v.benefit, v.currency, true)} benefit becomes ${money(v.net_value, v.currency, true)} net value` : 'Append-only value ledger per agent'}
      actions={<>
        <div style={{ width: 240 }}>
          <Combobox
            value={agentId ?? ''}
            onChange={(nextId) => nextId && nav(`/agents/${nextId}/ledger`)}
            options={agentOptions}
            clearable={false}
            placeholder="Select agent…"
            ariaLabel="Agent"
          />
        </div>
        <PeriodSelect value={period} onChange={setPeriod} />
      </>}>
      {contracts.data && !contracts.data.items.length && !id && <Empty>No approved contracts yet. <Link to="/contracts/new">Create an intent contract</Link> to start the ledger.</Empty>}
      <ErrorBox error={value.error ?? entries.error} />
      {agentId && (
        <>
          <div className="row"><StatusPill status={pstate?.status === 'closed' ? 'approved' : 'open'} label={pstate?.status === 'closed' ? `Period closed ${date(pstate.closed_at)}` : 'Period open'} /><Link to={`/agents/${agentId}`}>Agent profile</Link></div>
          <div className="grid g4">
            <Stat label={`Primary KPI${kpi ? ` · ${kpi[0]}` : ''}`} value={v ? num(v.volume) : '—'} note={v?.target_net_value_monthly ? `Target ${money(v.target_net_value_monthly)} net a month` : undefined} />
            <Stat label="Benefit" value={v ? money(v.benefit) : '—'} tone="pos" note={v ? `Confidence ${v.confidence ?? '—'}` : undefined} />
            <Stat label="Cost" value={v ? `−${money(v.cost)}` : '—'} tone="neg" />
            <Stat label="Net value" value={v ? money(v.net_value) : '—'} note={v ? `${pct(v.pct_target_month)} of target` : undefined} tone={v && v.net_value < 0 ? 'neg' : undefined} />
          </div>
          <Card flush title="Ledger entries" actions={<>
            <select className="input" style={{ width: 140 }} value={type} onChange={(e) => setType(e.target.value)} aria-label="Entry type"><option value="">All entries</option><option value="benefit">Benefit</option><option value="cost">Cost</option></select>
            {can('ledger:export') && <button className="btn sm" onClick={() => download(`/v1/ledger/export${qs({ period, format: 'csv' })}`, `ledger-${period}.csv`).catch((e) => toast(e.message, true))}>Export for finance</button>}
            {can('ledger:close') && pstate?.status !== 'closed' && period < currentPeriod() && <button className="btn sm primary" onClick={() => setConfirmClose(true)}>Close {monthLabel(period).split(' ')[0]}</button>}
          </>}>
            {entries.loading && !entries.data ? <div style={{ padding: 20 }}><Loading /></div> : (
              <div className="table-wrap">
                <table className="t">
                  <thead><tr><th>Date</th><th>Type</th><th>Component</th><th className="right">Amount</th><th>Method</th><th className="right">Confidence</th><th>Evidence</th><th /></tr></thead>
                  <tbody>
                    {(entries.data?.items ?? []).length === 0 && <tr><td colSpan={8}><Empty>No entries for this period.</Empty></td></tr>}
                    {(entries.data?.items ?? []).map((e: any) => (
                      <tr key={e.entry_id}>
                        <td>{date(e.period_date)}</td>
                        <td>{e.is_correction ? <Pill tone="info">Correction</Pill> : e.entry_type === 'benefit' ? 'Benefit' : 'Cost'}</td>
                        <td>{e.component ?? e.kpi_name ?? '—'}{e.sub_agent_id ? <span className="muted small"> · via {e.sub_agent_name ?? 'sub-agent'}</span> : null}{e.quantity ? <span className="muted"> ({num(e.quantity)})</span> : null}</td>
                        <td className={`right num ${e.entry_type === 'benefit' ? 'pos' : ''}`}>{e.entry_type === 'benefit' ? '+' : '−'}{money(Math.abs(e.amount), e.currency)}</td>
                        <td>{METHOD[e.method] ?? e.method}</td>
                        <td className="right num">{Number(e.confidence).toFixed(2)}</td>
                        <td className="small">{(e.source_refs ?? []).length} {(e.source_refs ?? [])[0]?.type?.replace(/_/g, ' ') ?? 'refs'}{e.reason ? <div className="muted">{e.reason}</div> : null}</td>
                        <td>{can('ledger:write') && !e.is_correction && <button className="btn sm ghost" onClick={() => setCorrect(e)}>Correct</button>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="row between" style={{ padding: 16 }}>
              <span className="small muted">Entries never change. Corrections post as reversing entries with a reason and an approver.</span>
              <div className="row">
                <button className="btn sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Previous</button>
                <button className="btn sm" disabled={(entries.data?.items ?? []).length < PAGE} onClick={() => setOffset(offset + PAGE)}>Next</button>
              </div>
            </div>
          </Card>
        </>
      )}
      {correct && <CorrectionDialog entry={correct} onClose={() => setCorrect(null)} onDone={() => { setCorrect(null); entries.reload(); }} />}
      {confirmClose && (
        <Confirm
          title={`Close accounting period ${monthLabel(period)}`}
          confirmLabel={`Close ${monthLabel(period)}`}
          body={<p>Closing <strong>{monthLabel(period)}</strong> freezes ledger entries across all agents for finance reporting. Later adjustments must be posted as audited reversing entries.</p>}
          onClose={() => setConfirmClose(false)}
          onConfirm={async () => {
            try { await post(`/v1/ledger/periods/${period}/close`); toast(`${monthLabel(period)} closed`); periods.reload(); }
            catch (e) { toast((e as Error).message, true); }
          }}
        />
      )}
    </Page>
  );
}

function CorrectionDialog({ entry, onClose, onDone }: { entry: any; onClose: () => void; onDone: () => void }) {
  const [amount, setAmount] = useState(String(entry.amount));
  const [reason, setReason] = useState('');
  const [ref, setRef] = useState('');
  const toast = useToast();
  return (
    <Modal title="Request a ledger correction" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={reason.length < 5 || !ref} onClick={async () => {
      try {
        await post('/v1/ledger/corrections', { reverses_entry_id: entry.entry_id, period_date: entry.period_date.slice(0, 10), new_amount: Number(amount), reason, source_refs: [{ type: 'document', id: ref }] });
        toast('Correction sent for approval'); onDone();
      } catch (e) { toast((e as Error).message, true); }
    }}>Send for approval</button></>}>
      <p className="muted">The original entry stays. An approver posts a reversing entry and the corrected amount.</p>
      <Field label="Corrected amount"><input className="input" type="number" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
      <Field label="Reason"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="For example: OpenAI invoice true-up" /></Field>
      <Field label="Evidence reference"><input className="input" value={ref} onChange={(e) => setRef(e.target.value)} placeholder="Invoice number or document id" /></Field>
    </Modal>
  );
}
