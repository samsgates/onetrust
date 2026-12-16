// Write path: registering agents and updating them, which also writes the audit hash chain
// (a per-tenant serialised append). Constant arrival rate, RATE per second (default 10) for DURATION.
import http from 'k6/http';
import { check } from 'k6';
import { BASE, auth, signIn } from './lib.js';

export const options = {
  scenarios: {
    writes: {
      executor: 'constant-arrival-rate',
      rate: Number(__ENV.RATE || 10), timeUnit: '1s',
      duration: __ENV.DURATION || '1m',
      preAllocatedVUs: 20, maxVUs: 100
    }
  },
  thresholds: { http_req_failed: ['rate<0.01'], http_req_duration: ['p(95)<1000'] }
};

export function setup() { return { token: signIn() }; }

export default function (data) {
  const name = `loadtest-${__VU}-${__ITER}-${Date.now()}`;
  const r = http.post(`${BASE}/v1/agents`, JSON.stringify({
    name, purpose: 'Load test agent', category: 'TASK', platform: 'custom', risk_tier: 2
  }), { ...auth(data.token), tags: { name: 'POST /v1/agents' } });
  check(r, { created: (x) => x.status === 201 || x.status === 200 });
  if (r.status < 300) {
    const id = r.json('agent_id');
    const p = http.patch(`${BASE}/v1/agents/${id}`, JSON.stringify({ description: 'updated by load test' }),
      { ...auth(data.token), tags: { name: 'PATCH /v1/agents/:id' } });
    check(p, { updated: (x) => x.status === 200 });
  }
}
