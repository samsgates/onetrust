import type { Db } from '../../db/pool.js';
import { one, many } from '../../db/pool.js';
import { createAgent } from '../registry/service.js';
import { openIntakeForAgent } from '../intake/service.js';
import { emit } from '../../services/outbox.js';
import type { DiscoveredAgent } from '../integrations/types.js';

const AUTO_LINK_THRESHOLD = 0.9;   // FR-DSC-03
const REVIEW_THRESHOLD = 0.45;

const CATEGORY_BY_PLATFORM: Record<string, string> = { copilot_studio: 'CONV', salesforce: 'CONV', servicenow: 'TASK', entra: 'TASK', uipath: 'RPA', github: 'CODE', gitlab: 'CODE', databricks: 'DATA' };

export interface MatchResult { method: string | null; confidence: number; agent_id: string | null }

/**
 * Matching order (FR-DSC-03): explicit link, platform id, identity id, endpoint fingerprint,
 * then name/description similarity. Similarity matches under 0.9 go to the review queue.
 */
export async function findMatch(db: Db, d: DiscoveredAgent): Promise<MatchResult> {
  if (d.explicit_agent_id) {
    const a = await one(db, `SELECT agent_id FROM agent WHERE agent_id::text = $1 OR slug = $1`, [d.explicit_agent_id]);
    if (a) return { method: 'explicit', confidence: 1, agent_id: a.agent_id };
  }
  const byId = await one(db, `SELECT agent_id FROM platform_link WHERE platform = $1 AND platform_agent_id = $2`, [d.platform, d.platform_agent_id]);
  if (byId) return { method: 'platform_id', confidence: 1, agent_id: byId.agent_id };
  if (d.identity_id) {
    const byIdentity = await one(db, `SELECT agent_id FROM platform_link WHERE identity_id = $1 LIMIT 1`, [d.identity_id]);
    if (byIdentity) return { method: 'identity', confidence: 0.98, agent_id: byIdentity.agent_id };
  }
  if (d.endpoint) {
    const byFp = await one(db, `SELECT agent_id FROM platform_link WHERE endpoint_fingerprint = $1 LIMIT 1`, [d.endpoint]);
    if (byFp) return { method: 'fingerprint', confidence: 0.95, agent_id: byFp.agent_id };
  }
  const sim = await one(db, `SELECT agent_id, greatest(similarity(name, $1), word_similarity($1, name)) * 0.7
        + CASE WHEN $2 = '' THEN 0.3 * greatest(similarity(name, $1), word_similarity($1, name)) ELSE 0.3 * similarity(coalesce(purpose, '') || ' ' || description, $2) END AS score
      FROM agent WHERE lifecycle_state <> 'Retired' AND (name % $1 OR word_similarity($1, name) > 0.4) ORDER BY score DESC LIMIT 1`, [d.name, (d.description ?? '').slice(0, 1000)]);
  if (sim && Number(sim.score) >= REVIEW_THRESHOLD) return { method: 'similarity', confidence: Math.min(0.99, Math.round(Number(sim.score) * 100) / 100), agent_id: sim.agent_id };
  return { method: null, confidence: 0, agent_id: null };
}

async function link(db: Db, tenantId: string, agentId: string, d: DiscoveredAgent, method: string, confidence: number, connectorId: string | null) {
  await db.query(`INSERT INTO platform_link (tenant_id, agent_id, platform, platform_agent_id, identity_id, endpoint_fingerprint, match_method, match_confidence, connector_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tenant_id, platform, platform_agent_id) DO UPDATE SET
      agent_id = EXCLUDED.agent_id,
      match_method = EXCLUDED.match_method,
      match_confidence = EXCLUDED.match_confidence,
      identity_id = coalesce(EXCLUDED.identity_id, platform_link.identity_id),
      endpoint_fingerprint = coalesce(EXCLUDED.endpoint_fingerprint, platform_link.endpoint_fingerprint)`,
    [tenantId, agentId, d.platform, d.platform_agent_id, d.identity_id ?? null, d.endpoint ?? null, method, confidence, connectorId]);
}

/** Suggested owner from the creator identity (FR-DSC-04). */
async function suggestOwner(db: Db, creator?: string): Promise<{ person_id: string; bu_id: string | null } | null> {
  if (!creator) return null;
  return (await one(db, `SELECT person_id, bu_id FROM person WHERE status = 'active' AND (lower(email) = lower($1) OR directory_id = $1) LIMIT 1`, [creator])) ?? null;
}

