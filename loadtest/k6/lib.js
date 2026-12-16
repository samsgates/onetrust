// Shared helpers for the k6 load tests. Configure with environment variables (k6 -e NAME=value):
//   BASE_URL     API or console origin, e.g. https://staging.example.com (default http://localhost:8080)
//   TENANT       tenant slug (default: the server's default tenant)
//   EMAIL, PASSWORD  a local (break-glass or test) account used to obtain an access token
//   TOKEN        an access token or API key to use instead of EMAIL/PASSWORD
import http from 'k6/http';
import { check, fail } from 'k6';

export const BASE = (__ENV.BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');

export function signIn() {
  if (__ENV.TOKEN) return __ENV.TOKEN;
  if (!__ENV.EMAIL || !__ENV.PASSWORD) fail('Set TOKEN, or EMAIL and PASSWORD');
  const r = http.post(`${BASE}/v1/auth/login`, JSON.stringify({ tenant: __ENV.TENANT || undefined, email: __ENV.EMAIL, password: __ENV.PASSWORD }),
    { headers: { 'content-type': 'application/json' }, tags: { name: 'login' } });
  if (!check(r, { 'signed in': (x) => x.status === 200 })) fail(`sign-in failed: ${r.status} ${r.body}`);
  return r.json('access_token');
}

export const auth = (token) => ({ headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
