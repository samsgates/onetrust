import { z } from 'zod';
import type { Db } from '../../db/pool.js';
import { one, many } from '../../db/pool.js';
import { badRequest, conflict, forbidden, guardFailed, notFound } from '../../lib/errors.js';
import { assertSafeOutboundUrlSync } from '../../lib/outbound.js';
import { audit, type Actor } from '../../services/audit.js';
import { emit } from '../../services/outbox.js';
import { enqueue } from '../../services/jobs.js';
import { onApprovalDecided, requestApproval } from '../../services/approvals.js';
import { raiseFinding } from '../change/findings.js';
import { CALLABLE_STATES, approvalSteps, evaluateMcpTransition, inferOperation, inferRisk, mcpEventFor, recertifyDays, slugFromKey, MCP_STATES, type McpEvent, type McpState } from './lifecycle.js';

export const toolInput = z.object({
  name: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:\-/]+$/, 'letters, digits and _ . : - / only'),
  description: z.string().max(4000).optional(),
  operation: z.enum(['read', 'write']).optional(),
  risk: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  status: z.enum(['Pending', 'Approved', 'Blocked']).optional(),
  requires_approval: z.boolean().optional(),
  price_per_call: z.number().min(0).nullable().optional(),
  input_schema: z.record(z.string(), z.unknown()).nullable().optional(),
  annotations: z.record(z.string(), z.unknown()).optional()
});
export type ToolInput = z.infer<typeof toolInput>;

export const serverInput = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, 'lowercase letters, digits, - and _; this is the gateway path /mcp/<slug>').optional(),
  name: z.string().min(2).max(200),
  description: z.string().max(5000).optional(),
  endpoint_url: z.string().url().regex(/^https?:\/\//).nullable().optional(),
  transport: z.enum(['streamable_http', 'sse', 'stdio']).optional(),
  source: z.enum(['internal', 'vendor', 'community']).optional(),
  vendor: z.string().max(200).nullable().optional(),
  owner_id: z.string().uuid().nullable().optional(),
  tech_owner_id: z.string().uuid().nullable().optional(),
  bu_id: z.string().uuid().nullable().optional(),
  risk_tier: z.number().int().min(1).max(4).optional(),
  data_classes: z.array(z.string().max(60)).max(30).optional(),
  auth_mode: z.enum(['none', 'gateway_credential', 'passthrough']).optional(),
  unlisted_tools: z.enum(['deny', 'allow']).optional(),
  pin_definitions: z.boolean().optional(),
  price_per_call: z.number().min(0).optional(),
  currency: z.string().length(3).optional(),
  tags: z.array(z.string().max(60)).max(30).optional(),
  tools: z.array(toolInput).max(500).optional()
});
export type ServerInput = z.infer<typeof serverInput>;

const PATCHABLE = ['name', 'description', 'endpoint_url', 'transport', 'source', 'vendor', 'owner_id', 'tech_owner_id', 'bu_id', 'risk_tier', 'data_classes',
  'auth_mode', 'unlisted_tools', 'pin_definitions', 'price_per_call', 'currency', 'tags'] as const;

const SYSTEM: Actor = { type: 'system', id: 'mcp-governance' };

export async function getServer(db: Db, ref: string): Promise<any> {
  const s = await one(db, `SELECT * FROM mcp_server WHERE server_id::text = $1 OR slug = $1`, [ref]);
  if (!s) throw notFound('MCP server');
  return s;
}

export async function listTools(db: Db, serverId: string): Promise<any[]> {
  return many(db, `SELECT * FROM mcp_tool WHERE server_id = $1 ORDER BY name`, [serverId]);
}

async function uniqueSlug(db: Db, tenantId: string, base: string): Promise<string> {
  let slug = base;
  for (let i = 2; await one(db, `SELECT 1 FROM mcp_server WHERE tenant_id = $1 AND slug = $2`, [tenantId, slug]); i++) slug = `${base.slice(0, 58)}-${i}`;
  return slug;
}

