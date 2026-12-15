import { describe, expect, it, vi } from 'vitest';
import { Blocked, ControlPlane, Gateway, delegationFromHeaders } from '../src/index.js';

const res = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('Gateway', () => {
  it('sends the agent key and returns the decision', async () => {
    const f = vi.fn().mockResolvedValue(res({ decision_id: 'd', decision: 'allow', reasons: [] }));
    const g = new Gateway({ url: 'https://gw', agentKey: 'ak_a.b', fetch: f });
    const d = await g.decide({ phase: 'tool_call', tool: 'crm.update', operation: 'write' });
    expect(d.decision).toBe('allow');
    expect(f.mock.calls[0][1].headers['x-agent-key']).toBe('ak_a.b');
    expect(JSON.parse(f.mock.calls[0][1].body).action).toEqual({ tool: 'crm.update', operation: 'write' });
  });
  it('throws Blocked on deny', async () => {
    const g = new Gateway({ url: 'https://gw', agentKey: 'k', fetch: vi.fn().mockResolvedValue(res({ decision_id: 'd', decision: 'deny', reasons: ['no'] })) });
    await expect(g.check({ phase: 'tool_call', tool: 'x' })).rejects.toBeInstanceOf(Blocked);
  });
  it('waits for an approval', async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(res({ decision_id: 'd', decision: 'require_approval', reasons: [], approval: { required: true, request_id: 'r' } }))
      .mockResolvedValueOnce(res({ request_id: 'r', status: 'pending' }))
      .mockResolvedValueOnce(res({ request_id: 'r', status: 'approved' }));
    const g = new Gateway({ url: 'https://gw', agentKey: 'k', fetch: f });
    const d = await g.waitForApproval(await g.decide({ phase: 'tool_call', tool: 'refund' }), { pollMs: 1 });
    expect(d.decision).toBe('allow');
  });
  it('fails open only on transport errors when asked', async () => {
    const down = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    expect((await new Gateway({ url: 'https://gw', agentKey: 'k', failOpen: true, fetch: down }).decide({ phase: 'model_call' })).decision).toBe('allow');
    await expect(new Gateway({ url: 'https://gw', agentKey: 'k', fetch: down }).decide({ phase: 'model_call' })).rejects.toThrow();
  });
  it('guards tool functions', async () => {
    const g = new Gateway({ url: 'https://gw', agentKey: 'k', fetch: vi.fn().mockResolvedValue(res({ decision_id: 'd', decision: 'allow', reasons: [] })) });
    const t = g.guardTool('sum', async (a: number, b: number) => a + b);
    expect(await t(2, 3)).toBe(5);
  });
  it('checks MCP tool calls against the registry', async () => {
    const f = vi.fn().mockResolvedValue(res({ decision_id: 'd', decision: 'deny', reasons: ['tool not approved'], rule_ids: ['mcp_tool_not_approved'] }));
    const g = new Gateway({ url: 'https://gw/', agentKey: 'k', fetch: f });
    expect(g.mcpUrl('github tools')).toBe('https://gw/mcp/github%20tools');
    await expect(g.checkMcpTool('github', 'create_issue', { arguments: { repo: 'a/b' }, operation: 'write' })).rejects.toBeInstanceOf(Blocked);
    const body = JSON.parse(f.mock.calls[0][1].body);
    expect(body).toMatchObject({ phase: 'tool_call', action: { tool: 'github.create_issue', operation: 'write' }, mcp_server: 'github', resource: { repo: 'a/b' } });
    const allow = new Gateway({ url: 'https://gw', agentKey: 'k', fetch: vi.fn().mockResolvedValue(res({ decision_id: 'd', decision: 'allow', reasons: [] })) });
    expect(await allow.guardMcpTool('github', 'search', async (a: { q: string }) => a.q.length)({ q: 'abc' })).toBe(3);
  });
});

