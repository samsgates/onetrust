import { describe, expect, it, vi } from 'vitest';
import { ApprovalTimeout, Blocked, ControlPlane, Gateway } from '../src/index.js';

const res = (body: unknown, status = 200, contentType = 'application/json') =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': contentType } });

describe('SDK hardening', () => {
  it('fails closed when require_approval omits approval.request_id', async () => {
    const g = new Gateway({
      url: 'https://gw',
      agentKey: 'k',
      fetch: vi.fn().mockResolvedValue(res({ decision_id: 'd1', decision: 'require_approval', reasons: ['needs review'] })),
    });
    await expect(g.waitForApproval(await g.decide({ phase: 'tool_call', tool: 'x' }))).rejects.toBeInstanceOf(Blocked);
  });

  it('honors expired approval on_timeout allow vs deny', async () => {
    const fDeny = vi.fn()
      .mockResolvedValueOnce(res({ decision_id: 'd1', decision: 'require_approval', reasons: [], approval: { required: true, request_id: 'r1', on_timeout: 'deny' } }))
      .mockResolvedValueOnce(res({ request_id: 'r1', status: 'expired' }));
    const gDeny = new Gateway({ url: 'https://gw', agentKey: 'k', fetch: fDeny });
    await expect(gDeny.waitForApproval(await gDeny.decide({ phase: 'tool_call', tool: 'x' }), { pollMs: 1 })).rejects.toBeInstanceOf(ApprovalTimeout);

    const fAllow = vi.fn()
      .mockResolvedValueOnce(res({ decision_id: 'd2', decision: 'require_approval', reasons: [], approval: { required: true, request_id: 'r2', on_timeout: 'allow' } }))
      .mockResolvedValueOnce(res({ request_id: 'r2', status: 'expired' }));
    const gAllow = new Gateway({ url: 'https://gw', agentKey: 'k', fetch: fAllow });
    const d = await gAllow.waitForApproval(await gAllow.decide({ phase: 'tool_call', tool: 'x' }), { pollMs: 1 });
    expect(d.decision).toBe('allow');
  });

  it('extracts string values from MCP tool arguments into content for PII/injection inspection', async () => {
    const f = vi.fn().mockResolvedValue(res({ decision_id: 'd3', decision: 'allow', reasons: [] }));
    const g = new Gateway({ url: 'https://gw', agentKey: 'k', fetch: f });
    await g.checkMcpTool('crm', 'add_note', { arguments: { customer: 'Alice', details: { email: 'alice@example.com' } } });
    const sent = JSON.parse(f.mock.calls[0][1].body);
    expect(sent.content).toContain('Alice');
    expect(sent.content).toContain('alice@example.com');
  });

  it('ControlPlane sends Idempotency-Key and rejects non-JSON HTML responses', async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(res({ accepted: 1 }, 202))
      .mockResolvedValueOnce(res('<html>502 Bad Gateway</html>', 200, 'text/html'));
    const cp = new ControlPlane({ url: 'https://api', apiKey: 'sk.1.2', fetch: f });
    await cp.sendEvents([{ system: 'sn', object: 'inc', record_id: '1', event_type: 'closed' }]);
    expect(f.mock.calls[0][1].headers['idempotency-key']).toBeTruthy();
    await expect(cp.agents()).rejects.toThrow(/Expected JSON/);
  });
});