async function recordTransition(db: Db, tenantId: string, serverId: string, from: string | null, to: string, event: string, actor: Actor, reason?: string | null) {
  await db.query(`INSERT INTO mcp_server_transition (tenant_id, server_id, from_status, to_status, event, actor, reason) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [tenantId, serverId, from, to, event, actor.id, reason ?? null]);
}

/** Rebuild the signed bundle so gateways pick up the registry change. */
export const rebuildBundle = (db: Db, tenantId: string) => enqueue(db, tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${tenantId}` });

export async function createServer(db: Db, tenantId: string, input: ServerInput, actor: Actor, status: McpState = 'Discovered'): Promise<any> {
  if (input.endpoint_url) assertSafeOutboundUrlSync(input.endpoint_url, { requireHttps: false, allowInternalDomains: true });
  const slug = input.slug ?? await uniqueSlug(db, tenantId, slugFromKey(input.name));
  if (input.slug && await one(db, `SELECT 1 FROM mcp_server WHERE slug = $1`, [input.slug])) throw conflict(`An MCP server with slug ${input.slug} is already registered`);
  const s = await one(db, `INSERT INTO mcp_server (tenant_id, slug, name, description, endpoint_url, transport, source, vendor, owner_id, tech_owner_id, bu_id, risk_tier,
      status, data_classes, auth_mode, unlisted_tools, pin_definitions, price_per_call, currency, tags, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) RETURNING *`, [
    tenantId, slug, input.name, input.description ?? '', input.endpoint_url ?? null, input.transport ?? 'streamable_http', input.source ?? 'internal',
    input.vendor ?? null, input.owner_id ?? null, input.tech_owner_id ?? null, input.bu_id ?? null, input.risk_tier ?? 3, status, input.data_classes ?? [],
    input.auth_mode ?? 'gateway_credential', input.unlisted_tools ?? 'deny', input.pin_definitions ?? true, input.price_per_call ?? 0, input.currency ?? 'USD',
    input.tags ?? [], actor.id
  ]);
  if (input.tools?.length) await upsertTools(db, tenantId, s, input.tools, 'manual', actor, false);
  await recordTransition(db, tenantId, s.server_id, null, status, 'created', actor, 'registered');
  // A server that was seen in use before it was registered: link the open sightings.
  await db.query(`UPDATE mcp_sighting SET status = 'registered', server_id = $1, resolved_by = $2, resolved_at = now() WHERE server_key = $3 AND status = 'open'`, [s.server_id, actor.id, slug]);
  await audit(db, tenantId, actor, { action: 'mcp_server.registered', subjectType: 'mcp_server', subjectId: s.server_id, after: s });
  await emit(db, tenantId, 'mcp.server_registered', `mcp-servers/${s.server_id}`, { server_id: s.server_id, slug, name: s.name, status });
  await rebuildBundle(db, tenantId);
  return getServer(db, s.server_id);
}

export async function updateServer(db: Db, tenantId: string, ref: string, patch: Partial<ServerInput>, actor: Actor, canApprove = false): Promise<any> {
  const before = await getServer(db, ref);
  if (before.status === 'Retired') throw badRequest('Retired MCP servers cannot be changed');
  if (patch.endpoint_url) assertSafeOutboundUrlSync(patch.endpoint_url, { requireHttps: false, allowInternalDomains: true });
  // On a live server, where the gateway sends calls and how much it trusts unlisted tools or auth are
  // approval decisions: an approver must make them.
  const sensitive = (['endpoint_url', 'unlisted_tools', 'pin_definitions', 'risk_tier', 'auth_mode', 'transport', 'source', 'data_classes'] as const)
    .filter((k) => patch[k] !== undefined && JSON.stringify(patch[k]) !== JSON.stringify(before[k]));
  if (CALLABLE_STATES.includes(before.status) && sensitive.length && !canApprove) {
    throw forbidden(`Changing ${sensitive.join(', ')} of an approved MCP server needs an approver (mcp:approve)`);
  }
  const sets: string[] = [];
  const params: unknown[] = [before.server_id];
  for (const k of PATCHABLE) {
    if ((patch as any)[k] === undefined) continue;
    params.push((patch as any)[k]);
    sets.push(`${k} = $${params.length}`);
  }
  const after = sets.length ? await one(db, `UPDATE mcp_server SET ${sets.join(', ')} WHERE server_id = $1 RETURNING *`, params) : before;
  if (patch.tools?.length) await upsertTools(db, tenantId, after, patch.tools, 'manual', actor, false);
  await audit(db, tenantId, actor, { action: 'mcp_server.updated', subjectType: 'mcp_server', subjectId: before.server_id, before, after });
  await rebuildBundle(db, tenantId);
  return getServer(db, before.server_id);
}

