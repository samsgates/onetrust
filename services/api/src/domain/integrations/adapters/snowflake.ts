import type { Adapter, AdapterContext, DiscoveredAgent } from '../types.js';
import { httpsBase, snowflakeKeyPairJwt } from './cloud-auth.js';

/**
 * Snowflake Cortex Agents: SHOW AGENTS IN ACCOUNT through the SQL API (v2/statements).
 * Credential: a programmatic access token {"token"}, an OAuth token {"access_token"}, or key pair
 * {"user","private_key"} for a role that has USAGE on the agents to report.
 */
const IDENT = /^[A-Za-z_][A-Za-z0-9_$]{0,254}$/;
const accountUrl = (ctx: AdapterContext) => httpsBase(ctx.config.account_url, 'account_url');
/** Account identifier from https://<account>.snowflakecomputing.com. */
const accountId = (ctx: AdapterContext) => String(ctx.config.account ?? new URL(accountUrl(ctx)).hostname.split('.snowflakecomputing.com')[0]);

async function headers(ctx: AdapterContext): Promise<Record<string, string>> {
  const c = await ctx.credential();
  const h: Record<string, string> = { 'content-type': 'application/json', 'User-Agent': 'control-tower-connector/1.0' };
  if (c.private_key && c.user) {
    h.authorization = `Bearer ${await snowflakeKeyPairJwt(accountId(ctx), c.user, c.private_key)}`;
    h['X-Snowflake-Authorization-Token-Type'] = 'KEYPAIR_JWT';
  } else if (c.access_token) {
    h.authorization = `Bearer ${c.access_token}`;
    h['X-Snowflake-Authorization-Token-Type'] = 'OAUTH';
  } else if (c.token) {
    h.authorization = `Bearer ${c.token}`;
    h['X-Snowflake-Authorization-Token-Type'] = 'PROGRAMMATIC_ACCESS_TOKEN';
  } else throw new Error('Snowflake credential needs a token, an access_token, or user and private_key');
  return h;
}

/** Run one statement and return its rows as objects keyed by lower-case column name, following partitions. */
export async function snowflakeQuery(ctx: AdapterContext, statement: string): Promise<Record<string, any>[]> {
  const base = accountUrl(ctx);
  const body: Record<string, unknown> = { statement, timeout: 60 };
  for (const k of ['warehouse', 'role'] as const) {
    if (ctx.config[k]) {
      if (!IDENT.test(String(ctx.config[k]))) throw new Error(`Invalid Snowflake ${k}`);
      body[k] = String(ctx.config[k]);
    }
  }
  let j: any = await ctx.http.json(`${base}/api/v2/statements`, { method: 'POST', headers: await headers(ctx), body: JSON.stringify(body) });
  // 202 with code 333334 means still running: poll the handle for up to about a minute.
  for (let i = 0; j?.code === '333334' && j?.statementHandle && i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    j = await ctx.http.json(`${base}/api/v2/statements/${encodeURIComponent(j.statementHandle)}`, { headers: await headers(ctx) });
  }
  const cols: string[] = (j?.resultSetMetaData?.rowType ?? []).map((c: any) => String(c.name).toLowerCase());
  const rows: any[][] = [...(j?.data ?? [])];
  const partitions = j?.resultSetMetaData?.partitionInfo?.length ?? 1;
  for (let p = 1; p < partitions && p < 1000; p++) {
    const next: any = await ctx.http.json(`${base}/api/v2/statements/${encodeURIComponent(j.statementHandle)}?partition=${p}`, { headers: await headers(ctx) });
    rows.push(...(next?.data ?? []));
  }
  return rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]])));
}

function parseProfile(v: unknown): Record<string, any> {
  if (!v) return {};
  if (typeof v === 'object') return v as Record<string, any>;
  try { return JSON.parse(String(v)) ?? {}; } catch { return {}; }
}

export const snowflake: Adapter = {
  kind: 'snowflake', title: 'Snowflake Cortex Agents', vendor: 'Snowflake', category: 'agent_platform', maturity: 'preview',
  functions: ['discover'],
  scopes: { read: ['SHOW AGENTS (USAGE or OWNERSHIP on each agent)'], act: [] },
  configFields: [
    { key: 'account_url', label: 'Account URL', required: true, example: 'https://myorg-myaccount.snowflakecomputing.com' },
    { key: 'role', label: 'Role', required: false, example: 'CONTROL_TOWER_READER' },
    { key: 'warehouse', label: 'Warehouse', required: false, example: 'COMPUTE_WH' }
  ],
  async test(ctx) {
    await snowflakeQuery(ctx, 'SELECT CURRENT_ACCOUNT()');
    return { ok: true, detail: 'SQL API authenticated' };
  },
  async discover(ctx) {
    const env = accountId(ctx);
    const rows = await snowflakeQuery(ctx, 'SHOW AGENTS IN ACCOUNT');
    return rows.map((r): DiscoveredAgent => {
      const fqn = `${r.database_name}.${r.schema_name}.${r.name}`;
      const profile = parseProfile(r.profile);
      return { platform: 'snowflake', platform_agent_id: fqn, name: profile.display_name || r.name, description: r.comment ?? '', environment: env, status: 'active',
        endpoint: `${accountUrl(ctx)}/api/v2/databases/${r.database_name}/schemas/${r.schema_name}/agents/${r.name}:run`,
        raw: { kind: 'cortex_agent', owner: r.owner, created_on: r.created_on, database: r.database_name, schema: r.schema_name } };
    });
  }
};
