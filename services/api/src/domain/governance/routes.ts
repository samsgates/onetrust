import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { one, many, type Db } from '../../db/pool.js';
import { badRequest, conflict, forbidden, guardFailed, notFound } from '../../lib/errors.js';
import { assertBuAccess, buScope, requirePerm } from '../../auth/rbac.js';
import { enqueue } from '../../services/jobs.js';
import { emit } from '../../services/outbox.js';
import { telemetry } from '../../services/clickhouse.js';
import { policyEngine } from '../../services/policy-engine.js';
import { fgaClient } from '../../services/fga.js';
import { canDecideStep, requestApproval, onApprovalDecided, decide, delegate, getApproval } from '../../services/approvals.js';
import { getAgent, policyAppliesTo } from '../registry/service.js';
import { scopeClause } from '../registry/routes.js';
import { builderSchema, builderToRego, packageOf } from './builder.js';
import { classify, signalsFromAnswers } from './risk.js';
import { agentCompliance, agentComplianceBatch } from './compliance.js';
import { objectStoreForTenant } from '../../services/storage.js';
import type { Actor } from '../../services/audit.js';
import { audit } from '../../services/audit.js';

const scopeSchema = z.object({
  all: z.boolean().optional(), bu_ids: z.array(z.string().uuid()).optional(), categories: z.array(z.string()).optional(),
  tiers: z.array(z.number().int().min(1).max(4)).optional(), agent_ids: z.array(z.string().uuid()).optional(),
  platforms: z.array(z.string()).optional(), min_autonomy: z.number().int().min(0).max(4).optional()
});

async function getPolicy(db: Db, id: string) {
  const p = await one(db, `SELECT * FROM policy WHERE policy_id::text = $1 OR key = $1`, [id]);
  if (!p) throw notFound('Policy');
  return p;
}
async function getVersion(db: Db, policyId: string, v: string) {
  const num = Number(v);
  if (!Number.isInteger(num) || num < 1) throw badRequest('Policy version must be a positive integer');
  const pv = await one(db, `SELECT * FROM policy_version WHERE policy_id = $1 AND version = $2`, [policyId, num]);
  if (!pv) throw notFound('Policy version');
  return pv;
}

const PRECEDENCE = ['deny', 'require_approval', 'throttle', 'route', 'redact', 'transform', 'allow'];
/** Same combination rule as the gateway: most restrictive result wins. */
export function combineDecisions(ds: any[]): string {
  const results = ds.map((d) => d?.result ?? 'allow');
  return PRECEDENCE.find((r) => results.includes(r)) ?? 'allow';
}