/**
 * Add or change catalogue entries. Only approvers may set a tool to Approved directly
 * (canApprove); others' Approved requests are stored as Pending.
 */
export async function upsertTools(db: Db, tenantId: string, server: any, tools: ToolInput[], source: string, actor: Actor, canApprove: boolean): Promise<any[]> {
  const out: any[] = [];
  for (const t of tools) {
    const existing = await one(db, `SELECT status FROM mcp_tool WHERE server_id = $1 AND name = $2`, [server.server_id, t.name]);
    if (existing?.status === 'Approved' && !canApprove) {
      const touchesGovernance = t.status !== undefined || t.operation !== undefined || t.risk !== undefined
        || t.requires_approval !== undefined || t.input_schema !== undefined || t.annotations !== undefined || t.description !== undefined;
      if (touchesGovernance) {
        throw forbidden(`Modifying approved MCP tool "${t.name}" requires an approver (mcp:approve)`);
      }
    }
    const annotations = t.annotations ?? {};
    const operation = t.operation ?? inferOperation(t.name, annotations);
    const status = t.status === 'Approved' && !canApprove ? 'Pending' : t.status;
    const row = await one(db, `INSERT INTO mcp_tool (tenant_id, server_id, name, description, operation, risk, status, requires_approval, price_per_call, input_schema, annotations, source,
        decided_by, decided_at)
      VALUES ($1,$2,$3,$4,$5,$6,coalesce($7,'Pending'),$8,$9,$10,$11,$12, CASE WHEN $7 IN ('Approved','Blocked') THEN $13 END, CASE WHEN $7 IN ('Approved','Blocked') THEN now() END)
      ON CONFLICT (server_id, name) DO UPDATE SET
        description = coalesce($14, mcp_tool.description), operation = coalesce($15, mcp_tool.operation), risk = coalesce($16, mcp_tool.risk),
        status = coalesce($7, mcp_tool.status), requires_approval = coalesce($17, mcp_tool.requires_approval),
        price_per_call = CASE WHEN $18 THEN $9 ELSE mcp_tool.price_per_call END, input_schema = coalesce($10, mcp_tool.input_schema),
        annotations = CASE WHEN $19 THEN $11 ELSE mcp_tool.annotations END,
        decided_by = CASE WHEN $7 IN ('Approved','Blocked') THEN $13 ELSE mcp_tool.decided_by END,
        decided_at = CASE WHEN $7 IN ('Approved','Blocked') THEN now() ELSE mcp_tool.decided_at END,
        definition_sha256 = CASE WHEN $7 = 'Approved' THEN coalesce(mcp_tool.observed_sha256, mcp_tool.definition_sha256) ELSE mcp_tool.definition_sha256 END,
        change_note = CASE WHEN $7 = 'Approved' THEN NULL ELSE mcp_tool.change_note END
      RETURNING *`, [
      tenantId, server.server_id, t.name, t.description ?? '', operation, t.risk ?? inferRisk(operation, annotations), status ?? null,
      t.requires_approval ?? false, t.price_per_call ?? null, t.input_schema ?? null, annotations, source, actor.id,
      t.description ?? null, t.operation ?? null, t.risk ?? null, t.requires_approval ?? null, t.price_per_call !== undefined, t.annotations !== undefined
    ]);
    out.push(row);
  }
  await syncToolCatalogue(db, tenantId, server);
  return out;
}