export async function createDiscovered(db: Db, tenantId: string, d: DiscoveredAgent, connectorId: string | null) {
  const owner = await suggestOwner(db, d.creator);
  const agent = await createAgent(db, tenantId, {
    name: d.name.slice(0, 200) || d.platform_agent_id, description: (d.description ?? '').slice(0, 5000), category: (CATEGORY_BY_PLATFORM[d.platform] ?? 'TASK') as any,
    platform: d.platform, owner_id: owner?.person_id ?? null, bu_id: owner?.bu_id ?? null, models: d.models?.slice(0, 20), tools: d.tools?.slice(0, 200), integration_depth: 'D1',
    environments: d.environment ? [d.environment] : undefined
  }, { type: 'system', id: 'discovery' }, 'Discovered');
  await link(db, tenantId, agent.agent_id, d, 'platform_id', 1, connectorId);
  await emit(db, tenantId, 'agent.discovered', `agents/${agent.agent_id}`, { agent_id: agent.agent_id, platform: d.platform, platform_agent_id: d.platform_agent_id, suggested_owner: owner?.person_id ?? null });
  // An intake task with the suggested owner (FR-DSC-04).
  const requester = owner ? await one(db, `SELECT user_id FROM app_user WHERE person_id = $1`, [owner.person_id]) : null;
  await openIntakeForAgent(db, tenantId, agent, 'discovery', requester?.user_id ?? null, `${d.platform}:${d.platform_agent_id}`);
  return agent;
}

/** What the review queue keeps about a finding. Shadow findings add their evidence (never a secret value). */
function payloadOf(d: DiscoveredAgent): Record<string, unknown> {
  const base = { name: d.name, description: d.description, creator: d.creator, identity_id: d.identity_id, status: d.status };
  if (!d.shadow) return base;
  const { source, ...shadow } = d.shadow;
  return { ...base, source, shadow, models: d.models, tools: d.tools, environment: d.environment, explicit_agent_id: d.explicit_agent_id };
}

/**
 * Keys found by the shadow scanners: one row a key and place, so a reviewer can track revocation.
 * Returns how many are new; each new one raises discovery.secret_exposed.
 */
async function recordSecrets(db: Db, tenantId: string, d: DiscoveredAgent, connectorId: string | null): Promise<number> {
  let added = 0;
  for (const s of d.shadow?.secrets ?? []) {
    const r = await one(db, `INSERT INTO shadow_secret (tenant_id, fingerprint, provider, label, last4, platform, platform_agent_id, resource_name, location, line, url, connector_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      ON CONFLICT (tenant_id, fingerprint, platform, platform_agent_id, location) DO UPDATE SET last_seen_at = now(), line = EXCLUDED.line
      RETURNING secret_id, (xmax = 0) AS inserted`,
      [tenantId, s.fingerprint, s.provider, s.label.slice(0, 200), s.last4.slice(-4), d.platform, d.platform_agent_id, d.name.slice(0, 300), s.location.slice(0, 1000), s.line ?? null, d.shadow!.url ?? null, connectorId]);
    if (r?.inserted) {
      added++;
      await emit(db, tenantId, 'discovery.secret_exposed', `discovery/secrets/${r.secret_id}`, { secret_id: r.secret_id, provider: s.provider, label: s.label, platform: d.platform, resource: d.name, location: s.location, line: s.line ?? null, fingerprint: s.fingerprint });
    }
  }
  return added;
}

