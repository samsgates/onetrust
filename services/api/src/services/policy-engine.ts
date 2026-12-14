import { config } from '../config.js';
import { unavailable } from '../lib/errors.js';

/**
 * Client for the policy engine embedded in the gateway (Go, OPA). The API never evaluates
 * Rego itself, so authoring, tests, dry runs and enforcement use the same engine.
 */
export interface PolicyEngine {
  compile(rego: string): Promise<{ ok: boolean; errors: string[]; package?: string }>;
  test(rego: string, testsRego: string): Promise<{ passed: number; failed: number; results: { name: string; pass: boolean; error?: string }[] }>;
  evaluate(rego: string, inputs: unknown[]): Promise<{ decisions: any[]; errors: string[] }>;
}

async function call(path: string, body: unknown): Promise<any> {
  const res = await fetch(`${config().GATEWAY_INTERNAL_URL}${path}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config().INTERNAL_SERVICE_TOKEN}` },
    signal: AbortSignal.timeout(60_000)
  }).catch((e) => { throw unavailable(`Policy engine unreachable: ${e.message}`); });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw unavailable(`Policy engine error: ${out.error ?? res.status}`);
  return out;
}

class HttpPolicyEngine implements PolicyEngine {
  compile(rego: string) { return call('/internal/policy/compile', { rego }); }
  test(rego: string, testsRego: string) { return call('/internal/policy/test', { rego, tests: testsRego }); }
  evaluate(rego: string, inputs: unknown[]) { return call('/internal/policy/evaluate', { rego, inputs }); }
}

let engine: PolicyEngine = new HttpPolicyEngine();
export const policyEngine = () => engine;
export const setPolicyEngineForTests = (e: PolicyEngine) => { engine = e; };

/** Ask every gateway replica to pull the latest bundle now (kill switch, key revocation). Best effort: gateways also poll. */
export async function refreshGateways(): Promise<boolean> {
  try {
    const res = await fetch(`${config().GATEWAY_INTERNAL_URL}/internal/bundle/refresh`, {
      method: 'POST', headers: { authorization: `Bearer ${config().INTERNAL_SERVICE_TOKEN}` }, signal: AbortSignal.timeout(5_000)
    });
    await res.body?.cancel().catch(() => undefined);
    return res.ok;
  } catch {
    return false;
  }
}

/** Ask every gateway replica to drop cached provider credentials now (model API key created/rotated/deleted). */
export async function refreshGatewayCredentials(): Promise<boolean> {
  try {
    const res = await fetch(`${config().GATEWAY_INTERNAL_URL}/internal/credentials/refresh`, {
      method: 'POST', headers: { authorization: `Bearer ${config().INTERNAL_SERVICE_TOKEN}` }, signal: AbortSignal.timeout(5_000)
    });
    await res.body?.cancel().catch(() => undefined);
    return res.ok;
  } catch {
    return false;
  }
}