/** Mirror approved MCP tools into the platform tool catalogue (kind mcp) used by access reviews. */
export async function syncToolCatalogue(db: Db, tenantId: string, server: any): Promise<void> {
  await db.query(`INSERT INTO tool (tenant_id, name, kind, endpoint, owner_id, risk_rating, is_write)
    SELECT $1, $2 || '.' || t.name, 'mcp', $3, $4, t.risk, t.operation = 'write' FROM mcp_tool t WHERE t.server_id = $5 AND t.status = 'Approved'
    ON CONFLICT (tenant_id, name) DO UPDATE SET kind = 'mcp', endpoint = EXCLUDED.endpoint, owner_id = EXCLUDED.owner_id, risk_rating = EXCLUDED.risk_rating, is_write = EXCLUDED.is_write`,
    [tenantId, server.slug, server.endpoint_url, server.owner_id, server.server_id]);
}

/** Approve, block or reset one tool. Blocking takes effect at the next bundle refresh. */
export async function setToolStatus(db: Db, tenantId: string, server: any, name: string, status: 'Pending' | 'Approved' | 'Blocked', actor: Actor, note?: string): Promise<any> {
  const t = await one(db, `SELECT * FROM mcp_tool WHERE server_id = $1 AND name = $2`, [server.server_id, name]);
  if (!t) throw notFound('MCP tool');
  const row = await one(db, `UPDATE mcp_tool SET status = $2, decided_by = $3, decided_at = now(),
      definition_sha256 = CASE WHEN $2 = 'Approved' THEN coalesce(observed_sha256, definition_sha256) ELSE definition_sha256 END,
      change_note = CASE WHEN $2 = 'Approved' THEN NULL ELSE coalesce($4, change_note) END
    WHERE tool_id = $1 RETURNING *`, [t.tool_id, status, actor.id, note ?? null]);
  if (status !== 'Approved') await db.query(`DELETE FROM tool WHERE name = $1 AND kind = 'mcp'`, [`${server.slug}.${name}`]);
  await syncToolCatalogue(db, tenantId, server);
  await audit(db, tenantId, actor, { action: `mcp_tool.${status.toLowerCase()}`, subjectType: 'mcp_server', subjectId: server.server_id, payload: { tool: name, from: t.status, to: status, note } });
  await rebuildBundle(db, tenantId);
  return row;
}

