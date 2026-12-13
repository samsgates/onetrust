import { config } from '../config.js';
import { unavailable } from '../lib/errors.js';
import { isUuid } from '../lib/uuid.js';

/** Formats a single parameter value for ClickHouse HTTP parameter binding (escaping backslashes first). */
export function formatClickHouseParam(v: unknown): string {
  if (v === undefined || v === null) throw new Error('ClickHouse parameter must not be null or undefined');
  if (Array.isArray(v)) {
    return `[${v.map((x) => {
      if (x === undefined || x === null) throw new Error('ClickHouse array parameter element must not be null or undefined');
      return `'${String(x).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    }).join(',')}]`;
  }
  return String(v);
}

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
    if (!isUuid(params.tenant_id)) throw new Error('Telemetry query tenant_id must be a valid UUID');
    const cfg = config();
    const u = new URL(this.url);
    u.searchParams.set('database', cfg.CLICKHOUSE_DATABASE);
    u.searchParams.set('default_format', 'JSONEachRow');
    u.searchParams.set('max_execution_time', '30');
    u.searchParams.set('readonly', '1');
    const form = new URLSearchParams();
    form.set('query', sql);
    for (const [k, v] of Object.entries(params)) form.set(`param_${k}`, formatClickHouseParam(v));
    const res = await fetch(u, {
      method: 'POST', body: form.toString(),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'X-ClickHouse-User': cfg.CLICKHOUSE_USER,
        'X-ClickHouse-Key': cfg.CLICKHOUSE_PASSWORD
      },
      signal: AbortSignal.timeout(35_000)
    }).catch((e) => { throw unavailable(`Telemetry store unreachable: ${e.message}`); });
    const text = await res.text();
    if (!res.ok) throw unavailable(`Telemetry query failed (HTTP ${res.status})`);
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
