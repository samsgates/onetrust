import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';

/**
 * Runs the telemetry routes against a real ClickHouse with the schema in
 * deploy/clickhouse/001_schema.sql applied. Skipped unless CLICKHOUSE_TEST_URL is set, e.g.
 *   CLICKHOUSE_TEST_URL=http://127.0.0.1:8123 npx vitest run test/clickhouse-live.test.ts
 * Rows are written the way the ingest service writes them (JSONEachRow).
 */
const CH = process.env.CLICKHOUSE_TEST_URL;
const d = CH ? describe : describe.skip;

export async function chInsert(table: string, rows: Record<string, unknown>[]) {
  const u = new URL(CH!);
  u.searchParams.set('query', `INSERT INTO telemetry.${table} FORMAT JSONEachRow`);
  u.searchParams.set('input_format_skip_unknown_fields', '1');
  const r = await fetch(u, { method: 'POST', body: rows.map((x) => JSON.stringify(x)).join('\n') });
  if (!r.ok) throw new Error(`insert ${table}: ${await r.text()}`);
}

const hex = (n: number) => randomBytes(n).toString('hex');
const ts = (offsetMs: number, digits = 3) => new Date(Date.now() - 60_000 + offsetMs).toISOString().replace('T', ' ').replace('Z', '').slice(0, 20 + digits);