/** Submit a server for approval (intake). Tools named in `tools` are approved with the server. */
export async function submitServer(db: Db, tenantId: string, ref: string, input: { tools?: string[]; note?: string }, actor: Actor, actorRoles: string[]): Promise<any> {
  const s = await getServer(db, ref);
  const tools = await listTools(db, s.server_id);
  const res = evaluateMcpTransition(s.status, 'submit', {
    ownerAssigned: !!s.owner_id, endpointKnown: !!s.endpoint_url || s.transport === 'stdio', toolsCatalogued: tools.filter((t) => t.status !== 'Blocked').length,
    riskTier: s.risk_tier, actorCanApprove: false, reason: input.note
  });
  if (!res.ok) throw guardFailed(res.message, res.missing);
  const names = input.tools ?? tools.filter((t) => t.status !== 'Blocked').map((t) => t.name);
  const unknown = names.filter((n) => !tools.some((t) => t.name === n));
  if (unknown.length) throw badRequest(`Unknown tools: ${unknown.join(', ')}`);
  const owner = await one(db, `SELECT user_id FROM app_user WHERE person_id = $1`, [s.owner_id]);
  const writes = tools.filter((t) => names.includes(t.name) && t.operation === 'write').map((t) => t.name);
  const req = await requestApproval(db, tenantId, {
    subjectType: 'mcp_server', subjectId: s.server_id, title: `Approve MCP server ${s.name} (tier ${s.risk_tier})`, mode: 'sequential',
    steps: approvalSteps(s.risk_tier).map((x) => ({ role: x.role, order: x.order, dueHours: 72 })),
    requestedBy: actor.id,
    context: {
      summary: `${s.name} at ${s.endpoint_url ?? 'stdio'}: ${names.length} tools for approval${writes.length ? `, ${writes.length} of them write (${writes.slice(0, 5).join(', ')})` : ''}. ${input.note ?? ''}`.trim(),
      server_id: s.server_id, slug: s.slug, tools: names, risk_tier: s.risk_tier, data_classes: s.data_classes, owner_user_id: owner?.user_id ?? null,
      submitted_by_roles: actorRoles
    }
  });
  await db.query(`UPDATE mcp_server SET status = 'Intake', approval_request_id = $2 WHERE server_id = $1`, [s.server_id, req.request_id]);
  await recordTransition(db, tenantId, s.server_id, s.status, 'Intake', 'submit', actor, input.note);
  await audit(db, tenantId, actor, { action: 'mcp_server.submitted', subjectType: 'mcp_server', subjectId: s.server_id, payload: { request_id: req.request_id, tools: names } });
  await emit(db, tenantId, 'mcp.server_state_changed', `mcp-servers/${s.server_id}`, { server_id: s.server_id, from: s.status, to: 'Intake', event: 'submit' });
  return { ...(await getServer(db, s.server_id)), approval_request: { request_id: req.request_id, status: req.status } };
}

/** Direct lifecycle moves: restrict, lift restriction, suspend (the server kill switch), reinstate, retire. */
export async function transitionServer(db: Db, tenantId: string, ref: string, opts: { to?: McpState; event?: McpEvent; reason?: string; actor: Actor; canApprove: boolean }): Promise<any> {
  const s = await getServer(db, ref);
  const event = opts.event ?? (opts.to ? mcpEventFor(s.status, opts.to) : undefined);
  if (!event || event === 'approve' || event === 'reject' || event === 'submit') {
    throw badRequest(`No direct transition from ${s.status} to ${opts.to ?? '?'}. Submit the server for approval to move it out of ${s.status}. States: ${MCP_STATES.join(', ')}`);
  }
  const tools = await listTools(db, s.server_id);
  const res = evaluateMcpTransition(s.status, event, {
    ownerAssigned: !!s.owner_id, endpointKnown: !!s.endpoint_url, toolsCatalogued: tools.length, riskTier: s.risk_tier, actorCanApprove: opts.canApprove, reason: opts.reason
  });
  if (!res.ok) throw guardFailed(res.message, res.missing);
  await db.query(`UPDATE mcp_server SET status = $2 ${res.to === 'Retired' ? ', retired_at = now()' : ''} WHERE server_id = $1`, [s.server_id, res.to]);
  if (res.to === 'Retired' || res.to === 'Suspended') await db.query(`DELETE FROM tool WHERE kind = 'mcp' AND left(name, length($1)) = $1`, [`${s.slug}.`]);
  else await syncToolCatalogue(db, tenantId, s);
  await recordTransition(db, tenantId, s.server_id, s.status, res.to, event, opts.actor, opts.reason);
  await audit(db, tenantId, opts.actor, { action: `mcp_server.transition.${event}`, subjectType: 'mcp_server', subjectId: s.server_id, payload: { from: s.status, to: res.to, reason: opts.reason } });
  await emit(db, tenantId, 'mcp.server_state_changed', `mcp-servers/${s.server_id}`, { server_id: s.server_id, slug: s.slug, from: s.status, to: res.to, event, reason: opts.reason ?? null });
  await rebuildBundle(db, tenantId);
  return getServer(db, s.server_id);
}

