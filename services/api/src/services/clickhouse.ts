import { config } from '../config.js';
import { unavailable } from '../lib/errors.js';

/**
 * Minimal ClickHouse HTTP client with server-side parameter binding ({name:Type}).
 * Every telemetry query must filter on tenant_id; callers pass it as a parameter.
 */
export interface TelemetryStore {
  query<T = Record<string, unknown>>(sql: string, params: Record<string, unknown>): Promise<T[]>;
  available(): boolean;
}

class ClickHouseStore implements TelemetryStore {
  constructor(private readonly url: string) {}
  available() { return true; }
  async query<T>(sql: string, params: Record<string, unknown>): Promise<T[]> {
    if (!/\{tenant_id:UUID\}/.test(sql)) throw new Error('Telemetry queries must be scoped by {tenant_id:UUID}');
    const cfg = config();
    const u = new URL(this.url);
    u.searchParams.set('database', cfg.CLICKHOUSE_DATABASE);
    u.searchParams.set('default_format', 'JSONEachRow');
    u.searchParams.set('max_execution_time', '30');
    u.searchParams.set('readonly', '2');
    for (const [k, v] of Object.entries(params)) u.searchParams.set(`param_${k}`, Array.isArray(v) ? `[${v.map((x) => `'${String(x).replace(/'/g, "\\'")}'`).join(',')}]` : String(v));
    const res = await fetch(u, {
      method: 'POST', body: sql,
      headers: { 'X-ClickHouse-User': cfg.CLICKHOUSE_USER, 'X-ClickHouse-Key': cfg.CLICKHOUSE_PASSWORD },
      signal: AbortSignal.timeout(35_000)
    }).catch((e) => { throw unavailable(`Telemetry store unreachable: ${e.message}`); });
    const text = await res.text();
    if (!res.ok) throw unavailable(`Telemetry query failed: ${text.slice(0, 300)}`);
    return text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as T);
  }
}

class NullStore implements TelemetryStore {
  available() { return false; }
  async query<T>(): Promise<T[]> { return []; }
}

let store: TelemetryStore | undefined;
export function telemetry(): TelemetryStore {
  if (!store) store = config().CLICKHOUSE_URL ? new ClickHouseStore(config().CLICKHOUSE_URL!) : new NullStore();
  return store;
}
export const setTelemetryForTests = (s: TelemetryStore) => { store = s; };
