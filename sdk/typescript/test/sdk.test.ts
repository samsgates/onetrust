import { describe, expect, it, vi } from 'vitest';
import { Blocked, ControlPlane, Gateway } from '../src/index.js';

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
});