// The approval decision moves the server out of Intake and approves the tools it named.
onApprovalDecided('mcp_server', async (db, tenantId, req, actor) => {
  const s = await one(db, `SELECT * FROM mcp_server WHERE server_id = $1`, [req.subject_id]);
  if (!s || s.status !== 'Intake' || s.approval_request_id !== req.request_id) return;
  const approved = req.status === 'approved';
  const to: McpState = approved ? 'Approved' : 'Rejected';
  await db.query(`UPDATE mcp_server SET status = $2, approved_at = CASE WHEN $3 THEN now() ELSE approved_at END, approved_by = CASE WHEN $3 THEN $4 ELSE approved_by END,
      recertify_due = CASE WHEN $3 THEN (now() + make_interval(days => $5))::date ELSE recertify_due END WHERE server_id = $1`,
    [s.server_id, to, approved, actor.id, recertifyDays(s.risk_tier)]);
  if (approved) {
    const names: string[] = Array.isArray(req.context?.tools) ? req.context.tools : [];
    await db.query(`UPDATE mcp_tool SET status = 'Approved', decided_by = $3, decided_at = now(), definition_sha256 = coalesce(observed_sha256, definition_sha256), change_note = NULL
      WHERE server_id = $1 AND name = ANY($2::text[]) AND status = 'Pending'`, [s.server_id, names, actor.id]);
    await syncToolCatalogue(db, tenantId, s);
  }
  await recordTransition(db, tenantId, s.server_id, 'Intake', to, approved ? 'approve' : 'reject', actor, `approval request ${req.status}`);
  await emit(db, tenantId, 'mcp.server_state_changed', `mcp-servers/${s.server_id}`, { server_id: s.server_id, slug: s.slug, from: 'Intake', to, event: approved ? 'approve' : 'reject' });
  await rebuildBundle(db, tenantId);
});

// ---- Gateway reports ------------------------------------------------------------------------

export interface SeenTool { name: string; description?: string; input_schema?: Record<string, unknown> | null; annotations?: Record<string, unknown>; sha256: string }

/**
 * A gateway relayed a tools/list response for a registered server. New tools enter the catalogue
 * as Pending; an approved tool whose definition changed goes back to Pending when the server pins
 * definitions (a changed description or schema can carry instructions the reviewer never saw).
 */
