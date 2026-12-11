import { config } from '../config.js';
import { unavailable } from '../lib/errors.js';

/**
 * OpenFGA client (FR-GOV-02). Relationship tuples are written to OpenFGA and mirrored in
 * access_tuple for listing and access reviews. Checks go to OpenFGA.
 */
export interface Tuple { user: string; relation: string; object: string }
export interface Fga {
  configured(): boolean;
  check(t: Tuple, contextualTuples?: Tuple[]): Promise<boolean>;
  write(writes: Tuple[], deletes?: Tuple[]): Promise<void>;
}

class OpenFga implements Fga {
  configured() { return true; }
  private async req(path: string, body: unknown) {
    const cfg = config();
    const res = await fetch(`${cfg.OPENFGA_API_URL}/stores/${cfg.OPENFGA_STORE_ID}${path}`, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...(cfg.OPENFGA_API_TOKEN ? { authorization: `Bearer ${cfg.OPENFGA_API_TOKEN}` } : {}) },
      signal: AbortSignal.timeout(5000)
    }).catch((e) => { throw unavailable(`OpenFGA unreachable: ${e.message}`); });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw unavailable(`OpenFGA error: ${out.message ?? res.status}`);
    return out;
  }
  async check(t: Tuple, contextual: Tuple[] = []): Promise<boolean> {
    const out = await this.req('/check', {
      tuple_key: t, authorization_model_id: config().OPENFGA_MODEL_ID,
      ...(contextual.length ? { contextual_tuples: { tuple_keys: contextual } } : {})
    });
    return !!out.allowed;
  }
  async write(writes: Tuple[], deletes: Tuple[] = []): Promise<void> {
    if (!writes.length && !deletes.length) return;
    await this.req('/write', {
      authorization_model_id: config().OPENFGA_MODEL_ID,
      ...(writes.length ? { writes: { tuple_keys: writes, on_duplicate: 'ignore' } } : {}),
      ...(deletes.length ? { deletes: { tuple_keys: deletes, on_missing: 'ignore' } } : {})
    });
  }
}

class Unconfigured implements Fga {
  configured() { return false; }
  async check(): Promise<boolean> { throw unavailable('OpenFGA is not configured (OPENFGA_API_URL, OPENFGA_STORE_ID)'); }
  async write(): Promise<void> { throw unavailable('OpenFGA is not configured (OPENFGA_API_URL, OPENFGA_STORE_ID)'); }
}

let fga: Fga | undefined;
export function fgaClient(): Fga {
  if (!fga) fga = config().OPENFGA_API_URL && config().OPENFGA_STORE_ID ? new OpenFga() : new Unconfigured();
  return fga;
}
export const setFgaForTests = (f: Fga) => { fga = f; };
