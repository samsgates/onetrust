import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, post, qs, setAccessToken } from '../lib/api';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => { vi.restoreAllMocks(); setAccessToken(null); });

describe('api client', () => {
  it('sends the bearer token and an idempotency key on writes', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(200, { ok: true }));
    setAccessToken('tok');
    await post('/v1/things', { a: 1 });
    const [, init] = f.mock.calls[0];
    const h = init!.headers as Record<string, string>;
    expect(h.authorization).toBe('Bearer tok');
    expect(h['idempotency-key']).toMatch(/[0-9a-f-]{36}/);
    expect(init!.body).toBe('{"a":1}');
  });
  it('refreshes once on 401 and retries the request', async () => {
    const f = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(401, { title: 'expired' }))
      .mockResolvedValueOnce(json(200, { access_token: 'new' }))
      .mockResolvedValueOnce(json(200, { items: [1] }));
    const r = await api<any>('/v1/agents');
    expect(r.items).toEqual([1]);
    expect(f.mock.calls[1][0]).toBe('/v1/auth/refresh');
    expect((f.mock.calls[2][1]!.headers as Record<string, string>).authorization).toBe('Bearer new');
  });
  it('raises ApiError with the problem detail', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(422, { title: 'Invalid', detail: 'name is required' }));
    await expect(api('/v1/x')).rejects.toBeInstanceOf(ApiError);
  });
  it('builds query strings without empty values', () => {
    expect(qs({ a: 1, b: '', c: undefined, d: 'x y' })).toBe('?a=1&d=x+y');
  });
});
