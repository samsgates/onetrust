import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { many, one } from '../../db/pool.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { buScope, assertBuAccess } from '../../auth/rbac.js';
import { scopeClause } from '../registry/routes.js';
import { getAgent, updateAgent } from '../registry/service.js';
import { enqueue } from '../../services/jobs.js';
import { ACTION_TYPES, afterExecuted, createAction, getAction, killSwitch, refreshGateways } from './actions.js';
import { PLAYBOOKS } from './playbooks.js';

export function changeRoutes(r: Router) {
  r.route('GET', '/v1/findings', 'findings:read', async (ctx) => {
    const q = ctx.query(z.object({ status: z.string().default('open,acknowledged'), agent_id: z.string().uuid().optional(), severity: z.string().optional(), type: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }));
    const params: unknown[] = [q.status.split(',')];
    const where = [`f.status = ANY($1::text[])`, `(f.agent_id IS NULL OR ${scopeClause(buScope(ctx.p, 'findings:read'), params)})`];
    if (q.agent_id) where.push(`f.agent_id = $${params.push(q.agent_id)}`);
    if (q.severity) where.push(`f.severity = ANY($${params.push(q.severity.split(','))}::text[])`);
    if (q.type) where.push(`f.type = $${params.push(q.type)}`);
    return ctx.tx(async (db) => ({ items: await many(db, `SELECT f.*, a.name AS agent_name FROM finding f LEFT JOIN agent a ON a.agent_id = f.agent_id WHERE ${where.join(' AND ')}
      ORDER BY CASE f.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, f.detected_at DESC LIMIT ${q.limit}`, params) }));
  });
  r.route('POST', '/v1/findings/:id/status', 'findings:write', async (ctx) => {
    const b = ctx.body(z.object({ status: z.enum(['acknowledged', 'resolved', 'dismissed']), reason: z.string().optional() }));
    return ctx.tx(async (db) => {
      const existing = await one(db, `SELECT f.finding_id, a.bu_id FROM finding f LEFT JOIN agent a ON a.agent_id = f.agent_id WHERE f.finding_id = $1`, [ctx.params.id]);
      if (!existing) throw notFound('Finding');
      if (existing.bu_id) assertBuAccess(ctx.p, 'findings:write', existing.bu_id);
      const f = await one(db, `UPDATE finding SET status = $2, dismissed_reason = $3, resolved_at = CASE WHEN $2 IN ('resolved','dismissed') THEN now() END WHERE finding_id = $1 RETURNING *`, [ctx.params.id, b.status, b.reason ?? null]);
      return f;
    });
  });
  r.route('POST', '/v1/findings/detect', 'findings:write', async (ctx) => ctx.tx(async (db) => ({ job_id: await enqueue(db, ctx.tenantId, 'findings.detect', {}, { dedupeKey: `findings:${ctx.tenantId}` }) })), { status: 202 });

  r.route('GET', '/v1/playbooks', 'recommendations:read', async () => ({ items: PLAYBOOKS.map((p) => ({ key: p.key, title: p.title, triggers: p.findingTypes, action_type: p.action_type, effort: p.effort, confidence: p.confidence, expected_effect: p.effect })) }));

  // Ranked recommendations (S13).
  r.route('GET', '/v1/recommendations', 'recommendations:read', async (ctx) => {
    const q = ctx.query(z.object({ status: z.string().default('open'), agent_id: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }));
    const params: unknown[] = [q.status.split(',')];
    const where = [`r.status = ANY($1::text[])`, `(r.agent_id IS NULL OR ${scopeClause(buScope(ctx.p, 'recommendations:read'), params)})`];
    if (q.agent_id) where.push(`r.agent_id = $${params.push(q.agent_id)}`);
    const scopeParams: unknown[] = [];
    const recScope = `(r.agent_id IS NULL OR ${scopeClause(buScope(ctx.p, 'recommendations:read'), scopeParams)})`;
    return ctx.tx(async (db) => {
      const items = await many(db, `SELECT r.*, a.name AS agent_name, p.display_name AS owner_name FROM recommendation r LEFT JOIN agent a ON a.agent_id = r.agent_id LEFT JOIN person p ON p.person_id = r.owner_id
        WHERE ${where.join(' AND ')} ORDER BY r.rank_score DESC, r.created_at LIMIT ${q.limit}`, params);
      const totals = await one(db, `SELECT count(*)::int AS open, round(coalesce(sum(expected_delta_value), 0), 2) AS potential FROM recommendation r LEFT JOIN agent a ON a.agent_id = r.agent_id WHERE r.status = 'open' AND ${recScope}`, scopeParams);
      return { items, totals };
    });
  });
  r.route('POST', '/v1/recommendations/:id/accept', 'recommendations:decide', async (ctx) => {
    const b = ctx.body(z.object({ create_ticket: z.boolean().default(false), comment: z.string().optional() }));
    return ctx.tx(async (db) => {
      const rec = await one(db, `SELECT * FROM recommendation WHERE rec_id = $1`, [ctx.params.id]);
      if (!rec) throw notFound('Recommendation');
      if (rec.status !== 'open') throw conflict(`Recommendation is ${rec.status}`);
      if (rec.agent_id) assertBuAccess(ctx.p, 'recommendations:decide', (await getAgent(db, rec.agent_id)).bu_id);
      await db.query(`UPDATE recommendation SET status = 'accepted', decided_by = $2, decided_at = now() WHERE rec_id = $1`, [rec.rec_id, ctx.p.id]);
      const action = await createAction(db, ctx.tenantId, { agent_id: rec.agent_id, rec_id: rec.rec_id, action_type: b.create_ticket ? 'itsm_ticket' : rec.action_type, title: rec.title, params: rec.proposed_action, reason: b.comment ?? rec.rationale }, ctx.p);
      return { recommendation_id: rec.rec_id, action };
    });
  });
  r.route('POST', '/v1/recommendations/:id/dismiss', 'recommendations:decide', async (ctx) => {
    const b = ctx.body(z.object({ reason: z.string().min(3) }));
    return ctx.tx(async (db) => {
      const existing = await one(db, `SELECT r.rec_id, r.status, a.bu_id FROM recommendation r LEFT JOIN agent a ON a.agent_id = r.agent_id WHERE r.rec_id = $1`, [ctx.params.id]);
      if (!existing) throw notFound('Recommendation');
      if (existing.bu_id) assertBuAccess(ctx.p, 'recommendations:decide', existing.bu_id);
      const rec = await one(db, `UPDATE recommendation SET status = 'dismissed', dismiss_reason = $2, decided_by = $3, decided_at = now() WHERE rec_id = $1 AND status = 'open' RETURNING *`, [ctx.params.id, b.reason, ctx.p.id]);
      if (!rec) throw conflict('Recommendation is not open');
      return rec;
    });
  });

  r.route('GET', '/v1/actions', 'actions:read', async (ctx) => {
    const q = ctx.query(z.object({ state: z.string().optional(), agent_id: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }));
    const params: unknown[] = [];
    const where = [`(c.agent_id IS NULL OR ${scopeClause(buScope(ctx.p, 'actions:read'), params)})`];
    if (q.state) where.push(`c.state = ANY($${params.push(q.state.split(','))}::text[])`);
    if (q.agent_id) where.push(`c.agent_id = $${params.push(q.agent_id)}`);
    return ctx.tx(async (db) => ({ items: await many(db, `SELECT c.*, a.name AS agent_name,
        (SELECT jsonb_agg(jsonb_build_object('window_days', v.window_days, 'verdict', v.verdict, 'normalised_delta', v.normalised_delta, 'due_at', v.due_at) ORDER BY v.window_days) FROM verification v WHERE v.action_id = c.action_id) AS verifications
      FROM change_action c LEFT JOIN agent a ON a.agent_id = c.agent_id WHERE ${where.join(' AND ')} ORDER BY c.created_at DESC LIMIT ${q.limit}`, params) }));
  });
  r.route('POST', '/v1/actions', 'actions:create', async (ctx) => {
    const b = ctx.body(z.object({ agent_id: z.string().uuid().nullable().optional(), action_type: z.enum(ACTION_TYPES), title: z.string().min(3).max(300), params: z.record(z.string(), z.unknown()).default({}), reason: z.string().optional() }));
    return ctx.tx(async (db) => {
      if (b.agent_id) assertBuAccess(ctx.p, 'actions:create', (await getAgent(db, b.agent_id)).bu_id);
      return createAction(db, ctx.tenantId, b, ctx.p);
    });
  }, { status: 201 });
  r.route('GET', '/v1/actions/:id', 'actions:read', async (ctx) => ctx.tx(async (db) => {
    const a = await getAction(db, ctx.params.id);
    if (a.agent_id) assertBuAccess(ctx.p, 'actions:read', (await getAgent(db, a.agent_id)).bu_id);
    return a;
  }));
  // Mark a manual task or an ITSM ticket done (also called by ITSM webhooks through /v1/actions/:id/external-status).
  r.route('POST', '/v1/actions/:id/complete', 'actions:create', async (ctx) => {
    const b = ctx.body(z.object({ note: z.string().optional(), external_status: z.string().default('closed') }));
    return ctx.tx(async (db) => {
      const a = await getAction(db, ctx.params.id);
      if (a.agent_id) assertBuAccess(ctx.p, 'actions:create', (await getAgent(db, a.agent_id)).bu_id);
      if (a.state !== 'executing') throw conflict(`Action is ${a.state}`);
      await db.query(`UPDATE change_action SET external_status = $2, result = coalesce(result, '{}'::jsonb) || jsonb_build_object('completion_note', $3::text) WHERE action_id = $1`, [a.action_id, b.external_status, b.note ?? null]);
      await afterExecuted(db, ctx.tenantId, a.action_id);
      return getAction(db, a.action_id);
    });
  });
  r.route('POST', '/v1/actions/:id/cancel', 'actions:create', async (ctx) => ctx.tx(async (db) => {
    const existing = await getAction(db, ctx.params.id);
    if (existing.agent_id) assertBuAccess(ctx.p, 'actions:create', (await getAgent(db, existing.agent_id)).bu_id);
    const a = await one(db, `UPDATE change_action SET state = 'cancelled' WHERE action_id = $1 AND state IN ('proposed','pending_approval','approved') RETURNING *`, [ctx.params.id]);
    if (!a) throw conflict('Only actions that have not started can be cancelled');
    if (a.approval_request_id) await db.query(`UPDATE approval_request SET status = 'cancelled', decided_at = now() WHERE request_id = $1 AND status = 'pending'`, [a.approval_request_id]);
    if (a.rec_id) await db.query(`UPDATE recommendation SET status = 'open' WHERE rec_id = $1 AND status = 'in_progress'`, [a.rec_id]);
    return a;
  }));

  // Kill switch with typed confirmation and reason (S10).
  r.route('POST', '/v1/agents/:id/kill', 'killswitch:execute', async (ctx) => {
    const b = ctx.body(z.object({ confirm_name: z.string(), reason: z.string().min(5).max(2000) }));
    const out = await ctx.tx(async (db) => {
      const a = await getAgent(db, ctx.params.id);
      assertBuAccess(ctx.p, 'killswitch:execute', a.bu_id);
      return killSwitch(db, ctx.tenantId, a.agent_id, ctx.p, b.confirm_name, b.reason);
    });
    // Push the newly committed bundle to gateways after the transaction has committed.
    refreshGateways().catch(() => undefined);
    return out;
  });

  r.route('GET', '/v1/incidents', 'findings:read', async (ctx) => ctx.tx(async (db) => {
    const params: unknown[] = [];
    const scope = `(i.agent_id IS NULL OR ${scopeClause(buScope(ctx.p, 'findings:read'), params)})`;
    return { items: await many(db, `SELECT i.*, a.name AS agent_name FROM incident i LEFT JOIN agent a ON a.agent_id = i.agent_id WHERE ${scope} ORDER BY opened_at DESC LIMIT 200`, params) };
  }));
  r.route('PATCH', '/v1/incidents/:id', 'findings:write', async (ctx) => {
    const b = ctx.body(z.object({ root_cause: z.string().min(5).optional(), step: z.string().optional(), close: z.boolean().optional() }));
    return ctx.tx(async (db) => {
      const existing = await one(db, `SELECT i.incident_id, a.bu_id FROM incident i LEFT JOIN agent a ON a.agent_id = i.agent_id WHERE i.incident_id = $1`, [ctx.params.id]);
      if (!existing) throw notFound('Incident');
      if (existing.bu_id) assertBuAccess(ctx.p, 'findings:write', existing.bu_id);
      return one(db, `UPDATE incident SET root_cause = coalesce($2, root_cause), steps = CASE WHEN $3::text IS NULL THEN steps ELSE steps || jsonb_build_array(jsonb_build_object('at', now(), 'step', $3::text, 'by', $5::text)) END,
        closed_at = CASE WHEN $4 THEN now() ELSE closed_at END WHERE incident_id = $1 RETURNING *`, [ctx.params.id, b.root_cause ?? null, b.step ?? null, b.close ?? false, ctx.p.name]);
    });
  });

  r.route('GET', '/v1/experiments', 'actions:read', async (ctx) => ctx.tx(async (db) => {
    const params: unknown[] = [];
    const scope = scopeClause(buScope(ctx.p, 'actions:read'), params);
    return { items: await many(db, `SELECT e.*, a.name AS agent_name FROM experiment e JOIN agent a ON a.agent_id = e.agent_id WHERE ${scope} ORDER BY e.created_at DESC LIMIT 200`, params) };
  }));
  r.route('POST', '/v1/experiments', 'experiments:write', async (ctx) => {
    const b = ctx.body(z.object({ agent_id: z.string().uuid(), name: z.string().min(3), variants: z.array(z.object({ key: z.string().min(1).max(60), model: z.string().optional(), prompt_ref: z.string().optional(), weight: z.number().min(0).max(1) })).min(2).max(4)
      .refine((v) => Math.abs(v.reduce((s, x) => s + x.weight, 0) - 1) < 0.001, 'weights must sum to 1')
      .refine((v) => v.some((x) => x.key === 'control'), 'one variant must be named control')
      .refine((v) => new Set(v.map((x) => x.key)).size === v.length, 'variant keys must be unique'),
      guard: z.object({ max_error_rate: z.number().min(0).max(1).optional(), min_quality: z.number().optional(), min_quality_ratio: z.number().min(0).max(1).optional() }).default({ min_quality_ratio: 0.97 }) }));
    return ctx.tx(async (db) => {
      const a = await getAgent(db, b.agent_id);
      assertBuAccess(ctx.p, 'experiments:write', a.bu_id);
      return createAction(db, ctx.tenantId, { agent_id: b.agent_id, action_type: 'experiment', title: b.name, params: { variants: b.variants, guard: b.guard } }, ctx.p);
    });
  }, { status: 201 });
  r.route('POST', '/v1/experiments/:id/stop', 'experiments:write', async (ctx) => {
    const b = ctx.body(z.object({ reason: z.string().min(3), winner: z.string().optional() }));
    const out = await ctx.tx(async (db) => {
      const cur = await one(db, `SELECT e.*, a.bu_id FROM experiment e JOIN agent a ON a.agent_id = e.agent_id WHERE e.experiment_id = $1`, [ctx.params.id]);
      if (!cur) throw notFound('Experiment');
      assertBuAccess(ctx.p, 'experiments:write', cur.bu_id);
      const e = await one(db, `UPDATE experiment SET status = 'completed', stop_reason = $2, ended_at = now(), result = coalesce(result, '{}'::jsonb) || jsonb_build_object('winner', $3::text) WHERE experiment_id = $1 AND status = 'running' RETURNING *`, [ctx.params.id, b.reason, b.winner ?? null]);
      if (!e) throw conflict('Experiment is not running');
      const { buildBundle } = await import('../governance/bundles.js');
      await buildBundle(db, ctx.tenantId);
      return e;
    });
    refreshGateways().catch(() => undefined);
    return out;
  });

  // Promote a winning experiment variant onto the agent (stops the experiment if still running, updates model routing, rebuilds bundle).
  r.route('POST', '/v1/experiments/:id/promote', 'experiments:write', async (ctx) => {
    const b = ctx.body(z.object({ variant: z.string().min(1), reason: z.string().min(3).max(2000).default('Promoted winning variant') }));
    const out = await ctx.tx(async (db) => {
      const cur = await one(db, `SELECT e.*, a.bu_id, a.models FROM experiment e JOIN agent a ON a.agent_id = e.agent_id WHERE e.experiment_id = $1`, [ctx.params.id]);
      if (!cur) throw notFound('Experiment');
      assertBuAccess(ctx.p, 'experiments:write', cur.bu_id);
      const variants: { key: string; model?: string }[] = Array.isArray(cur.variants) ? cur.variants : [];
      const chosen = variants.find((v) => v.key === b.variant);
      if (!chosen) throw badRequest(`Variant "${b.variant}" is not part of this experiment`);
      if (chosen.model) {
        const nextModels = [chosen.model, ...(cur.models ?? []).filter((m: string) => m !== chosen.model)];
        await updateAgent(db, ctx.tenantId, cur.agent_id, { models: nextModels }, ctx.actor);
      }
      const updated = await one(db, `UPDATE experiment SET status = 'completed', ended_at = coalesce(ended_at, now()),
          stop_reason = coalesce(stop_reason, $2), result = coalesce(result, '{}'::jsonb) || jsonb_build_object('winner', $3::text, 'promoted_model', $4::text)
        WHERE experiment_id = $1 RETURNING *`, [cur.experiment_id, b.reason, chosen.key, chosen.model ?? null]);
      await ctx.audit(db, { action: 'experiment.promoted', subjectType: 'experiment', subjectId: cur.experiment_id, payload: { agent_id: cur.agent_id, variant: chosen.key, model: chosen.model ?? null, reason: b.reason } });
      const { buildBundle } = await import('../governance/bundles.js');
      await buildBundle(db, ctx.tenantId);
      return updated;
    });
    refreshGateways().catch(() => undefined);
    return out;
  });
}
