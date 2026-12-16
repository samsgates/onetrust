import { afterAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetch as undiciFetch } from 'undici';
import { parseTrustProxy } from '../src/http/app.js';
import { outboundAgent, safeFetch } from '../src/lib/outbound.js';
import { config, setConfigForTests } from '../src/config.js';
import { makeApp, makeTenant } from './helpers.js';
import { closePool } from '../src/db/pool.js';

afterAll(async () => { await closePool(); });

describe('security hardening', () => {
  it('only honours X-Forwarded-For from trusted proxies', async () => {
    const app = Fastify({ trustProxy: parseTrustProxy('loopback,linklocal,uniquelocal') as boolean });
    app.get('/ip', async (req) => ({ ip: req.ip }));
    // The client prepends a forged hop; the real client is the last untrusted address.
    const r = await app.inject({ url: '/ip', remoteAddress: '172.18.0.5', headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.9, 10.0.0.2' } });
    expect(r.json().ip).toBe('203.0.113.9');
    // A direct, untrusted caller cannot pick its own address.
    const direct = await app.inject({ url: '/ip', remoteAddress: '198.51.100.7', headers: { 'x-forwarded-for': '6.6.6.6' } });
    expect(direct.json().ip).toBe('198.51.100.7');
    await app.close();
    expect(parseTrustProxy('2')).toBe(2);
    expect(parseTrustProxy('true')).toBe(true);
    expect(parseTrustProxy('false')).toBe(false);
  });

  it('re-checks the address at connect time so DNS rebinding cannot reach private hosts', async () => {
    const srv = createServer((_q, s) => { s.end('internal'); });
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
    const port = (srv.address() as AddressInfo).port;
    try {
      // "localhost" stands in for a public name whose second DNS answer is private.
      await expect(undiciFetch(`http://localhost:${port}/`, { dispatcher: outboundAgent() })).rejects.toMatchObject({ cause: { code: 'EPRIVATEADDR' } });
      await expect(safeFetch(`http://127.0.0.1:${port}/`)).rejects.toThrow(/private|reserved|https/);
    } finally {
      srv.close();
    }
  });

  it('refuses bare id_token sign-in unless explicitly enabled', async () => {
    const app = await makeApp();
    const t = await makeTenant();
    const token = (await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { tenant: t.slug, email: t.email, password: 'a-long-test-password-123' } })).json().access_token;
    await app.inject({ method: 'PUT', url: '/v1/admin/sso', headers: { authorization: `Bearer ${token}` },
      payload: { enabled: true, provider: 'custom', issuer: 'https://idp.example.com', client_id: 'abc', local_auth_enabled: true } });
    const r = await app.inject({ method: 'POST', url: '/v1/auth/oidc/exchange', payload: { tenant: t.slug, id_token: 'eyJhbGciOiJSUzI1NiJ9.e30.c2ln' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().detail).toMatch(/authorization code/);
    await app.close();
  });

  it('protects /metrics with a bearer token when one is configured', async () => {
    const saved = config();
    setConfigForTests({ ...saved, METRICS_TOKEN: 'metrics-secret-0123456789' });
    const app = await makeApp();
    try {
      expect((await app.inject({ url: '/metrics' })).statusCode).toBe(401);
      expect((await app.inject({ url: '/metrics', headers: { authorization: 'Bearer wrong' } })).statusCode).toBe(401);
      expect((await app.inject({ url: '/metrics', headers: { authorization: 'Bearer metrics-secret-0123456789' } })).statusCode).toBe(200);
    } finally {
      await app.close();
      setConfigForTests(saved);
    }
  });
});
