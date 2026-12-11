import { Link, useNavigate } from 'react-router-dom';
import { Page } from '../components/Layout';
import { Card, Empty, ErrorBox, Loading, StatusPill } from '../components/ui';
import { date, money, platformLabel } from '../lib/format';
import { useSession } from '../lib/session';
import { useApi } from '../lib/useApi';

export default function Contracts() {
  const c = useApi<any>('/v1/contracts');
  const nav = useNavigate();
  const { can } = useSession();
  return (
    <Page title="Intent contracts" sub="What each agent must deliver, how it is measured and what it may cost" actions={can('contracts:write') && <Link className="btn primary" to="/contracts/new">New contract</Link>}>
      <ErrorBox error={c.error} onRetry={c.reload} />
      <Card flush>
        {!c.data ? <div style={{ padding: 20 }}><Loading /></div> : (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Agent</th><th>Outcome</th><th>Version</th><th>Status</th><th className="right">Target net / month</th><th className="right">Cost cap</th><th>Attribution</th><th>Approved</th></tr></thead>
              <tbody>
                {c.data.items.length === 0 && <tr><td colSpan={8}><Empty>No contracts yet.</Empty></td></tr>}
                {c.data.items.map((x: any) => (
                  <tr key={x.contract_id} className="clickable" onClick={() => nav(`/agents/${x.agent_id}/ledger`)}>
                    <td><strong>{x.agent_name}</strong><div className="muted small">{platformLabel(x.platform)} · {x.business_unit ?? '—'}</div></td>
                    <td className="small" style={{ maxWidth: 360 }}>{x.outcome_statement}</td>
                    <td>v{x.version}</td>
                    <td><StatusPill status={x.status} /></td>
                    <td className="right num">{money(Number(x.target_net_value_monthly), x.currency)}</td>
                    <td className="right num">{x.cost_cap_monthly ? money(Number(x.cost_cap_monthly), x.currency) : '—'}</td>
                    <td>{x.attribution_method}</td>
                    <td>{date(x.approved_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </Page>
  );
}