async function activate(db: Db, tenantId: string, policyId: string, version: number, mode: 'monitor' | 'enforce', actor: Actor) {
  await db.query(`UPDATE policy_version SET status = 'superseded' WHERE policy_id = $1 AND status = 'active'`, [policyId]);
  await db.query(`UPDATE policy_version SET status = 'active', activated_at = now(), activated_by = $3 WHERE policy_id = $1 AND version = $2`, [policyId, version, actor.id]);
  const p = await one(db, `UPDATE policy SET active_version = $2, mode = $3, status = 'active' WHERE policy_id = $1 RETURNING *`, [policyId, version, mode]);
  await audit(db, tenantId, actor, { action: 'policy.activated', subjectType: 'policy', subjectId: policyId, payload: { key: p.key, version, mode } });
  await emit(db, tenantId, 'policy.activated', `policies/${p.key}`, { key: p.key, version, mode });
  await enqueue(db, tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${tenantId}` });
  return p;
}

onApprovalDecided('policy_activation', async (db, tenantId, req, actor) => {
  if (req.status !== 'approved') return;
  const c = req.context as {
    policy_id: string;
    version: number;
    mode: 'monitor' | 'enforce' | 'off' | 'patch';
    scope?: Record<string, unknown>;
    fail_mode?: 'open' | 'closed';
    phases?: string[];
  };
  if (c.mode === 'off') {
    await db.query(`UPDATE policy SET mode = 'off' WHERE policy_id = $1`, [c.policy_id]);
    await audit(db, tenantId, actor, { action: 'policy.disabled', subjectType: 'policy', subjectId: c.policy_id, payload: { version: c.version } });
    await enqueue(db, tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${tenantId}` });
    return;
  }
  if (c.mode === 'patch') {
    await db.query(
      `UPDATE policy SET scope = coalesce($2, scope), fail_mode = coalesce($3, fail_mode), phases = coalesce($4, phases) WHERE policy_id = $1`,
      [c.policy_id, c.scope ?? null, c.fail_mode ?? null, c.phases ?? null]
    );
    await audit(db, tenantId, actor, { action: 'policy.enforcement_updated', subjectType: 'policy', subjectId: c.policy_id, payload: { scope: c.scope, fail_mode: c.fail_mode, phases: c.phases } });
    await enqueue(db, tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${tenantId}` });
    return;
  }
  await activate(db, tenantId, c.policy_id, c.version, c.mode, actor);
});

export function governanceRoutes(r: Router) {
  // ---- Policies (S08) ----
  r.route('GET', '/v1/policies', 'policies:read', async (ctx) => ctx.tx(async (db) => {
    const items = await many(db, `SELECT p.*, o.display_name AS owner_name, pv.status AS latest_status FROM policy p
      LEFT JOIN person o ON o.person_id = p.owner_id LEFT JOIN policy_version pv ON pv.policy_id = p.policy_id AND pv.version = p.latest_version ORDER BY p.key`);
    const hits = await telemetry().query<{ policy: string; hits: number; violations: number }>(
      `SELECT policy, count() AS hits, countIf(decision NOT IN ('allow')) AS violations FROM guardrail_events
       WHERE tenant_id = {tenant_id:UUID} AND ts >= now() - INTERVAL 7 DAY GROUP BY policy`, { tenant_id: ctx.tenantId }).catch(() => []);
    const hitBy = new Map(hits.map((h) => [h.policy, h]));
    return { items: items.map((p) => ({ ...p, hits_7d: Number(hitBy.get(p.key)?.hits ?? 0), violations_7d: Number(hitBy.get(p.key)?.violations ?? 0) })) };
  }));

  r.route('GET', '/v1/policies/summary', 'policies:read', async (ctx) => ctx.tx(async (db) => {
    const enforce = await one(db, `SELECT count(*)::int AS n FROM policy WHERE status = 'active' AND mode = 'enforce'`);
    const policies = await many(db, `SELECT scope FROM policy WHERE status = 'active' AND mode <> 'off'`);
    const agents = await many(db, `SELECT agent_id, bu_id, category, risk_tier, platform, autonomy_level, policy_keys FROM agent WHERE lifecycle_state NOT IN ('Retired','Discovered')`);
    const { policyAppliesTo } = await import('../registry/service.js');
    const noBundle = agents.filter((a) => !(a.policy_keys?.length) && !policies.some((p) => policyAppliesTo(p.scope, a))).length;
    const v = await telemetry().query<{ violations: number; decisions: number }>(
      `SELECT countIf(decision NOT IN ('allow')) AS violations, count() AS decisions FROM guardrail_events WHERE tenant_id = {tenant_id:UUID} AND ts >= now() - INTERVAL 7 DAY`,
      { tenant_id: ctx.tenantId }).catch(() => []);
    const checks = await telemetry().query<{ per_sec: number }>(
      `SELECT count() / 300 AS per_sec FROM guardrail_events WHERE tenant_id = {tenant_id:UUID} AND ts >= now() - INTERVAL 5 MINUTE AND fga_checked = 1`,
      { tenant_id: ctx.tenantId }).catch(() => []);
    return { enforce_mode: enforce.n, violations_7d: Number(v[0]?.violations ?? 0), agents_without_policy: noBundle, fga_checks_per_sec: Number(checks[0]?.per_sec ?? 0) };
  }));

  r.route('POST', '/v1/policies', 'policies:write', async (ctx) => {
    const b = ctx.body(z.object({
      key: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,80}$/), name: z.string().min(2), description: z.string().default(''),
      owner_id: z.string().uuid().optional(), scope: scopeSchema.default({ all: true }),
      phases: z.array(z.enum(['model_call', 'tool_call', 'output', 'delegate'])).default(['model_call', 'tool_call', 'output']),
      fail_mode: z.enum(['open', 'closed']).default('open'),
      rego: z.string().max(200_000).optional(), builder: z.array(builderSchema).optional(), tests_rego: z.string().max(200_000).default('')
    }));
    if (!b.rego && !b.builder) throw badRequest('Provide rego or builder rules');
    const rego = b.rego ?? builderToRego(b.key, b.builder!);
    return ctx.tx(async (db) => {
      const p = await one(db, `INSERT INTO policy (tenant_id, key, name, description, owner_id, scope, phases, fail_mode, latest_version)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1) RETURNING *`, [ctx.tenantId, b.key, b.name, b.description, b.owner_id ?? ctx.p.personId ?? null, b.scope, b.phases, b.fail_mode]);
      await db.query(`INSERT INTO policy_version (policy_id, version, tenant_id, rego, tests_rego, builder, created_by) VALUES ($1,1,$2,$3,$4,$5,$6)`,
        [p.policy_id, ctx.tenantId, rego, b.tests_rego, b.builder ? JSON.stringify(b.builder) : null, ctx.p.id]);
      await ctx.audit(db, { action: 'policy.created', subjectType: 'policy', subjectId: p.policy_id, payload: { key: b.key } });
      return { ...p, versions: [{ version: 1, rego, status: 'draft' }] };
    });
  }, { status: 201 });

  r.route('GET', '/v1/policies/:id', 'policies:read', async (ctx) => ctx.tx(async (db) => {
    const p = await getPolicy(db, ctx.params.id);
    p.versions = await many(db, `SELECT * FROM policy_version WHERE policy_id = $1 ORDER BY version DESC`, [p.policy_id]);
    return p;
  }));

  r.route('PATCH', '/v1/policies/:id', 'policies:write', async (ctx) => {
    const b = ctx.body(z.object({ name: z.string().optional(), description: z.string().optional(), scope: scopeSchema.optional(),
      fail_mode: z.enum(['open', 'closed']).optional(), phases: z.array(z.enum(['model_call', 'tool_call', 'output', 'delegate'])).optional(),
      disable: z.boolean().optional(), reason: z.string().optional() }));
    return ctx.tx(async (db) => {
      const p = await getPolicy(db, ctx.params.id);
      if (b.disable) {
        requirePerm(ctx.p, 'policies:activate');
        // Disabling an enforcing policy is privileged: a second person must approve (section 11.1).
        if (p.mode === 'enforce') {
          if (!b.reason?.trim()) throw badRequest('A reason is required to disable an enforcing policy');
          const req = await requestApproval(db, ctx.tenantId, { subjectType: 'policy_activation', subjectId: p.policy_id, title: `Disable enforcing policy ${p.key}`,
            steps: [{ role: 'governance_lead' }], requestedBy: ctx.p.id, context: { policy_id: p.policy_id, version: p.active_version, mode: 'off', summary: b.reason } });
          return { status: 'pending_approval', approval_request_id: req.request_id };
        }
        await db.query(`UPDATE policy SET mode = 'off' WHERE policy_id = $1`, [p.policy_id]);
        await enqueue(db, ctx.tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${ctx.tenantId}` });
      }
      const touchesEnforcement = b.scope !== undefined || b.fail_mode !== undefined || b.phases !== undefined;
      if (p.mode === 'enforce' && touchesEnforcement) {
        // Changing scope, fail_mode, or phases on a live enforcing policy can silently disable it.
        requirePerm(ctx.p, 'policies:activate');
        const coversTier1 = !!(p.scope?.all || !p.scope?.tiers || p.scope.tiers.includes(1));
        const twoPerson = (await one(db, `SELECT coalesce((settings->>'two_person_policy_enforce')::boolean, true) AS v FROM tenant WHERE tenant_id = $1`, [ctx.tenantId]))?.v ?? true;
        if (coversTier1 && twoPerson) {
          if (!b.reason?.trim()) throw badRequest('A reason is required to change scope, fail mode, or phases of an enforcing tier 1 policy');
          const req = await requestApproval(db, ctx.tenantId, {
            subjectType: 'policy_activation', subjectId: p.policy_id, title: `Update enforcement scope/settings on ${p.key}`,
            steps: [{ role: 'governance_lead' }], requestedBy: ctx.p.id,
            context: { policy_id: p.policy_id, version: p.active_version, mode: 'patch', scope: b.scope, fail_mode: b.fail_mode, phases: b.phases, summary: b.reason }
          });
          return { status: 'pending_approval', approval_request_id: req.request_id };
        }
      }
      const u = await one(db, `UPDATE policy SET name = coalesce($2, name), description = coalesce($3, description), scope = coalesce($4, scope),
        fail_mode = coalesce($5, fail_mode), phases = coalesce($6, phases) WHERE policy_id = $1 RETURNING *`,
        [p.policy_id, b.name ?? null, b.description ?? null, b.scope ?? null, b.fail_mode ?? null, b.phases ?? null]);
      if (touchesEnforcement) await enqueue(db, ctx.tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${ctx.tenantId}` });
      return u;
    });
  });

  r.route('POST', '/v1/policies/:id/versions', 'policies:write', async (ctx) => {
    const b = ctx.body(z.object({ rego: z.string().max(200_000).optional(), builder: z.array(builderSchema).optional(), tests_rego: z.string().max(200_000).default('') }));
    return ctx.tx(async (db) => {
      const p0 = await getPolicy(db, ctx.params.id);
      const p = await one(db, `SELECT * FROM policy WHERE policy_id = $1 FOR UPDATE`, [p0.policy_id]);
      if (!b.rego && !b.builder) throw badRequest('Provide rego or builder rules');
      const rego = b.rego ?? builderToRego(p.key, b.builder!);
      const v = p.latest_version + 1;
      await db.query(`UPDATE policy SET latest_version = $2 WHERE policy_id = $1`, [p.policy_id, v]);
      return one(db, `INSERT INTO policy_version (policy_id, version, tenant_id, rego, tests_rego, builder, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [p.policy_id, v, ctx.tenantId, rego, b.tests_rego, b.builder ? JSON.stringify(b.builder) : null, ctx.p.id]);
    });
  }, { status: 201 });

  r.route('POST', '/v1/policies/builder/preview', 'policies:read', async (ctx) => {
    const b = ctx.body(z.object({ key: z.string().default('preview'), rules: z.array(builderSchema).min(1) }));
    return { rego: builderToRego(b.key, b.rules) };
  });

  // Unit tests (FR-GOV-03).
  r.route('POST', '/v1/policies/:id/versions/:v/test', 'policies:write', async (ctx) => {
    const { p, pv } = await ctx.tx(async (db) => { const p = await getPolicy(db, ctx.params.id); return { p, pv: await getVersion(db, p.policy_id, ctx.params.v) }; });
    const compiled = await policyEngine().compile(pv.rego);
    if (!compiled.ok) {
      const result = { passed: 0, failed: 0, compile_errors: compiled.errors, results: [] };
      await ctx.tx((db) => db.query(
        `UPDATE policy_version SET status = CASE WHEN status = 'active' THEN status ELSE 'failed' END, test_result = $3, tested_at = now() WHERE policy_id = $1 AND version = $2`,
        [p.policy_id, pv.version, result]
      ));
      return result;
    }
    if (!pv.tests_rego.trim()) throw guardFailed('Policies must ship with tests (test_ rules) before activation', ['tests']);
    const result = await policyEngine().test(pv.rego, pv.tests_rego);
    const ok = result.failed === 0 && result.passed > 0;
    await ctx.tx(async (db) => {
      await db.query(
        `UPDATE policy_version SET status = CASE WHEN status = 'active' THEN status ELSE $3 END, test_result = $4, tested_at = now() WHERE policy_id = $1 AND version = $2`,
        [p.policy_id, pv.version, ok ? 'tested' : 'failed', result]
      );
      await ctx.audit(db, { action: 'policy.tested', subjectType: 'policy', subjectId: p.policy_id, payload: { version: pv.version, passed: result.passed, failed: result.failed } });
    });
    return { ...result, package: compiled.package };
  });

  // Dry run against the last N days of recorded decisions (FR-GOV-03).
  r.route('POST', '/v1/policies/:id/versions/:v/dry-run', 'policies:write', async (ctx) => {
    const b = ctx.body(z.object({ days: z.number().int().min(1).max(30).default(7), sample_limit: z.number().int().min(100).max(100_000).default(25_000) }));
    if (!telemetry().available()) throw conflict('Dry run needs the telemetry store (CLICKHOUSE_URL) with recorded decisions');
    const { p, pv, scopedAgentIds } = await ctx.tx(async (db) => {
      const p = await getPolicy(db, ctx.params.id);
      const pv = await getVersion(db, p.policy_id, ctx.params.v);
      const agents = await many(db, `SELECT agent_id, bu_id, category, risk_tier, platform, autonomy_level, policy_keys FROM agent WHERE lifecycle_state <> 'Retired'`);
      const matched = agents.filter((a: any) => (a.policy_keys ?? []).includes(p.key) || policyAppliesTo(p.scope, a)).map((a: any) => a.agent_id as string);
      return { p, pv, scopedAgentIds: matched };
    });
    const rows = scopedAgentIds.length ? await telemetry().query<{ decision_id: string; input_json: string; prev_rule_decision: string; phase: string }>(
      `SELECT decision_id, any(input_json) AS input_json, argMaxIf(rule_decision, ts, policy = {policy_key:String}) AS prev_rule_decision, any(phase) AS phase, max(ts) AS last_ts
       FROM (SELECT decision_id, input_json, rule_decision, policy, phase, ts FROM guardrail_events
             WHERE tenant_id = {tenant_id:UUID} AND ts >= now() - toIntervalDay({days:UInt32}) AND input_json != '' AND has({phases:Array(String)}, phase) AND has({agent_ids:Array(UUID)}, agent_id))
       GROUP BY decision_id ORDER BY last_ts DESC LIMIT {lim:UInt32}`,
      { tenant_id: ctx.tenantId, days: b.days, lim: b.sample_limit, phases: p.phases, policy_key: p.key, agent_ids: scopedAgentIds }) : [];
    const parsedRows: { row: (typeof rows)[number]; input: Record<string, unknown> }[] = [];
    const errors: string[] = [];
    for (const r of rows) {
      try { parsedRows.push({ row: r, input: JSON.parse(r.input_json) }); } catch { if (errors.length < 20) errors.push(`Invalid input_json for decision ${r.decision_id}`); }
    }
    let changed = 0;
    const examples: any[] = [];
    const CHUNK = 1000;
    for (let i = 0; i < parsedRows.length; i += CHUNK) {
      const slice = parsedRows.slice(i, i + CHUNK);
      const evaluated = await policyEngine().evaluate(pv.rego, slice.map((x) => x.input));
      if (evaluated.errors.length && errors.length < 20) errors.push(...evaluated.errors.slice(0, 20 - errors.length));
      slice.forEach(({ row }, idx) => {
        const prev = row.prev_rule_decision || 'allow';
        const next = combineDecisions(evaluated.decisions[idx] ?? []);
        if (prev !== next) {
          changed++;
          if (examples.length < 20) examples.push({ decision_id: row.decision_id, before: prev, after: next });
        }
      });
    }
    const result = { days: b.days, evaluated: parsedRows.length, would_change: changed, examples, errors: errors.slice(0, 20) };
    await ctx.tx(async (db) => {
      await db.query(`UPDATE policy_version SET dry_run_result = $3, dry_run_at = now() WHERE policy_id = $1 AND version = $2`, [p.policy_id, pv.version, result]);
      await ctx.audit(db, { action: 'policy.dry_run', subjectType: 'policy', subjectId: p.policy_id, payload: { version: pv.version, evaluated: parsedRows.length, would_change: changed } });
    });
    return result;
  });

  r.route('POST', '/v1/policies/:id/versions/:v/activate', 'policies:activate', async (ctx) => {
    const b = ctx.body(z.object({ mode: z.enum(['monitor', 'enforce']), reason: z.string().max(2000).optional() }));
    return ctx.tx(async (db) => {
      const p = await getPolicy(db, ctx.params.id);
      const pv = await getVersion(db, p.policy_id, ctx.params.v);
      const missing: string[] = [];
      if (!['tested', 'active', 'superseded'].includes(pv.status)) missing.push('passing unit tests');
      if (!pv.dry_run_at || new Date(pv.dry_run_at) < new Date(Date.now() - 7 * 86400_000)) missing.push('dry run in the last 7 days');
      if (missing.length) throw guardFailed(`Policy cannot be activated: needs ${missing.join(' and ')}`, missing);
      const coversTier1 = !!(p.scope?.all || !p.scope?.tiers || p.scope.tiers.includes(1));
      const twoPerson = (await one(db, `SELECT coalesce((settings->>'two_person_policy_enforce')::boolean, true) AS v FROM tenant WHERE tenant_id = $1`, [ctx.tenantId])).v;
      if (b.mode === 'enforce' && coversTier1 && twoPerson) {
        const req = await requestApproval(db, ctx.tenantId, { subjectType: 'policy_activation', subjectId: p.policy_id, title: `Enforce ${p.key} v${pv.version} on tier 1 agents`,
          steps: [{ role: 'governance_lead' }], requestedBy: ctx.p.id, context: { policy_id: p.policy_id, version: pv.version, mode: b.mode, summary: b.reason ?? (pv.dry_run_result?.would_change ?? 0) + ' past decisions would change' } });
        return { status: 'pending_approval', approval_request_id: req.request_id };
      }
      return activate(db, ctx.tenantId, p.policy_id, pv.version, b.mode, ctx.actor);
    });
  });

  // One-click rollback to a previously active/tested version (emergency recovery without waiting on a fresh dry run).
  r.route('POST', '/v1/policies/:id/rollback', 'policies:activate', async (ctx) => {
    const b = ctx.body(z.object({ version: z.number().int().min(1), mode: z.enum(['monitor', 'enforce']).optional(), reason: z.string().min(5).max(2000) }));
    return ctx.tx(async (db) => {
      const p = await getPolicy(db, ctx.params.id);
      const pv = await getVersion(db, p.policy_id, String(b.version));
      if (!['superseded', 'tested', 'active'].includes(pv.status)) {
        throw guardFailed('Can only roll back to a previously tested or active policy version', ['tested or superseded version']);
      }
      const mode: 'monitor' | 'enforce' = b.mode ?? (p.mode === 'enforce' ? 'enforce' : 'monitor');
      const coversTier1 = !!(p.scope?.all || !p.scope?.tiers || p.scope.tiers.includes(1));
      const twoPerson = (await one(db, `SELECT coalesce((settings->>'two_person_policy_enforce')::boolean, true) AS v FROM tenant WHERE tenant_id = $1`, [ctx.tenantId]))?.v ?? true;
      if (mode === 'enforce' && coversTier1 && twoPerson) {
        const req = await requestApproval(db, ctx.tenantId, {
          subjectType: 'policy_activation', subjectId: p.policy_id, title: `Roll back ${p.key} to v${pv.version} (${mode})`,
          steps: [{ role: 'governance_lead' }], requestedBy: ctx.p.id,
          context: { policy_id: p.policy_id, version: pv.version, mode, summary: b.reason }
        });
        return { status: 'pending_approval', approval_request_id: req.request_id };
      }
      const res = await activate(db, ctx.tenantId, p.policy_id, pv.version, mode, ctx.actor);
      await ctx.audit(db, { action: 'policy.rolled_back', subjectType: 'policy', subjectId: p.policy_id, payload: { key: p.key, from_version: p.active_version, to_version: pv.version, reason: b.reason } });
      return res;
    });
  });

  r.route('GET', '/v1/policy-sets', 'policies:read', async (ctx) => ctx.tx(async (db) => ({ items: await many(db, `SELECT * FROM policy_set ORDER BY key`) })));
  r.route('PUT', '/v1/policy-sets/:key', 'policies:write', async (ctx) => {
    const b = ctx.body(z.object({ name: z.string(), policy_keys: z.array(z.string()).min(1), description: z.string().default('') }));
    return ctx.tx((db) => one(db, `INSERT INTO policy_set (tenant_id, key, name, policy_keys, description) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (tenant_id, key) DO UPDATE SET name = EXCLUDED.name, policy_keys = EXCLUDED.policy_keys, description = EXCLUDED.description RETURNING *`,
      [ctx.tenantId, ctx.params.key, b.name, b.policy_keys, b.description]));
  });

  r.route('GET', '/v1/bundles/latest', 'policies:read', async (ctx) => ctx.tx(async (db) =>
    (await one(db, `SELECT revision, sha256, key_id, created_at, jsonb_array_length(manifest->'policies') AS policies, jsonb_array_length(manifest->'agents') AS agents
      FROM policy_bundle ORDER BY revision DESC LIMIT 1`)) ?? { revision: 0 }));
  r.route('POST', '/v1/bundles/rebuild', 'policies:activate', async (ctx) => ctx.tx(async (db) => {
    const { buildBundle } = await import('./bundles.js');
    return buildBundle(db, ctx.tenantId);
  }));

  // ---- Access (OpenFGA) ----
  const tupleSchema = z.object({ user: z.string().regex(/^[a-z_]+:[^\s]+$/), relation: z.string().regex(/^[a-z_]+$/), object: z.string().regex(/^[a-z_]+:[^\s]+$/) });
  r.route('POST', '/v1/access/check', 'access:read', async (ctx) => {
    const b = ctx.body(z.object({ agent: z.string(), relation: z.string(), object: z.string() }));
    const user = b.agent.includes(':') ? b.agent : `agent:${b.agent}`;
    const allowed = await fgaClient().check({ user, relation: b.relation, object: b.object });
    return { allowed, user, relation: b.relation, object: b.object };
  });
  r.route('POST', '/v1/access/tuples', 'access:write', async (ctx) => {
    const b = ctx.body(z.object({ writes: z.array(tupleSchema).max(100).default([]), deletes: z.array(tupleSchema).max(100).default([]) }));
    await fgaClient().write(b.writes, b.deletes);
    return ctx.tx(async (db) => {
      for (const t of b.writes) await db.query(`INSERT INTO access_tuple (tenant_id, subject, relation, object, created_by) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [ctx.tenantId, t.user, t.relation, t.object, ctx.p.id]);
      for (const t of b.deletes) await db.query(`DELETE FROM access_tuple WHERE subject = $1 AND relation = $2 AND object = $3`, [t.user, t.relation, t.object]);
      await ctx.audit(db, { action: 'access.tuples_written', subjectType: 'access', payload: { writes: b.writes.length, deletes: b.deletes.length } });
      return { written: b.writes.length, deleted: b.deletes.length };
    });
  });
  r.route('GET', '/v1/access/tuples', 'access:read', async (ctx) => {
    const q = ctx.query(z.object({ subject: z.string().optional(), object: z.string().optional() }));
    return ctx.tx(async (db) => ({ items: await many(db, `SELECT * FROM access_tuple WHERE ($1::text IS NULL OR subject = $1) AND ($2::text IS NULL OR object = $2) ORDER BY subject, object LIMIT 1000`, [q.subject ?? null, q.object ?? null]) }));
  });
  // Least-privilege review (UC-S02): granted vs used in the last 30 days.
  r.route('GET', '/v1/agents/:id/access-review', 'access:read', async (ctx) => {
    const a = await ctx.tx((db) => getAgent(db, ctx.params.id));
    assertBuAccess(ctx.p, 'access:read', a.bu_id);
    const used = await telemetry().query<{ tool: string; calls: number }>(
      `SELECT tool_name AS tool, count() AS calls FROM spans WHERE tenant_id = {tenant_id:UUID} AND agent_id = {agent_id:UUID} AND tool_name != '' AND start_ts >= now() - INTERVAL 30 DAY GROUP BY tool_name`,
      { tenant_id: ctx.tenantId, agent_id: a.agent_id });
    const tuples = await ctx.tx((db) => many(db, `SELECT * FROM access_tuple WHERE subject = $1 OR subject = $2`, [`agent:${a.slug}`, `agent:${a.agent_id}`]));
    const usedSet = new Set(used.map((u) => u.tool));
    const granted = [...new Set([...a.tools, ...tuples.filter((t) => t.object.startsWith('tool:')).map((t) => t.object.slice(5))])];
    return { granted, used: used.map((u) => ({ tool: u.tool, calls: Number(u.calls) })), unused: granted.filter((g) => !usedSet.has(g)), telemetry_available: telemetry().available() };
  });

  // ---- Risk (UC-G03, FR-GOV-04) ----
  r.route('POST', '/v1/agents/:id/assessments', 'risk:assess', async (ctx) => {
    const b = ctx.body(z.object({ answers: z.record(z.string(), z.unknown()), override_tier: z.number().int().min(1).max(4).optional(), override_reason: z.string().max(2000).optional() }));
    if (b.override_tier) {
      requirePerm(ctx.p, 'risk:override');
      if (!b.override_reason?.trim()) throw badRequest('Overriding the computed tier needs a reason');
    }
    return ctx.tx(async (db) => {
      const a = await getAgent(db, ctx.params.id);
      assertBuAccess(ctx.p, 'risk:assess', a.bu_id);
      const answers = { data_classes: a.data_classes, autonomy_level: a.autonomy_level, external_actions: a.external_actions, user_population: a.user_population, ...b.answers };
      const signals = signalsFromAnswers(answers);
      const cls = classify(signals);
      const tier = b.override_tier ?? cls.tier;
      const actorUuid = ctx.p.kind === 'user' ? ctx.p.id : null;
      const ra = await one(db, `INSERT INTO risk_assessment (tenant_id, agent_id, agent_version_id, answers, signals, score, computed_tier, override_tier, override_reason, approver_id, eu_ai_act_class, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`, [ctx.tenantId, a.agent_id, a.current_version_id, answers, signals, cls.score, cls.tier,
        b.override_tier ?? null, b.override_reason ?? null, b.override_tier ? actorUuid : null, cls.eu_ai_act, actorUuid]);
      const securityScore = Number((await one(db, `SELECT coalesce((custom_attributes->>'security_posture_score')::numeric, 0) AS s FROM agent WHERE agent_id = $1`, [a.agent_id])).s);
      await db.query(`UPDATE agent SET risk_tier = $2, risk_score = $3, regulatory = $4, regulated_use = $5 WHERE agent_id = $1`,
        [a.agent_id, tier, Math.min(100, Math.round((cls.score / 16) * 100 * 0.8 + securityScore * 0.2)), cls, cls.eu_ai_act === 'high' || cls.eu_ai_act === 'prohibited']);
      await ctx.audit(db, { action: 'agent.risk_assessed', subjectType: 'agent', subjectId: a.agent_id, payload: { computed_tier: cls.tier, override_tier: b.override_tier ?? null, reason: b.override_reason } });
      await enqueue(db, ctx.tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${ctx.tenantId}` });
      return { ...ra, classification: cls, effective_tier: tier };
    });
  }, { status: 201 });

  r.route('GET', '/v1/agents/:id/assessments', 'agents:read', async (ctx) => ctx.tx(async (db) => {
    const a = await getAgent(db, ctx.params.id);
    assertBuAccess(ctx.p, 'agents:read', a.bu_id);
    return { items: await many(db, `SELECT * FROM risk_assessment WHERE agent_id = $1 ORDER BY created_at DESC`, [a.agent_id]) };
  }));

  // ---- Compliance (S09) ----
  r.route('GET', '/v1/agents/:id/compliance', 'compliance:read', async (ctx) => ctx.tx(async (db) => {
    const a = await getAgent(db, ctx.params.id);
    assertBuAccess(ctx.p, 'compliance:read', a.bu_id);
    const controls = await agentCompliance(db, a);
    const frameworks: Record<string, { met: number; total: number }> = {};
    for (const c of controls) {
      if (c.status === 'not_applicable') continue;
      frameworks[c.framework] ??= { met: 0, total: 0 };
      frameworks[c.framework].total++;
      if (c.status === 'met') frameworks[c.framework].met++;
    }
    return { agent_id: a.agent_id, classification: a.regulatory, frameworks, controls };
  }));

  r.route('GET', '/v1/compliance/summary', 'compliance:read', async (ctx) => ctx.tx(async (db) => {
    const params: unknown[] = [];
    const scope = scopeClause(buScope(ctx.p, 'compliance:read'), params);
    const agents = await many(db, `SELECT * FROM agent a WHERE a.lifecycle_state NOT IN ('Retired','Discovered') AND ${scope} ORDER BY a.risk_tier, a.name LIMIT 2000`, params);
    const byAgent = await agentComplianceBatch(db, agents);
    const out: Record<string, { in_scope: number; gaps: number; met: number; total: number }> = {};
    for (const a of agents) {
      const cs = byAgent.get(a.agent_id) ?? [];
      const seen = new Set<string>();
      for (const c of cs) {
        if (c.status === 'not_applicable') continue;
        out[c.framework] ??= { in_scope: 0, gaps: 0, met: 0, total: 0 };
        if (!seen.has(c.framework)) { out[c.framework].in_scope++; seen.add(c.framework); }
        out[c.framework].total++;
        if (c.status === 'met') out[c.framework].met++;
        if (c.status === 'gap') out[c.framework].gaps++;
      }
    }
    const recert = await one(db, `SELECT count(*) FILTER (WHERE a.recertify_due BETWEEN current_date AND current_date + 7)::int AS due_week,
      count(*) FILTER (WHERE a.recertify_due < current_date)::int AS overdue FROM agent a WHERE a.lifecycle_state NOT IN ('Retired','Discovered') AND ${scope}`, params);
    return { frameworks: out, recertification: recert, sampled_agents: agents.length };
  }));

  r.route('GET', '/v1/compliance/controls', 'compliance:read', async (ctx) => ctx.tx(async (db) => ({
    items: await many(db, `SELECT c.*, coalesce(json_agg(m.*) FILTER (WHERE m.mapping_id IS NOT NULL), '[]') AS mappings FROM control c LEFT JOIN control_mapping m ON m.control_id = c.control_id GROUP BY c.control_id ORDER BY c.framework, c.control_id`)
  })));
  r.route('PUT', '/v1/compliance/mappings', 'compliance:write', async (ctx) => {
    const b = ctx.body(z.object({ control_id: z.string(), evidence_type: z.string(), applies_when: z.record(z.string(), z.unknown()).default({}), policy_key: z.string().nullable().optional() }));
    return ctx.tx((db) => one(db, `INSERT INTO control_mapping (tenant_id, control_id, evidence_type, applies_when, policy_key) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (tenant_id, control_id, evidence_type) DO UPDATE SET applies_when = EXCLUDED.applies_when, policy_key = EXCLUDED.policy_key RETURNING *`,
      [ctx.tenantId, b.control_id, b.evidence_type, b.applies_when, b.policy_key ?? null]));
  });

  // ---- Evidence packs (UC-G06, FR-GOV-07) ----
  const EVIDENCE_FILES: Record<string, string> = { pdf: 'application/pdf', json: 'application/json', manifest: 'application/json', signature: 'text/plain' };
  r.route('POST', '/v1/evidence-packs', 'evidence:generate', async (ctx) => {
    const b = ctx.body(z.object({ agent_id: z.string(), period_from: z.string().date(), period_to: z.string().date() }));
    if (b.period_from > b.period_to) throw badRequest('period_from must be before period_to');
    return ctx.tx(async (db) => {
      const a = await getAgent(db, b.agent_id);
      assertBuAccess(ctx.p, 'evidence:generate', a.bu_id);
      const pack = await one(db, `INSERT INTO evidence_pack (tenant_id, agent_id, period_from, period_to, requested_by) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [ctx.tenantId, a.agent_id, b.period_from, b.period_to, ctx.p.kind === 'user' ? ctx.p.id : null]);
      await enqueue(db, ctx.tenantId, 'evidence.pack', { pack_id: pack.pack_id }, { maxAttempts: 3 });
      ctx.reply.code(202);
      return pack;
    });
  });
  r.route('GET', '/v1/evidence-packs', 'compliance:read', async (ctx) => ctx.tx(async (db) => {
    const params: unknown[] = [];
    const scope = scopeClause(buScope(ctx.p, 'compliance:read'), params);
    return { items: await many(db, `SELECT e.*, a.name AS agent_name FROM evidence_pack e JOIN agent a ON a.agent_id = e.agent_id WHERE ${scope} ORDER BY e.created_at DESC LIMIT 100`, params) };
  }));
  r.route('GET', '/v1/evidence-packs/:id', 'compliance:read', async (ctx) => ctx.tx(async (db) => {
    const p = await one(db, `SELECT e.*, a.bu_id FROM evidence_pack e JOIN agent a ON a.agent_id = e.agent_id WHERE e.pack_id = $1`, [ctx.params.id]);
    if (!p) throw notFound('Evidence pack');
    assertBuAccess(ctx.p, 'compliance:read', p.bu_id);
    const { bu_id: _b, ...pack } = p;
    return pack;
  }));
  r.route('GET', '/v1/evidence-packs/:id/files/:file', 'compliance:read', async (ctx) => {
    const f = ctx.params.file;
    if (!Object.hasOwn(EVIDENCE_FILES, f)) throw notFound('File');
    const p = await ctx.tx((db) => one(db, `SELECT e.*, a.bu_id FROM evidence_pack e JOIN agent a ON a.agent_id = e.agent_id WHERE e.pack_id = $1 AND e.status = 'completed'`, [ctx.params.id]));
    if (!p) throw notFound('Completed evidence pack');
    assertBuAccess(ctx.p, 'compliance:read', p.bu_id);
    const key = p.storage_refs && Object.hasOwn(p.storage_refs, f) ? p.storage_refs[f] : null;
    if (!key) throw notFound('File');
    ctx.reply.header('content-type', EVIDENCE_FILES[f]).header('content-disposition', `attachment; filename="evidence-${p.pack_id}.${f === 'manifest' ? 'manifest.json' : f === 'signature' ? 'sig' : f}"`);
    const store = await objectStoreForTenant(ctx.tenantId);
    return ctx.reply.send(await store.get(key));
  });

  // ---- Approvals (S17) ----
  r.route('GET', '/v1/approvals', 'approvals:read', async (ctx) => {
    const q = ctx.query(z.object({ status: z.string().default('pending'), mine: z.string().optional() }));
    return ctx.tx(async (db) => {
      const items = await many(db, `SELECT r.*, a.name AS agent_name, coalesce(a.bu_id, i.bu_id, m.bu_id) AS subject_bu_id,
          (SELECT json_agg(s ORDER BY s.step_order) FROM approval_step s WHERE s.request_id = r.request_id) AS steps
        FROM approval_request r
        LEFT JOIN agent a ON a.agent_id = r.agent_id
        LEFT JOIN intake_item i ON r.subject_type = 'intake' AND i.item_id::text = r.subject_id
        LEFT JOIN mcp_server m ON r.subject_type = 'mcp_server' AND m.server_id::text = r.subject_id
        WHERE ($1 = 'all' OR r.status = $1)
        ORDER BY r.created_at DESC LIMIT 400`, [q.status]);
      const scope = buScope(ctx.p, 'approvals:read');
      const filtered = items.filter((r: any) => {
        if (scope !== null && r.subject_bu_id && !scope.includes(r.subject_bu_id)) return false;
        if (q.mine !== 'true') return true;
        if (r.status !== 'pending') return false;
        if (r.requested_by && String(r.requested_by) === ctx.p.id) return false;
        const steps: any[] = Array.isArray(r.steps) ? r.steps : [];
        const pending = steps.filter((s) => s.decision === 'pending');
        if (!pending.length) return false;
        const minOrder = Math.min(...pending.map((s) => Number(s.step_order ?? 1)));
        const activeSteps = r.mode === 'sequential' ? pending.filter((s) => Number(s.step_order ?? 1) === minOrder) : pending;
        return activeSteps.some((s) => canDecideStep(ctx.p, s, r.subject_bu_id ?? null));
      }).slice(0, 200).map(({ subject_bu_id: _bu, ...rest }: any) => rest);
      return { items: filtered };
    });
  });
  r.route('GET', '/v1/approvals/:id', 'approvals:read', async (ctx) => ctx.tx((db) => getApproval(db, ctx.params.id)));
  r.route('POST', '/v1/approvals/:id/decision', 'approvals:decide', async (ctx) => {
    const b = ctx.body(z.object({ decision: z.enum(['approved', 'rejected']), comment: z.string().max(2000).optional(), evidence: z.array(z.object({ name: z.string(), url: z.string().url() })).default([]) }));
    return ctx.tx((db) => decide(db, ctx.tenantId, ctx.params.id, ctx.p, b.decision, b.comment, b.evidence));
  });
  r.route('POST', '/v1/approvals/steps/:stepId/delegate', 'approvals:decide', async (ctx) => {
    const b = ctx.body(z.object({ user_id: z.string().uuid() }));
    if (b.user_id === ctx.p.id) throw forbidden('Cannot delegate to yourself');
    return ctx.tx((db) => delegate(db, ctx.tenantId, ctx.params.stepId, ctx.p, b.user_id));
  });
}

export { packageOf };