export async function recordToolsSeen(db: Db, tenantId: string, slug: string, tools: SeenTool[]): Promise<{ added: number; changed: number } | null> {
  const s = await one(db, `SELECT * FROM mcp_server WHERE slug = $1`, [slug]);
  if (!s) return null;
  let added = 0, changed = 0;
  for (const t of tools.slice(0, 1000)) {
    const cur = await one(db, `SELECT * FROM mcp_tool WHERE server_id = $1 AND name = $2`, [s.server_id, t.name]);
    if (!cur) {
      const op = inferOperation(t.name, t.annotations ?? {});
      await db.query(`INSERT INTO mcp_tool (tenant_id, server_id, name, description, operation, risk, input_schema, annotations, observed_sha256, source, first_seen_at, last_seen_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'tools_list',now(),now()) ON CONFLICT (server_id, name) DO NOTHING`,
        [tenantId, s.server_id, t.name, (t.description ?? '').slice(0, 4000), op, inferRisk(op, t.annotations ?? {}), t.input_schema ?? null, t.annotations ?? {}, t.sha256]);
      added++;
      continue;
    }
    const drift = !!cur.definition_sha256 && cur.definition_sha256 !== t.sha256;
    const toPending = drift && cur.status === 'Approved' && s.pin_definitions;
    await db.query(`UPDATE mcp_tool SET observed_sha256 = $2, last_seen_at = now(), first_seen_at = coalesce(first_seen_at, now()),
        definition_sha256 = CASE WHEN definition_sha256 IS NULL AND status = 'Approved' THEN $2 ELSE definition_sha256 END,
        description = CASE WHEN $3 THEN description ELSE coalesce($4, description) END, input_schema = CASE WHEN $3 THEN input_schema ELSE coalesce($5, input_schema) END,
        annotations = CASE WHEN $3 THEN annotations ELSE coalesce($6, annotations) END,
        status = CASE WHEN $7 THEN 'Pending' ELSE status END,
        change_note = CASE WHEN $8 AND change_note IS NULL THEN 'Definition changed since approval. Approved description: ' || left(description, 1500) ELSE change_note END
      WHERE tool_id = $1`, [cur.tool_id, t.sha256, cur.status === 'Approved' && !drift, t.description ?? null, t.input_schema ?? null, t.annotations ?? null, toPending, drift]);
    if (toPending) {
      await db.query(`DELETE FROM tool WHERE kind = 'mcp' AND name = $1`, [`${s.slug}.${t.name}`]);
    }
    if (drift && cur.observed_sha256 !== t.sha256) {
      changed++;
      await raiseFinding(db, tenantId, {
        agent_id: null, type: 'mcp_tool_changed', severity: s.risk_tier <= 2 ? 'high' : 'medium',
        title: `MCP tool ${s.slug}.${t.name} changed its definition after approval`,
        detail: toPending ? 'The tool is blocked until it is reviewed and approved again.' : 'The server does not pin tool definitions, so the tool is still callable. Review the change.',
        metrics: { server_id: s.server_id, tool: t.name, approved_sha256: cur.definition_sha256, observed_sha256: t.sha256 }, dedupe: `mcp_tool_changed:${s.server_id}:${t.name}`
      });
      await emit(db, tenantId, 'mcp.tool_changed', `mcp-servers/${s.server_id}`, { server_id: s.server_id, tool: t.name, blocked: toPending });
    }
  }
  await db.query(`UPDATE mcp_server SET last_seen_at = now(), first_seen_at = coalesce(first_seen_at, now()) WHERE server_id = $1`, [s.server_id]);
  if (added || changed) await rebuildBundle(db, tenantId);
  return { added, changed };
}

export interface Sighting { server: string; endpoint?: string | null; agent_id?: string | null; tool?: string | null; calls?: number; source?: 'gateway' | 'telemetry' | 'agent_declaration' | 'manifest' }

/**
 * Record MCP servers seen in use. A server not in the registry becomes an open sighting (and a
 * finding); a tool not in a registered server's catalogue becomes a Pending catalogue entry.
 */