describe('ControlPlane', () => {
  it('batches events', async () => {
    const f = vi.fn().mockImplementation(async () => res({ accepted: 1 }, 202));
    const cp = new ControlPlane({ url: 'https://api', apiKey: 'sk.c.s', fetch: f });
    const n = await cp.sendEvents(Array.from({ length: 5 }, (_, i) => ({ system: 'sn', object: 'incident', record_id: String(i), event_type: 'resolved' })), 2);
    expect(n).toBe(5);
    expect(f).toHaveBeenCalledTimes(3);
    expect(f.mock.calls[0][1].headers.authorization).toBe('Bearer sk.c.s');
  });

  it('sends end-user feedback', async () => {
    const f = vi.fn().mockResolvedValue(res({ annotation_id: 'a', name: 'user_feedback', label: 'thumbs_up', score: 1 }, 201));
    const cp = new ControlPlane({ url: 'https://api', apiKey: 'sk.c.s', fetch: f });
    const r = await cp.feedback({ traceId: 'ab'.repeat(16), positive: true, userId: 'u-1' });
    expect(r.score).toBe(1);
    expect(f.mock.calls[0][0]).toBe('https://api/v1/feedback');
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({ name: 'user_feedback', trace_id: 'ab'.repeat(16), label: 'thumbs_up', user_id: 'u-1' });
    await expect(cp.feedback({ positive: false })).rejects.toThrow(/traceId or sessionId/);
  });

  it('runs an experiment over a dataset and submits outputs in batches', async () => {
    const examples = [0, 1, 2].map((i) => ({ example_id: `e${i}`, input: `q${i}`, expected_output: 'ok', metadata: {} }));
    const f = vi.fn()
      .mockResolvedValueOnce(res({ experiment_id: 'x1', examples }, 201))
      .mockResolvedValueOnce(res({ recorded: 2 }))
      .mockResolvedValueOnce(res({ recorded: 1 }))
      .mockResolvedValueOnce(res({ experiment_id: 'x1', status: 'completed', passed: false }));
    const cp = new ControlPlane({ url: 'https://api', apiKey: 'sk.c.s', fetch: f });
    const done = await cp.runExperiment({
      dataset: 'vpn regression', name: 'v2', agentId: 'a1', evaluators: ['contains_expected', { evaluator: 'pii' }], batch: 2,
      task: async (ex) => { if (ex.input === 'q1') throw new Error('model timeout'); return ex.input === 'q2' ? { answer: 'ok' } : 'ok'; }
    });
    expect(done.passed).toBe(false);
    expect(f.mock.calls[0][0]).toBe('https://api/v1/datasets/vpn%20regression/experiments');
    expect(JSON.parse(f.mock.calls[0][1].body)).toMatchObject({ name: 'v2', agent_id: 'a1', source: 'sdk', evaluators: [{ template: 'contains_expected' }, { evaluator: 'pii' }] });
    const b1 = JSON.parse(f.mock.calls[1][1].body).results;
    expect(b1.map((r: any) => r.output ?? r.error)).toEqual(['ok', 'Error: model timeout']);
    expect(JSON.parse(f.mock.calls[2][1].body).results[0].output).toBe('{"answer":"ok"}');
    expect(f.mock.calls[3][0]).toBe('https://api/v1/dataset-experiments/x1/complete');
  });
});

describe('multi-agent delegation', () => {
  const headers = { 'x-agent-parent': 'orch', 'x-agent-root': 'orch', 'x-agent-delegation-depth': '1', 'x-agent-delegation-chain': 'orch' };
  it('asks before delegating and passes the context on to the sub-agent', async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(res({ decision_id: 'd', decision: 'allow', reasons: [], delegation: { parent_agent: 'orch', root_agent: 'orch', target_agent: 'w', depth: 1, declared: true, headers } }))
      .mockResolvedValueOnce(res({ decision_id: 'e', decision: 'allow', reasons: [] }));
    const orch = new Gateway({ url: 'https://gw', agentKey: 'ak_o.x', fetch: f });
    const ctx = await orch.delegate('report-writer', { traceId: 't1' });
    expect(ctx).toEqual({ parentAgent: 'orch', rootAgent: 'orch', depth: 1, chain: ['orch'] });
    expect(JSON.parse(f.mock.calls[0][1].body)).toMatchObject({ phase: 'delegate', target_agent: 'report-writer', trace_id: 't1' });
    const writer = orch.forSubAgent('ak_w.y', ctx);
    await writer.check({ phase: 'model_call', model: 'gpt-4.1' });
    expect(f.mock.calls[1][1].headers).toMatchObject({ 'x-agent-key': 'ak_w.y', 'x-agent-parent': 'orch', 'x-agent-delegation-chain': 'orch' });
    expect(writer.proxyHeaders()['x-agent-root']).toBe('orch');
  });
  it('throws Blocked when the gateway refuses the delegation', async () => {
    const g = new Gateway({ url: 'https://gw', agentKey: 'k', fetch: vi.fn().mockResolvedValue(res({ decision_id: 'd', decision: 'deny', reasons: ['not a registered sub-agent'] })) });
    await expect(g.delegate('stranger')).rejects.toBeInstanceOf(Blocked);
  });
  it('reads the context from incoming request headers', () => {
    expect(delegationFromHeaders(new Headers({ 'X-Agent-Delegation-Chain': 'root, mid' }))).toEqual({ parentAgent: 'mid', rootAgent: undefined, depth: 2, chain: ['root', 'mid'] });
    expect(delegationFromHeaders({ 'content-type': 'x' })).toBeUndefined();
  });
});
