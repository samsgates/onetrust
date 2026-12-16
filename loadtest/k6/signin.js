// Sign-in burst (for example 9 am): checks that sign-in stays fast and that the per-IP limit on
// sign-in endpoints answers 429 rather than falling over. Expect 429s once one IP exceeds
// AUTH_RATE_LIMIT_PER_MINUTE; run from several load generators to test real capacity.
import http from 'k6/http';
import { check } from 'k6';
import { BASE } from './lib.js';

export const options = {
  scenarios: { burst: { executor: 'constant-arrival-rate', rate: Number(__ENV.RATE || 5), timeUnit: '1s', duration: __ENV.DURATION || '30s', preAllocatedVUs: 10, maxVUs: 50 } },
  thresholds: { 'http_req_duration{expected_response:true}': ['p(95)<1500'] }
};

export default function () {
  const r = http.post(`${BASE}/v1/auth/login`, JSON.stringify({ tenant: __ENV.TENANT || undefined, email: __ENV.EMAIL, password: __ENV.PASSWORD }),
    { headers: { 'content-type': 'application/json' }, responseCallback: http.expectedStatuses(200, 429) });
  check(r, { 'signed in or throttled': (x) => x.status === 200 || x.status === 429 });
}
