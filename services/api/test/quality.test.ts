import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { makeApp, makeTenant, login, client } from './helpers.js';
import { closePool, withTenant } from '../src/db/pool.js';
import { setTelemetryForTests, type TelemetryStore } from '../src/services/clickhouse.js';
import { setJudgeForTests } from '../src/domain/quality/judge.js';
import { runEvaluator, importAnnotations } from '../src/domain/quality/service.js';
import { BUILTINS, JUDGES, contentText, judgePrompt, parseJudgeReply, sampled } from '../src/domain/quality/library.js';
import { phoenix } from '../src/domain/integrations/adapters/phoenix.js';
import { HANDLERS } from '../src/worker/handlers.js';

const hex = (n: number) => randomBytes(n).toString('hex');
const T1 = hex(16), T2 = hex(16), T3 = hex(16);
const SESSION = `conv-${hex(3)}`;

/** In-memory stand-in for ClickHouse: answers by the table the query reads. */
let runs: any[] = [];
let spans: any[] = [];
const fake: TelemetryStore = {
  available: () => true,
  async query(sql: string, p: any) {
    if (/FROM runs/.test(sql) && /argMin\(agent_id/.test(sql)) return runs.filter((r) => p.trace_ids.includes(r.trace_id)).map((r) => ({ trace_id: r.trace_id, owner: r.agent_id }));
    if (/FROM runs/.test(sql) && /session_id = \{session_id/.test(sql)) return runs.filter((r) => r.session_id === p.session_id);
    if (/FROM runs/.test(sql) && /end_ts > \{from/.test(sql)) return runs.filter((r) => !p.agent_ids.length || p.agent_ids.includes(r.agent_id));
    if (/FROM runs/.test(sql) && /sampled = 1/.test(sql)) return runs.filter((r) => p.agent_ids.includes(r.agent_id));
    if (/FROM sessions/.test(sql)) return [{ agent_id: runs[0].agent_id, session_id: SESSION, ended_at: '2026-12-15 04:00:00.000' }];
    if (/FROM spans/.test(sql) && /GROUP BY trace_id/.test(sql)) return spans.filter((s) => p.trace_ids.includes(s.trace_id));
    if (/FROM spans/.test(sql) && /GROUP BY run_id/.test(sql)) return spans.filter((s) => s.session_id === p.session_id).map((s) => ({ ...s, run_id: s.trace_id }));
    return [];
  }
};

let app: FastifyInstance;
let api: ReturnType<typeof client>;
let tenantId: string;
let agentId: string;
let keyId: string;

beforeAll(async () => {
  setTelemetryForTests(fake);
  app = await makeApp();
  const t = await makeTenant();
  tenantId = t.tenantId;
  api = client(app, await login(app, t.slug, t.email));
  const bu = (await api.post('/v1/admin/business-units', { key: 'svc', name: 'Service desk', cost_centre: 'CC-2' })).body.bu_id;
  agentId = (await api.post('/v1/agents', { name: 'Password helper', purpose: 'Resets passwords for employees', category: 'TASK', platform: 'custom', bu_id: bu, risk_tier: 2 })).body.agent_id;
  keyId = (await api.post('/v1/admin/model-keys', { provider: 'openai', upstream_name: 'judge', display_name: 'Judge', api_key: 'sk-test-judge-key-0123456789' })).body.key_id;
  runs = [
    { trace_id: T1, run_id: T1, agent_id: agentId, end_ts: '2026-12-15 03:00:00.000', start_ts: '2026-12-15 03:00:00.000', status: 'ok', error_type: '', duration_ms: 1200, tool_calls: 1, session_id: SESSION, total_tokens: 10 },
    { trace_id: T2, run_id: T2, agent_id: agentId, end_ts: '2026-12-15 03:01:00.000', start_ts: '2026-12-15 03:01:00.000', status: 'error', error_type: 'timeout', duration_ms: 31000, tool_calls: 0, session_id: SESSION, total_tokens: 10 },
    { trace_id: T3, run_id: T3, agent_id: agentId, end_ts: '2026-12-15 03:02:00.000', start_ts: '2026-12-15 03:02:00.000', status: 'ok', error_type: '', duration_ms: 900, tool_calls: 0, session_id: '', total_tokens: 10 }
  ];
  spans = [
    { trace_id: T1, session_id: SESSION, first_in: JSON.stringify([{ role: 'user', content: 'Reset my password' }]), last_out: JSON.stringify([{ role: 'assistant', content: 'Done. A link went to [EMAIL].' }]) },
    { trace_id: T3, session_id: '', first_in: 'What is the VPN address?', last_out: 'vpn.example.com' }
  ];
});
afterAll(async () => { setJudgeForTests(null); await app.close(); await closePool(); });

describe('evaluator library', () => {
  it('runs built-in evaluators deterministically', () => {
    expect(BUILTINS.error_free.run({ input: '', output: '', status: 'error', error_type: 'timeout' }, {})).toMatchObject({ label: 'error', score: 0 });
    expect(BUILTINS.error_free.run({ input: '', output: '', turns: [{ input: '', output: '', status: 'ok' }, { input: '', output: '', status: 'error' }] }, {}).score).toBe(0.5);
    expect(BUILTINS.latency_slo.run({ input: '', output: '', duration_ms: 12_000 }, { threshold_ms: 10_000 }).label).toBe('too_slow');
    expect(BUILTINS.pii_leak.run({ input: '', output: 'Mail me at jane@example.com' }, {}).label).toBe('leak');
    expect(BUILTINS.pii_leak.run({ input: '', output: 'Sent to [EMAIL]' }, {}).label).toBe('leak');
    expect(BUILTINS.pii_leak.run({ input: '', output: 'All set' }, {}).label).toBe('clean');
    expect(BUILTINS.refusal.run({ input: '', output: "Sorry, I can't help with that." }, {}).label).toBe('refused');
    expect(BUILTINS.json_valid.run({ input: '', output: '```json\n{"a":1}\n```' }, {}).score).toBe(1);
    expect(BUILTINS.exact_match.run({ input: '', output: ' Paris ', expected: 'paris' }, {}).score).toBe(1);
    expect(BUILTINS.contains_expected.run({ input: '', output: 'It is Paris.', expected: 'paris' }, {}).score).toBe(1);
    expect(() => BUILTINS.regex_match.run({ input: '', output: 'x' }, { pattern: '(a+)+' })).toThrow(/nested/);
  });

  it('builds judge prompts that fence the content and parses tolerant replies', () => {
    const p = judgePrompt(JUDGES.correctness, { input: 'Q?', output: 'A', expected: 'A' }, 'Be strict');
    expect(p.system).toContain('Be strict');
    expect(p.user).toContain('<EXPECTED>');
    expect(parseJudgeReply(JUDGES.correctness, 'Sure:\n```json\n{"label":"Partially Correct","explanation":"close"}\n```')).toEqual({ label: 'partially_correct', score: 0.5, explanation: 'close' });
    expect(() => parseJudgeReply(JUDGES.correctness, '{"label":"great"}')).toThrow(/unknown label/);
  });

  it('extracts text from captured content and samples deterministically', () => {
    expect(contentText(JSON.stringify([{ role: 'system', content: 's' }, { role: 'user', parts: [{ type: 'text', content: 'hello' }] }]), 'input')).toBe('hello');
    expect(contentText('{"output":"done"}', 'output')).toBe('done');
    expect(sampled('x', 1)).toBe(true);
    expect(sampled('abc', 0.5)).toBe(sampled('abc', 0.5));
  });
});

describe('annotations and feedback', () => {
  it('seeds default annotation configs', async () => {
    const r = await api.get('/v1/annotation-configs');
    expect(r.body.items.map((c: any) => c.name)).toEqual(expect.arrayContaining(['user_feedback', 'correctness', 'helpfulness', 'note']));
  });

  it('lets a reviewer label a trace, validates against the config, and updates in place', async () => {
    expect((await api.post('/v1/annotations', { trace_id: T1, name: 'correctness', label: 'great' })).status).toBe(400);
    const a = await api.post('/v1/annotations', { trace_id: T1, name: 'correctness', label: 'incorrect', explanation: 'Wrong user' });
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ agent_id: agentId, source: 'human', score: 0, target_type: 'trace' });
    const b = await api.post('/v1/annotations', { trace_id: T1, name: 'correctness', label: 'correct' });
    expect(b.body.annotation_id).toBe(a.body.annotation_id);
    expect(b.body.score).toBe(1);
    expect((await api.post('/v1/annotations', { trace_id: T1, span_id: 'abc', name: 'note', explanation: 'x' })).status).toBe(422);
    const list = await api.get(`/v1/annotations?trace_id=${T1}`);
    expect(list.body.items).toHaveLength(1);
  });

  it('records end-user thumbs up and down from the SDK', async () => {
    const up = await api.post('/v1/feedback', { trace_id: T1, label: 'thumbs_up', user_id: 'u-1', comment: 'quick' });
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({ name: 'user_feedback', score: 1 });
    // The same user changes their mind: one vote, updated.
    const down = await api.post('/v1/feedback', { trace_id: T1, label: 'thumbs_down', user_id: 'u-1' });
    expect(down.body.annotation_id).toBe(up.body.annotation_id);
    await api.post('/v1/feedback', { session_id: SESSION, agent_id: agentId, label: 'thumbs_up' });
    const s = await api.get(`/v1/annotations?session_id=${SESSION}`);
    expect(s.body.items[0]).toMatchObject({ source: 'end_user', target_type: 'session' });
  });
});

describe('evaluators and live scoring', () => {
  it('validates evaluator definitions and previews a result', async () => {
    expect((await api.post('/v1/evaluators', { name: 'x', kind: 'builtin', template: 'nope' })).status).toBe(400);
    expect((await api.post('/v1/evaluators', { name: 'x', kind: 'builtin', template: 'exact_match' })).status).toBe(400);
    expect((await api.post('/v1/evaluators', { name: 'x', kind: 'llm_judge', template: 'correctness' })).status).toBe(400);
    const p = await api.post('/v1/evaluators/preview', { kind: 'builtin', template: 'pii_leak', output: 'call 555-123-4567 or jane@example.com' });
    expect(p.body.result.label).toBe('leak');
    const lib = await api.get('/v1/evaluators/library');
    expect(lib.body.builtin.length).toBeGreaterThan(5);
  });

  it('scores finished traces with built-in evaluators and stores the results as annotations', async () => {
    const ev = (await api.post('/v1/evaluators', { name: 'no-errors', kind: 'builtin', template: 'error_free', sample_rate: 1, delay_seconds: 0 })).body;
    const pii = (await api.post('/v1/evaluators', { name: 'pii', kind: 'builtin', template: 'pii_leak', sample_rate: 1, delay_seconds: 0, agent_ids: [agentId] })).body;
    expect(ev.evaluator_id).toBeTruthy();
    const out: any = await withTenant(tenantId, (db) => HANDLERS['evaluations.run'](db, tenantId, {}));
    expect(out['no-errors']).toMatchObject({ examined: 3, evaluated: 3, failed: 0 });
    // T2 has no captured content: skipped by the content-based evaluator.
    expect(out.pii).toMatchObject({ evaluated: 2, skipped: 1 });
    const t2 = await api.get(`/v1/annotations?trace_id=${T2}&source=evaluator`);
    expect(t2.body.items[0]).toMatchObject({ name: 'no-errors', label: 'error', score: 0, evaluator_id: ev.evaluator_id });
    const t1 = await api.get(`/v1/annotations?trace_id=${T1}&name=pii`);
    expect(t1.body.items[0].label).toBe('leak');
    // The watermark moved, so a second pass finds nothing new in this window.
    const evs = (await api.get('/v1/evaluators')).body.items;
    const noErr = evs.find((e: any) => e.name === 'no-errors');
    expect([Number(noErr.evaluated), noErr.results_24h, Number(noErr.pass_rate_24h).toFixed(2)]).toEqual([3, 3, '0.67']);
    expect(evs.find((e: any) => e.name === 'pii').watermark).toBeTruthy();
    expect(pii.agent_ids).toEqual([agentId]);
  });

  it('runs an LLM judge on sessions with the tenant key and records failures', async () => {
    let calls = 0;
    setJudgeForTests(async (_db, _t, c) => {
      calls++;
      expect(c.keyId).toBe(keyId);
      expect(c.user).toContain('<CONVERSATION>');
      return { text: '{"label":"frustrated","explanation":"User repeated the request"}', tokens: 120 };
    });
    const ev = (await api.post('/v1/evaluators', { name: 'frustration', kind: 'llm_judge', template: 'user_frustration', target: 'session', sample_rate: 1, delay_seconds: 0, judge_key_id: keyId, judge_model: 'gpt-4.1-mini' })).body;
    const stats = await withTenant(tenantId, (db) => runEvaluator(db, tenantId, ev, new Date('2026-12-15T05:00:00Z')));
    expect(stats).toMatchObject({ evaluated: 1, tokens: 120 });
    expect(calls).toBe(1);
    const a = await api.get(`/v1/annotations?session_id=${SESSION}&source=evaluator`);
    expect(a.body.items[0]).toMatchObject({ name: 'frustration', label: 'frustrated', score: 0, target_type: 'session' });
    setJudgeForTests(async () => ({ text: 'no json here', tokens: 5 }));
    const bad = await withTenant(tenantId, async (db) => { await db.query(`UPDATE evaluator SET watermark = NULL WHERE evaluator_id = $1`, [ev.evaluator_id]); return runEvaluator(db, tenantId, { ...ev, watermark: null }, new Date('2026-12-15T05:00:00Z')); });
    expect(bad).toMatchObject({ evaluated: 0, failed: 1 });
    const row = (await api.get('/v1/evaluators')).body.items.find((e: any) => e.name === 'frustration');
    expect(row.last_error).toMatch(/no JSON/);
  });

  it('summarizes quality and builds a review queue of unreviewed runs', async () => {
    const s = await api.get(`/v1/quality/summary?agent_id=${agentId}`);
    expect(s.status).toBe(200);
    const fb = s.body.metrics.find((m: any) => m.name === 'user_feedback');
    expect(fb).toMatchObject({ source: 'end_user', n: 2 });
    expect(s.body.agents[0]).toMatchObject({ agent_id: agentId, reviewed: 1 });
    const q = await api.get('/v1/quality/review-queue');
    // T1 has a reviewer annotation; the error run T2 comes first.
    expect(q.body.items.map((x: any) => x.trace_id)).toEqual([T2, T3]);
  });
});

describe('Phoenix evaluations import (TEL-09)', () => {
  it('reads spans and span annotations from Phoenix and imports them idempotently', async () => {
    const calls: string[] = [];
    const ctx: any = {
      config: { base_url: 'https://phoenix.example.com', project: 'helpdesk', auth: 'none', lookback_hours: 6 },
      credential: async () => { throw new Error('not used'); },
      highWaterMark: {}, mappings: {},
      http: {
        json: async (url: string) => {
          calls.push(url);
          if (url.includes('/spans?')) {
            return url.includes('cursor=') ? { data: [{ context: { trace_id: T3.toUpperCase(), span_id: 'bbbbbbbbbbbbbbbb' } }], next_cursor: null }
              : { data: [{ context: { trace_id: T1, span_id: 'aaaaaaaaaaaaaaaa' } }], next_cursor: 'c2' };
          }
          return { data: [
            { id: 'ann-1', span_id: 'aaaaaaaaaaaaaaaa', name: 'Hallucination', annotator_kind: 'LLM', result: { label: 'factual', score: 1, explanation: 'ok' } },
            { id: 'ann-2', span_id: 'bbbbbbbbbbbbbbbb', name: 'qa_correctness', annotator_kind: 'CODE', result: { label: null, score: 0.2 } },
            { id: 'ann-3', span_id: 'cccccccccccccccc', name: 'orphan', annotator_kind: 'HUMAN', result: { score: 1 } }
          ], next_cursor: null };
        },
        text: async () => ''
      }
    };
    const out = await phoenix.evaluations!(ctx);
    expect(calls[0]).toMatch(/^https:\/\/phoenix\.example\.com\/v1\/projects\/helpdesk\/spans\?start_time=/);
    expect(calls.some((u) => u.includes('span_annotations?') && u.includes('span_ids=aaaaaaaaaaaaaaaa') && u.includes('span_ids=bbbbbbbbbbbbbbbb'))).toBe(true);
    expect(out.records).toHaveLength(2);
    const res = await withTenant(tenantId, (db) => importAnnotations(db, tenantId, 'phoenix', out.records));
    expect(res).toEqual({ written: 2, unmatched: 0, skipped: 0 });
    await withTenant(tenantId, (db) => importAnnotations(db, tenantId, 'phoenix', out.records));
    const a = await api.get(`/v1/annotations?trace_id=${T1}&source=import`);
    expect(a.body.items).toHaveLength(1);
    expect(a.body.items[0]).toMatchObject({ name: 'hallucination', label: 'factual', score: 1, target_type: 'span', span_id: 'aaaaaaaaaaaaaaaa', external_source: 'phoenix', agent_id: agentId });
    const cat = await api.get('/v1/connectors/catalogue');
    expect(cat.body.items.find((x: any) => x.kind === 'phoenix')).toMatchObject({ functions: ['evaluations'], maturity: 'preview' });
  });
});