export async function matchDiscovered(db: Db, tenantId: string, runId: string | null, connector: any, agents: DiscoveredAgent[]) {
  let run = runId;
  if (!run) run = (await one(db, `INSERT INTO discovery_run (tenant_id, connector_ids, trigger, status, started_at) VALUES ($1,$2,'manual','running',now()) RETURNING run_id`, [tenantId, [connector.connector_id]])).run_id;
  const stats = { seen: agents.length, unchanged: 0, linked: 0, created: 0, review: 0, shadow: 0, secrets: 0 };
  const seen = new Set<string>();
  for (const d of agents) {
    const key = `${d.platform}:${d.platform_agent_id}`;
    if (seen.has(key)) continue; // no duplicates within a run
    seen.add(key);
    const m = await findMatch(db, d);
    if (d.shadow) { stats.shadow++; stats.secrets += await recordSecrets(db, tenantId, d, connector.connector_id); }
    let status: string;
    if (m.agent_id && (m.method === 'platform_id')) { status = 'unchanged'; stats.unchanged++; }
    else if (m.agent_id && m.confidence >= AUTO_LINK_THRESHOLD) { await link(db, tenantId, m.agent_id, d, m.method!, m.confidence, connector.connector_id); status = 'auto_linked'; stats.linked++; }
    else {
      const prior = await one(db, `SELECT match_id, status FROM discovery_match WHERE platform = $1 AND platform_agent_id = $2 AND status IN ('review','rejected') LIMIT 1`, [d.platform, d.platform_agent_id]);
      if (prior) {
        // Keep the evidence a reviewer sees current while the finding waits in the queue.
        if (d.shadow && prior.status === 'review') await db.query(`UPDATE discovery_match SET payload = $2 WHERE match_id = $1`, [prior.match_id, payloadOf(d)]);
        continue;
      }
      if (m.agent_id || d.shadow) {
        // Shadow findings are evidence of AI use, not agent records: a person decides whether to register them.
        status = 'review'; stats.review++;
        if (d.shadow && !m.agent_id) await emit(db, tenantId, 'discovery.shadow_ai_found', `discovery/${d.platform}/${encodeURIComponent(d.platform_agent_id)}`, {
          platform: d.platform, platform_agent_id: d.platform_agent_id, name: d.name, source: d.shadow.source, kind: d.shadow.kind,
          providers: d.shadow.summary.providers, frameworks: d.shadow.summary.frameworks, exposed_keys: d.shadow.summary.secret_count
        });
      } else {
        const a = await createDiscovered(db, tenantId, d, connector.connector_id);
        m.agent_id = a.agent_id; status = 'new'; stats.created++;
      }
    }
    await db.query(`INSERT INTO discovery_match (tenant_id, run_id, connector_id, platform, platform_agent_id, payload, candidate_agent_id, method, confidence, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [tenantId, run, connector.connector_id, d.platform, d.platform_agent_id, payloadOf(d),
      m.agent_id, m.method, m.confidence || null, status]);
  }
  if (!runId) await db.query(`UPDATE discovery_run SET status = 'succeeded', finished_at = now(), stats = $2 WHERE run_id = $1`, [run, stats]);
  // Orphan detection: mark agents no longer reported as orphaned, and clear orphaned_at for seen agents.
  if (agents.length) {
    const seenArr = [...seen];
    await db.query(`UPDATE agent a SET orphaned_at = NULL FROM platform_link pl
      WHERE pl.agent_id = a.agent_id AND pl.connector_id = $1 AND (pl.platform || ':' || pl.platform_agent_id = ANY($2::text[])) AND a.orphaned_at IS NOT NULL`, [connector.connector_id, seenArr]);
    await db.query(`UPDATE agent a SET orphaned_at = coalesce(a.orphaned_at, now()) FROM platform_link pl
      WHERE pl.agent_id = a.agent_id AND pl.connector_id = $1 AND NOT (pl.platform || ':' || pl.platform_agent_id = ANY($2::text[])) AND a.lifecycle_state <> 'Retired'`, [connector.connector_id, seenArr]);
  }
  return { run_id: run, ...stats };
}

export async function resolveMatch(db: Db, tenantId: string, matchId: string, decision: 'accept' | 'reject' | 'new', actorId: string, targetAgentId?: string) {
  const m = await one(db, `SELECT * FROM discovery_match WHERE match_id = $1 AND status = 'review'`, [matchId]);
  if (!m) return null;
  const d: DiscoveredAgent = { platform: m.platform, platform_agent_id: m.platform_agent_id, name: m.payload.name, description: m.payload.description, creator: m.payload.creator, identity_id: m.payload.identity_id,
    models: m.payload.models ?? undefined, tools: m.payload.tools ?? undefined, environment: m.payload.environment ?? undefined };
  let agentId = targetAgentId ?? m.candidate_agent_id;
  if (decision === 'accept') {
    if (!agentId) return null;
    const exists = await one(db, `SELECT agent_id FROM agent WHERE agent_id = $1`, [agentId]);
    if (!exists) return null;
    await link(db, tenantId, agentId, d, 'manual', 1, m.connector_id);
  }
  if (decision === 'new') agentId = (await createDiscovered(db, tenantId, d, m.connector_id)).agent_id;
  await db.query(`UPDATE discovery_match SET status = $2, resolved_by = $3, resolved_at = now(), candidate_agent_id = $4 WHERE match_id = $1`,
    [matchId, decision === 'accept' ? 'linked' : decision === 'new' ? 'accepted' : 'rejected', actorId, decision === 'reject' ? null : agentId]);
  return { match_id: matchId, status: decision, agent_id: decision === 'reject' ? null : agentId };
}

/** Shadow AI scanners are the connectors in the code and cloud categories. */
export const isShadowScanner = (a: { category: string } | undefined) => a?.category === 'code' || a?.category === 'cloud';

export async function startDiscovery(db: Db, tenantId: string, trigger: 'schedule' | 'manual', requestedBy: string | null, opts: { scope?: 'all' | 'shadow' } = {}) {
  const conns = await many(db, `SELECT connector_id, kind FROM connector WHERE enabled AND status <> 'disabled'`);
  const { adapterFor } = await import('../integrations/adapters/catalogue.js');
  const ids = conns.filter((c) => adapterFor(c.kind)?.discover && adapterFor(c.kind)?.maturity !== 'planned' && (opts.scope !== 'shadow' || isShadowScanner(adapterFor(c.kind)))).map((c) => c.connector_id);
  const run = await one(db, `INSERT INTO discovery_run (tenant_id, connector_ids, trigger, requested_by) VALUES ($1,$2,$3,$4) RETURNING *`, [tenantId, ids, trigger, requestedBy]);
  await db.query(`INSERT INTO job (tenant_id, kind, payload) VALUES ($1, 'discovery.run', $2)`, [tenantId, { run_id: run.run_id }]);
  return run;
}