export async function recordSightings(db: Db, tenantId: string, items: Sighting[]): Promise<{ servers: number; tools: number }> {
  let servers = 0, tools = 0;
  for (const it of items) {
    const key = slugFromKey(it.server);
    const s = await one(db, `SELECT server_id, slug, status FROM mcp_server WHERE slug = $1 OR ($2::text IS NOT NULL AND endpoint_url = $2)`, [key, it.endpoint ?? null]);
    if (s) {
      await db.query(`UPDATE mcp_server SET last_seen_at = now(), first_seen_at = coalesce(first_seen_at, now()) WHERE server_id = $1`, [s.server_id]);
      if (it.tool) {
        const r = await db.query(`INSERT INTO mcp_tool (tenant_id, server_id, name, operation, risk, source, first_seen_at, last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,now(),now())
          ON CONFLICT (server_id, name) DO UPDATE SET last_seen_at = now() RETURNING (xmax = 0) AS inserted`,
          [tenantId, s.server_id, it.tool.slice(0, 128), inferOperation(it.tool), inferRisk(inferOperation(it.tool)), it.source === 'telemetry' ? 'telemetry' : 'gateway']);
        if (r.rows[0]?.inserted) tools++;
      }
      if (it.agent_id) await linkAgent(db, tenantId, it.agent_id, s.server_id);
      continue;
    }
    const source = it.source ?? 'gateway';
    const r = await one(db, `INSERT INTO mcp_sighting (tenant_id, server_key, endpoint, source, agent_ids, tools, calls)
      VALUES ($1,$2,$3,$4,$5::uuid[],$6::text[],$7)
      ON CONFLICT (tenant_id, server_key, source) DO UPDATE SET last_seen_at = now(),
        calls = CASE WHEN EXCLUDED.source = 'telemetry' THEN GREATEST(mcp_sighting.calls, EXCLUDED.calls) ELSE mcp_sighting.calls + EXCLUDED.calls END,
        endpoint = coalesce(EXCLUDED.endpoint, mcp_sighting.endpoint),
        agent_ids = (SELECT coalesce(array_agg(DISTINCT x), '{}') FROM unnest(mcp_sighting.agent_ids || EXCLUDED.agent_ids) x),
        tools = (SELECT coalesce(array_agg(DISTINCT x), '{}') FROM unnest(mcp_sighting.tools || EXCLUDED.tools) x),
        status = CASE WHEN mcp_sighting.status = 'registered' THEN 'open' ELSE mcp_sighting.status END
      RETURNING sighting_id, status, (xmax = 0) AS inserted`,
      [tenantId, key, it.endpoint ?? null, source, it.agent_id ? [it.agent_id] : [], it.tool ? [it.tool.slice(0, 128)] : [], it.calls ?? 1]);
    if (r?.inserted) {
      servers++;
      await raiseFinding(db, tenantId, {
        agent_id: it.agent_id ?? null, type: 'shadow_mcp_server', severity: 'high',
        title: `Unregistered MCP server "${key}" is in use`,
        detail: `Seen through ${source === 'gateway' ? 'the gateway' : source === 'telemetry' ? 'agent telemetry' : 'an agent declaration'}${it.endpoint ? ` at ${it.endpoint}` : ''}. Register it and submit it for approval, or ignore it.`,
        metrics: { sighting_id: r.sighting_id, server_key: key, source }, dedupe: `shadow_mcp_server:${key}`
      });
      await emit(db, tenantId, 'mcp.server_discovered', `mcp-sightings/${r.sighting_id}`, { sighting_id: r.sighting_id, server_key: key, endpoint: it.endpoint ?? null, source, agent_id: it.agent_id ?? null });
    }
  }
  return { servers, tools };
}

async function linkAgent(db: Db, tenantId: string, agentId: string, serverId: string) {
  await db.query(`INSERT INTO dependency (tenant_id, from_type, from_id, to_type, to_id, relation) SELECT $1,'agent',$2,'mcp_server',$3,'calls_mcp_server'
    WHERE EXISTS (SELECT 1 FROM agent WHERE agent_id::text = $2) ON CONFLICT DO NOTHING`, [tenantId, agentId, serverId]);
}

/** Agent -> MCP server edges for declared tools named "<slug>.<tool>" on registered servers. */
export async function syncAgentMcpDependencies(db: Db, tenantId: string, agentId: string, tools: string[]): Promise<void> {
  await db.query(`DELETE FROM dependency WHERE tenant_id = $1 AND from_type = 'agent' AND from_id = $2 AND relation = 'uses_mcp_server'`, [tenantId, agentId]);
  const slugs = [...new Set(tools.map(mcpToolRef).filter((x): x is { server: string; tool: string } => !!x).map((x) => x.server))];
  if (!slugs.length) return;
  await db.query(`INSERT INTO dependency (tenant_id, from_type, from_id, to_type, to_id, relation)
    SELECT $1, 'agent', $2, 'mcp_server', server_id::text, 'uses_mcp_server' FROM mcp_server WHERE slug = ANY($3::text[]) ON CONFLICT DO NOTHING`, [tenantId, agentId, slugs]);
}

/** Parse a declared tool reference: "mcp:<server>/<tool>", "mcp:<server>.<tool>" or "<server>.<tool>". */
export function mcpToolRef(ref: string): { server: string; tool: string } | null {
  const m = /^(?:mcp:)?([a-z0-9][a-z0-9_-]{0,62})[./](.+)$/.exec(ref.trim());
  return m ? { server: m[1], tool: m[2] } : null;
}

export { SYSTEM as MCP_SYSTEM_ACTOR };