d('telemetry routes against ClickHouse', () => {
  let h: typeof import('./helpers.js');
  let pool: typeof import('../src/db/pool.js');
  let app: Awaited<ReturnType<typeof h.makeApp>>;
  let api: ReturnType<typeof h.client>;
  let tenantId: string;
  let agentId: string;
  const session = `conv-${hex(4)}`;
  const traces = [hex(16), hex(16)];

  beforeAll(async () => {
    process.env.CLICKHOUSE_URL = CH;
    h = await import('./helpers.js');
    pool = await import('../src/db/pool.js');
    app = await h.makeApp();
    const t = await h.makeTenant();
    tenantId = t.tenantId;
    api = h.client(app, await h.login(app, t.slug, t.email));
    const bu = (await api.post('/v1/admin/business-units', { key: 'ops', name: 'Ops', cost_centre: 'CC-9' })).body.bu_id;
    agentId = (await api.post('/v1/agents', { name: 'Helpdesk bot', purpose: 'Answers employee IT questions', category: 'CONV', platform: 'custom', bu_id: bu })).body.agent_id;
    const run = (i: number, status: string) => ({
      tenant_id: tenantId, agent_id: agentId, run_id: traces[i], trace_id: traces[i], start_ts: ts(i * 10_000), end_ts: ts(i * 10_000 + 1500), duration_ms: 1500,
      status, error_type: status === 'error' ? 'timeout' : '', platform: 'custom', environment: 'production', provider: 'openai', model: 'gpt-4.1',
      input_tokens: 100, output_tokens: 50, total_tokens: 150, cost: 0.01, tool_calls: 1, llm_calls: 1, max_depth: 2, outcome_ref: '', quality_score: null, hitl: 0,
      attribution: 'explicit', experiment_key: '', variant: '', sampled: 1, semconv_version: 'genai-map-5/current', session_id: session, user_id: 'u-1'
    });
    await chInsert('runs', [run(0, 'ok'), run(1, 'error')]);
    const span = (i: number, id: string, parent: string, kind: string, extra: Record<string, unknown> = {}) => ({
      tenant_id: tenantId, agent_id: agentId, trace_id: traces[i], span_id: id, parent_span_id: parent, run_id: traces[i], name: `${kind} span`, kind, operation: kind === 'llm' ? 'chat' : '',
      start_ts: ts(i * 10_000 + (parent ? 10 : 0), 6), duration_us: 900_000, status: 'ok', status_message: '', provider: kind === 'llm' ? 'openai' : '', model: kind === 'llm' ? 'gpt-4.1' : '', tool_name: '',
      input_tokens: kind === 'llm' ? 100 : 0, output_tokens: kind === 'llm' ? 50 : 0, cost: kind === 'llm' ? 0.01 : 0, attributes: { 'gen_ai.operation.name': 'chat' },
      content_in: '', content_out: '', content_expires: '1970-01-01 00:00:00', session_id: session, ...extra
    });
    const exp = new Date(Date.now() + 86400_000).toISOString().slice(0, 19).replace('T', ' ');
    await chInsert('spans', [
      span(0, 'a1', '', 'agent'),
      span(0, 'a2', 'a1', 'llm', { content_in: JSON.stringify([{ role: 'user', content: 'Reset my VPN' }]), content_out: JSON.stringify([{ role: 'assistant', content: 'Done' }]), content_expires: exp }),
      span(1, 'b1', '', 'agent')
    ]);
    await chInsert('guardrail_events', [{ tenant_id: tenantId, ts: ts(5), decision_id: `d-${hex(4)}`, agent_id: agentId, agent_slug: 'helpdesk-bot', phase: 'model_call', decision: 'allow', policy: 'pii', rule_decision: 'allow', rule_id: '', reason: '', detector: '', mode: 'enforce', latency_us: 1200, fga_checked: 0, model: 'gpt-4.1', tool: '', bundle_revision: 1, trace_id: traces[0], input_json: '{}' }]);
  });
  afterAll(async () => { await app?.close(); await pool?.closePool(); });

  it('lists sessions from the rollup with turn totals', async () => {
    const r = await api.get(`/v1/telemetry/sessions?hours=24&agent_id=${agentId}`);
    expect(r.status).toBe(200);
    const s = r.body.items.find((x: any) => x.session_id === session);
    expect(s).toMatchObject({ agent_id: agentId, agent_name: 'Helpdesk bot', turns: 2, errors: 1, tokens: 300, user_id: 'u-1' });
    expect((await api.get(`/v1/telemetry/sessions?hours=24&status=ok`)).body.items.some((x: any) => x.session_id === session)).toBe(false);
  });

  it('returns a session with its turns in order and the captured content', async () => {
    const r = await api.get(`/v1/telemetry/sessions/${session}?agent_id=${agentId}`);
    expect(r.status).toBe(200);
    expect(r.body.totals).toMatchObject({ turns: 2, errors: 1, tokens: 300 });
    expect(r.body.turns.map((t: any) => t.trace_id)).toEqual(traces);
    expect(r.body.turns[0]).toMatchObject({ turn: 1, input: expect.stringContaining('Reset my VPN'), output: expect.stringContaining('Done') });
    expect(r.body.turns[1].input).toBeNull();
  });

  it('returns trace detail with the run, the session and the gateway decisions', async () => {
    const r = await api.get(`/v1/telemetry/traces/${traces[0]}`);
    expect(r.status).toBe(200);
    expect(r.body.session_id).toBe(session);
    expect(r.body.runs).toHaveLength(1);
    expect(r.body.decisions[0]).toMatchObject({ decision: 'allow', policy: 'pii', latency_ms: 1.2 });
    expect(r.body.spans.find((s: any) => s.span_id === 'a2').content_in).toContain('Reset my VPN');
    const runs = await api.get(`/v1/telemetry/runs?hours=24&session_id=${session}`);
    expect(runs.body.items).toHaveLength(2);
  });

  it('scores traces and sessions live with evaluators reading ClickHouse', async () => {
    const { runEvaluator } = await import('../src/domain/quality/service.js');
    const trace = (await api.post('/v1/evaluators', { name: 'ok-runs', kind: 'builtin', template: 'error_free', sample_rate: 1, delay_seconds: 0 })).body;
    const pii = (await api.post('/v1/evaluators', { name: 'pii-live', kind: 'builtin', template: 'pii_leak', sample_rate: 1, delay_seconds: 0, agent_ids: [agentId] })).body;
    const sess = (await api.post('/v1/evaluators', { name: 'session-ok', kind: 'builtin', template: 'error_free', target: 'session', sample_rate: 1, delay_seconds: 0 })).body;
    const a = await pool.withTenant(tenantId, (db) => runEvaluator(db, tenantId, trace));
    expect(a).toMatchObject({ examined: 2, evaluated: 2, failed: 0 });
    const b = await pool.withTenant(tenantId, (db) => runEvaluator(db, tenantId, pii));
    expect(b).toMatchObject({ evaluated: 1, skipped: 1 });
    const c = await pool.withTenant(tenantId, (db) => runEvaluator(db, tenantId, sess));
    expect(c).toMatchObject({ evaluated: 1 });
    const ann = await api.get(`/v1/annotations?session_id=${session}&name=session-ok`);
    expect(ann.body.items[0]).toMatchObject({ score: 0.5, agent_id: agentId });
    const t = await api.get(`/v1/annotations?trace_id=${traces[1]}&name=ok-runs`);
    expect(t.body.items[0]).toMatchObject({ label: 'error' });
    // Feedback on a trace finds the agent through ClickHouse.
    const fb = await api.post('/v1/feedback', { trace_id: traces[0], label: 'thumbs_up' });
    expect(fb.status).toBe(201);
    const q = await api.get(`/v1/quality/review-queue?agent_id=${agentId}`);
    expect(q.status).toBe(200);
    expect(q.body.items.map((x: any) => x.trace_id)).toEqual([traces[1], traces[0]]);
  });
});
