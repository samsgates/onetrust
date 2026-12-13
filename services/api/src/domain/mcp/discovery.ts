import type { Db } from '../../db/pool.js';
import { many } from '../../db/pool.js';
import { telemetry } from '../../services/clickhouse.js';
import { config } from '../../config.js';
import { mcpToolRef, recordSightings, type Sighting } from './service.js';

/**
 * Discovery of MCP servers agents use without registration (shadow MCP). Three sources:
 *  - the gateway, which reports calls to unregistered servers and uncatalogued tools as they happen
 *    (POST /internal/mcp/sightings);
 *  - agent telemetry: spans that carry the OpenTelemetry MCP attributes (mcp.method.name, with
 *    server.address or mcp.server.name), which also catches agents that call a server directly
 *    instead of through the gateway;
 *  - agent declarations: tools listed on an agent as "mcp:<server>/<tool>" whose server is not registered.
 * This module runs the last two on demand and from the scheduled discovery job.
 */
export async function scanTelemetry(tenantId: string, hours = 24 * 7): Promise<Sighting[]> {
  if (!telemetry().available()) return [];
  const rows = await telemetry().query<any>(`SELECT server_key, any(endpoint) AS endpoint_url, groupUniqArray(20)(toString(agent_id)) AS agent_list,
      groupUniqArray(100)(tool_name_attr) AS tool_list, count() AS calls_n
    FROM (SELECT agent_id,
        if(attributes['mcp.server.name'] != '', attributes['mcp.server.name'], attributes['server.address']) AS server_key,
        attributes['url.full'] AS endpoint, if(attributes['gen_ai.tool.name'] != '', attributes['gen_ai.tool.name'], tool_name) AS tool_name_attr
      FROM spans WHERE tenant_id = {tenant_id:UUID} AND start_ts >= now() - toIntervalHour({hours:UInt32}) AND attributes['mcp.method.name'] != '')
    WHERE server_key != '' GROUP BY server_key ORDER BY calls_n DESC LIMIT 500`, { tenant_id: tenantId, hours });
  const gatewayHost = hostOf(config().GATEWAY_PUBLIC_URL);
  const out: Sighting[] = [];
  for (const r of rows) {
    // Calls that went through the gateway are already governed (and reported by it).
    if (gatewayHost && (r.server_key === gatewayHost || hostOf(r.endpoint_url) === gatewayHost)) continue;
    const agents: string[] = (r.agent_list ?? []).filter((x: string) => /^[0-9a-f-]{36}$/i.test(x) && x !== '00000000-0000-0000-0000-000000000000');
    const tools: string[] = (r.tool_list ?? []).filter(Boolean);
    const base = { server: String(r.server_key), endpoint: r.endpoint_url ? String(r.endpoint_url).split('?')[0] : null, source: 'telemetry' as const };
    if (!agents.length && !tools.length) { out.push({ ...base, calls: Number(r.calls_n) }); continue; }
    // One sighting per agent and tool so each agent is linked and each tool catalogued.
    const pairs = Math.max(agents.length, tools.length, 1);
    for (let i = 0; i < pairs; i++) out.push({ ...base, agent_id: agents[i] ?? agents[0] ?? null, tool: tools[i] ?? null, calls: i === 0 ? Number(r.calls_n) : 0 });
  }
  return out;
}

export async function scanDeclarations(db: Db): Promise<Sighting[]> {
  const rows = await many(db, `SELECT agent_id, unnest(tools) AS tool FROM agent WHERE lifecycle_state <> 'Retired'`);
  const out: Sighting[] = [];
  for (const r of rows) {
    if (!String(r.tool).startsWith('mcp:')) continue; // only explicit MCP references; "<server>.<tool>" may be any API
    const ref = mcpToolRef(r.tool);
    if (ref) out.push({ server: ref.server, tool: ref.tool, agent_id: r.agent_id, calls: 0, source: 'agent_declaration' });
  }
  return out;
}

export async function runMcpDiscovery(db: Db, tenantId: string, hours?: number) {
  const fromTelemetry = await scanTelemetry(tenantId, hours);
  const fromDeclarations = await scanDeclarations(db);
  const res = await recordSightings(db, tenantId, [...fromTelemetry, ...fromDeclarations]);
  return { telemetry_available: telemetry().available(), seen: fromTelemetry.length + fromDeclarations.length, new_servers: res.servers, new_tools: res.tools };
}

function hostOf(u?: string | null): string | null {
  if (!u) return null;
  try { return new URL(u).hostname; } catch { return null; }
}
