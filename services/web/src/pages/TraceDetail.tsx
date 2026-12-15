import { Link, useParams, useSearchParams } from 'react-router-dom';
import { Page } from '../components/Layout';
import { SessionView } from '../components/SessionView';
import { TraceView } from '../components/TraceView';
import { Empty } from '../components/ui';

/** Shareable trace page: /observe/traces/:traceId?span=<span id>. */
export function TraceDetail() {
  const { traceId = '' } = useParams();
  const [params] = useSearchParams();
  const valid = /^[0-9a-f]{32}$/i.test(traceId);
  return (
    <Page title="Trace" sub={<span className="mono">{traceId}</span>} actions={<Link className="btn sm" to="/observe">Back to Observe</Link>}>
      {valid ? <TraceView traceId={traceId.toLowerCase()} initialSpan={params.get('span') ?? undefined} /> : <Empty>That is not a trace id. Trace ids are 32 hexadecimal characters.</Empty>}
    </Page>
  );
}

/** Shareable session page: /observe/sessions/:sessionId?agent_id=<agent>. */
export function SessionDetail() {
  const { sessionId = '' } = useParams();
  const [params] = useSearchParams();
  return (
    <Page title="Session" sub="Every turn of one multi-turn conversation" actions={<Link className="btn sm" to="/observe?view=sessions">Back to sessions</Link>}>
      <SessionView sessionId={sessionId} agentId={params.get('agent_id') ?? undefined} />
    </Page>
  );
}
