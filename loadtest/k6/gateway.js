// Runtime guardrail gateway: policy decisions on the agent hot path.
//   GATEWAY_URL  gateway origin (default http://localhost:8081)
//   AGENT_KEY    an agent credential (ak_...) for a registered, active agent
//   RATE         decisions per second (default 200)
import http from 'k6/http';
import { check } from 'k6';

const GW = (__ENV.GATEWAY_URL || 'http://localhost:8081').replace(/\/+$/, '');
export const options = {
  scenarios: {
    decide: {
      executor: 'constant-arrival-rate',
      rate: Number(__ENV.RATE || 200), timeUnit: '1s',
      duration: __ENV.DURATION || '2m',
      preAllocatedVUs: 50, maxVUs: 400
    }
  },
  // Decisions sit in front of every tool call: the design budget is 25 ms at p99.
  thresholds: { http_req_failed: ['rate<0.001'], http_req_duration: ['p(95)<15', 'p(99)<25'] }
};

const PHASES = [
  { phase: 'tool_call', action: { tool: 'servicenow.incident.read' } },
  { phase: 'tool_call', action: { tool: 'servicenow.incident.update' }, resource: { impact: 'low' } },
  { phase: 'input', content: ['Reset the VPN password for user 4411'] },
  { phase: 'output', content: ['Your ticket INC0012345 has been resolved.'] }
];

export default function () {
  const body = PHASES[Math.floor(Math.random() * PHASES.length)];
  const r = http.post(`${GW}/v1/decide`, JSON.stringify(body), {
    headers: { 'content-type': 'application/json', 'x-agent-key': __ENV.AGENT_KEY || '' }, tags: { name: `decide:${body.phase}` }
  });
  check(r, { 'decision returned': (x) => x.status === 200 });
}
