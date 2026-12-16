import { useMemo, useState } from 'react';
import { Card, Combobox, Empty, ErrorBox, Loading, Pill, type SelectOption, type Tone } from './ui';
import { patch } from '../lib/api';
import { ago, dateTime } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';


const PROVIDER_STATE: Record<string, { label: string; tone: Tone; hint: string }> = {
  verified: { label: 'Verified', tone: 'pos', hint: 'Declared by the owner and confirmed by imported vendor results' },
  detected: { label: 'Detected', tone: 'info', hint: 'The vendor reports a guardrail on this agent. Confirm it to let the gateway rely on it.' },
  declared_only: { label: 'Declared, no results yet', tone: 'warn', hint: 'Declared by the owner, but no vendor guardrail has been imported for this agent' }
};
const CONTROL_STATUS: Record<string, { label: string; tone: Tone }> = {
  verified: { label: 'Covered', tone: 'pos' }, detected: { label: 'Detected', tone: 'info' }, not_covered: { label: 'Not covered', tone: undefined }
};
const ENFORCEMENT: Record<string, string> = { block: 'Blocks inline', detect: 'Detects and alerts', audit: 'Audit only' };

/** Shows which of an agent's checks a vendor's native guardrails already cover, and lets the owner confirm it. */
export function VendorCoverageCard({ ag, reload }: { ag: any; reload: () => void }) {
  const cov = useApi<any>(`/v1/agents/${ag.agent_id}/vendor-coverage`);
  const cat = useApi<any>('/v1/vendor-coverage/catalogue');
  const { can } = useSession();
  const toast = useToast();
  const [adding, setAdding] = useState('');
  const canEdit = can('agents:write') && ag.lifecycle_state !== 'Retired';
  const governed: string[] = cov.data?.governed_by ?? ag.governed_by ?? [];

  const addOptions = useMemo<SelectOption[]>(() => (cat.data?.providers ?? [])
    .filter((p: any) => !governed.includes(p.key)).map((p: any) => ({ value: p.key, label: p.label })), [cat.data, governed]);

  const setGoverned = async (next: string[], msg: string) => {
    try { await patch(`/v1/agents/${ag.agent_id}`, { governed_by: next }); toast(msg); cov.reload(); reload(); }
    catch (e) { toast((e as Error).message, true); }
  };

  if (cov.error) return <Card title="Vendor coverage"><ErrorBox error={cov.error} onRetry={cov.reload} /></Card>;
  if (!cov.data) return <Card title="Vendor coverage"><Loading /></Card>;
  const d = cov.data;
  const skipped: string[] = d.skipped_checks ?? [];
  const covered = (d.controls ?? []).filter((c: any) => c.status !== 'not_covered');

  return (
    <Card flush title="Vendor coverage" actions={canEdit && addOptions.length > 0 && (
      <div className="row" style={{ minWidth: 340, flexWrap: 'nowrap' }}>
        <Combobox ariaLabel="Declare a vendor" value={adding} onChange={setAdding} options={addOptions} placeholder="Governed by…" allowCustom />
        <button className="btn sm" disabled={!adding} onClick={async () => { await setGoverned([...governed, adding.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_')], 'Vendor declared'); setAdding(''); }}>Declare</button>
      </div>
    )}>
      <div className="stack" style={{ padding: '12px 20px' }}>
        <span className="small muted">
          {d.providers.length === 0 ? 'No vendor guardrails govern this agent yet. OneTrust runs every check itself.'
            : skipped.length ? `The gateway skips ${skipped.length} check${skipped.length === 1 ? '' : 's'} a vendor already blocks inline, so they do not run twice.`
            : covered.length ? 'Vendor guardrails cover some checks. The gateway still runs its own checks; see why below.'
            : 'Vendors are declared, but none of their imported guardrails cover this agent yet.'}
          {d.mode === 'show' && ' This tenant shows coverage only and never skips checks.'}
        </span>
        {d.providers.map((p: any) => {
          const st = PROVIDER_STATE[p.state] ?? PROVIDER_STATE.detected;
          return (
            <div key={p.provider} className="list-row" title={st.hint}>
              <div style={{ flex: 1 }}>
                <strong>{p.label}</strong>
                <div className="small muted">
                  {p.guardrails.length ? p.guardrails.map((g: any) => `${g.name} · ${ENFORCEMENT[g.enforcement] ?? g.enforcement}`).join('; ') : p.stale ? `Last vendor results are older than ${d.max_age_hours} hours` : 'No imported guardrails'}
                  {p.last_observed_at ? ` · checked ${ago(p.last_observed_at)}` : ''}
                  {(p.events_30d.blocked || p.events_30d.flagged) ? ` · ${p.events_30d.blocked} blocked, ${p.events_30d.flagged} flagged in 30 days` : ''}
                </div>
              </div>
              <Pill tone={st.tone}>{st.label}</Pill>
              {p.stale && <Pill tone="warn">Stale</Pill>}
              {canEdit && (p.declared
                ? <button className="btn sm ghost" onClick={() => setGoverned(governed.filter((x) => x !== p.provider), `${p.label} removed`)}>Remove</button>
                : <button className="btn sm" onClick={() => setGoverned([...governed, p.provider], `${p.label} confirmed`)}>Confirm</button>)}
            </div>
          );
        })}
      </div>
      <div className="table-wrap"><table className="t"><thead><tr><th>Check</th><th>Vendor coverage</th><th>By</th><th>OneTrust gateway</th><th>Why</th></tr></thead>
        <tbody>{d.controls.map((c: any) => (
          <tr key={c.control}>
            <td>{c.label}</td>
            <td><Pill tone={CONTROL_STATUS[c.status]?.tone}>{CONTROL_STATUS[c.status]?.label ?? c.status}</Pill></td>
            <td className="small">{c.providers.length ? c.providers.map((p: any) => `${p.label} (${(ENFORCEMENT[p.enforcement] ?? p.enforcement).toLowerCase()})`).join(', ') : '—'}</td>
            <td>{!c.gateway_detector ? <span className="muted small">No built-in check</span> : c.skipped ? <Pill tone="info">Skipped</Pill> : <Pill>Runs</Pill>}</td>
            <td className="small muted">{c.reason}</td>
          </tr>
        ))}</tbody></table></div>
      {(d.recent_events ?? []).length > 0 && (
        <div className="table-wrap"><table className="t"><thead><tr><th>Vendor result</th><th>Vendor</th><th>Action</th><th>When</th></tr></thead>
          <tbody>{d.recent_events.map((e: any) => (
            <tr key={e.event_id}><td className="small">{e.title || e.control || '—'}</td><td className="small">{d.providers.find((p: any) => p.provider === e.provider)?.label ?? e.provider}</td>
              <td><Pill tone={e.action === 'blocked' ? 'neg' : 'warn'}>{e.action === 'blocked' ? 'Blocked' : 'Flagged'}</Pill></td><td className="num small">{dateTime(e.ts)}</td></tr>
          ))}</tbody></table></div>
      )}
      {d.providers.length === 0 && canEdit && <Empty>Declare a vendor above, or run "Import guardrails" on a Microsoft or ServiceNow connector.</Empty>}
    </Card>
  );
}

/** Short header label: "Governed by Microsoft Purview" or "+1". */
export function governedByLabel(governed: string[] | undefined): string | null {
  if (!governed?.length) return null;
  const name = (p: string) => ({ microsoft_purview: 'Microsoft Purview', microsoft_defender: 'Microsoft Defender', servicenow_guardian: 'ServiceNow Guardian' } as Record<string, string>)[p] ?? p.replace(/_/g, ' ');
  return `Governed by ${name(governed[0])}${governed.length > 1 ? ` +${governed.length - 1}` : ''}`;
}
