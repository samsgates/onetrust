// Console read traffic: what people's browsers do when they open the main screens.
// Ramps to VUS concurrent users (default 50) and holds for DURATION (default 2m).
// Each VU is one user who opens a screen every 1-3 seconds.
import http from 'k6/http';
import { check, group, sleep } from 'k6';
import { BASE, auth, signIn } from './lib.js';

const VUS = Number(__ENV.VUS || 50);
export const options = {
  scenarios: {
    console: {
      executor: 'ramping-vus',
      stages: [
        { duration: __ENV.RAMP || '30s', target: VUS },
        { duration: __ENV.DURATION || '2m', target: VUS },
        { duration: '10s', target: 0 }
      ]
    }
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    'http_req_duration{kind:list}': ['p(95)<500'],
    'http_req_duration{kind:summary}': ['p(95)<800'],
    checks: ['rate>0.99']
  }
};

// Screens and the API calls each one makes when it opens.
const SCREENS = {
  overview: ['/v1/me', '/v1/agents/summary', '/v1/costs/summary', '/v1/findings?status=open&limit=20', '/v1/inbox'],
  agents: ['/v1/agents?limit=50', '/v1/agents/summary', '/v1/business-units'],
  guardrails: ['/v1/guardrails/summary', '/v1/guardrails/decisions?limit=50'],
  compliance: ['/v1/compliance/summary', '/v1/compliance/controls'],
  cost: ['/v1/costs/summary', '/v1/costs/by-platform', '/v1/costs/budgets'],
  intake: ['/v1/intake/items?limit=50', '/v1/intake/metrics'],
  audit: ['/v1/audit?limit=50']
};
const NAMES = Object.keys(SCREENS);

export function setup() { return { token: signIn() }; }

export default function (data) {
  const screen = NAMES[Math.floor(Math.random() * NAMES.length)];
  group(screen, () => {
    const reqs = SCREENS[screen].map((path) => ['GET', `${BASE}${path}`, null, {
      ...auth(data.token), tags: { name: path.split('?')[0], kind: /summary|metrics/.test(path) ? 'summary' : 'list' }
    }]);
    for (const r of http.batch(reqs)) check(r, { 'status 200': (x) => x.status === 200 });
  });
  sleep(1 + Math.random() * 2);
}
