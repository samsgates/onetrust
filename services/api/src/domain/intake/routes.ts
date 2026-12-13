import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { one, many } from '../../db/pool.js';
import { decodeCursor, pageOf, parseLimit } from '../../lib/pagination.js';
import { buScope, assertBuAccess, hasRole, requirePerm } from '../../auth/rbac.js';
import { CATEGORIES } from '../registry/service.js';
import { scopeClause } from '../registry/routes.js';
import { advance, approve, decideTask, evaluateItem, getItem, onboard, reject, returnBuilt, submitIntake } from './service.js';
import { DEFAULT_QUESTIONNAIRE, INTAKE_TEMPLATES, visibleQuestions } from './templates.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';

const CHANNELS = ['use_case_request', 'developer_registration', 'platform_sync', 'discovery', 'vendor', 'bulk_import'] as const;

export function intakeRoutes(r: Router) {
  // One queue from six channels (FR-INTK-01).
  r.route('GET', '/v1/intake/items', 'intake:read', async (ctx) => {
    const q = ctx.query(z.object({
      status: z.string().default('open'), lane: z.enum(['fast', 'standard', 'full']).optional(), stage: z.string().optional(),
      channel: z.enum(CHANNELS).optional(), limit: z.string().optional(), cursor: z.string().optional()
    }));
    const limit = parseLimit(q.limit);
    const params: unknown[] = [];
    const where = [scopeClause(buScope(ctx.p, 'intake:read'), params, 'i.bu_id') + ' OR i.bu_id IS NULL'];
    const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
    if (q.status !== 'all') add('i.status = ANY(string_to_array(?, \',\'))', q.status);
    if (q.lane) add('i.lane = ?', q.lane);
    if (q.stage) add('i.stage = ?', q.stage);
    if (q.channel) add('i.channel = ?', q.channel);
    const cur = decodeCursor(q.cursor);
    if (cur) { params.push(cur[0], cur[1]); where.push(`(i.created_at, i.item_id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`); }
    params.push(limit + 1);
    return ctx.tx(async (db) => {
      const rows = await many(db, `SELECT i.item_id, i.agent_id, i.ref_no, i.title, i.channel, i.kind, i.lane, i.stage, i.status, i.category, i.completeness, i.proposed_tier,
          i.suggested_classification->>'eu_ai_act_label' AS suggested_classification, i.confirmed_classification IS NOT NULL AS classification_confirmed,
          i.sla_due_at, i.stage_entered_at, i.created_at, jsonb_array_length(i.reuse_candidates) AS reuse_matches, o.display_name AS owner_name,
          extract(epoch FROM (now() - i.created_at)) / 86400 AS age_days
        FROM intake_item i LEFT JOIN person o ON o.person_id = i.owner_id
        WHERE (${where[0]}) ${where.length > 1 ? 'AND ' + where.slice(1).join(' AND ') : ''}
        ORDER BY i.created_at DESC, i.item_id DESC LIMIT $${params.length}`, params);
      return pageOf(rows, limit, (x: any) => [x.created_at, x.item_id]);
    });
  });

  // Board metrics (section 5.12): by channel, stage time by lane, auto-approval share, rejection reasons, reuse, contract completeness.
  r.route('GET', '/v1/intake/metrics', 'intake:read', async (ctx) => ctx.tx(async (db) => {
    const params: unknown[] = [];
    const scope = scopeClause(buScope(ctx.p, 'intake:read'), params, 'i.bu_id');
    const itemScope = `(${scope} OR i.bu_id IS NULL)`;
    const byChannel = await many(db, `SELECT i.channel, count(*)::int AS n, count(*) FILTER (WHERE i.status = 'open')::int AS open FROM intake_item i WHERE ${itemScope} GROUP BY i.channel`, params);
    const stageTimes = await many(db, `WITH h AS (
        SELECT i.lane, h.to_stage AS stage, h.at, lead(h.at) OVER (PARTITION BY h.item_id ORDER BY h.at) AS next_at
        FROM intake_stage_history h JOIN intake_item i ON i.item_id = h.item_id WHERE ${itemScope})
      SELECT lane, stage, percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (next_at - at)) / 3600) AS median_hours
      FROM h WHERE next_at IS NOT NULL GROUP BY lane, stage`, params);
    const decided = await one(db, `SELECT count(*) FILTER (WHERE i.decided_by = 'fast-lane')::int AS auto, count(*) FILTER (WHERE i.status IN ('approved','onboarded'))::int AS approved,
        count(*) FILTER (WHERE i.status = 'rejected')::int AS rejected, count(*) FILTER (WHERE i.reuse_decision = 'reuse')::int AS reuse_accepted,
        count(*) FILTER (WHERE jsonb_array_length(i.reuse_candidates) > 0)::int AS reuse_suggested FROM intake_item i WHERE ${itemScope}`, params);
    const reasons = await many(db, `SELECT i.decision_reason AS reason, count(*)::int AS n FROM intake_item i WHERE i.status = 'rejected' AND ${itemScope} GROUP BY 1 ORDER BY 2 DESC LIMIT 10`, params);
    const onboarded = await one(db, `SELECT count(*)::int AS total,
        count(*) FILTER (WHERE EXISTS (SELECT 1 FROM intent_contract c WHERE c.agent_id = i.agent_id AND c.status = 'approved'))::int AS with_contract
      FROM intake_item i WHERE i.status = 'onboarded' AND ${itemScope}`, params);
    const dueToday = await one(db, `SELECT count(*)::int AS n FROM intake_review_task t JOIN intake_item i ON i.item_id = t.item_id WHERE t.status = 'open' AND t.due_at < now() + interval '1 day' AND ${itemScope}`, params);
    return {
      by_channel: Object.fromEntries(CHANNELS.map((c) => [c, byChannel.find((x) => x.channel === c) ?? { n: 0, open: 0 }])),
      median_stage_hours: stageTimes, auto_approved_share: decided.approved ? decided.auto / decided.approved : 0,
      rejection_reasons: reasons, reuse: { suggested: decided.reuse_suggested, accepted: decided.reuse_accepted },
      onboarded_with_contract_share: onboarded.total ? onboarded.with_contract / onboarded.total : 0, tasks_due: dueToday.n
    };
  }));

  r.route('POST', '/v1/intake/items', 'intake:submit', async (ctx) => {
    const b = ctx.body(z.object({
      channel: z.enum(CHANNELS).default('use_case_request'), kind: z.enum(['new_build', 'existing']).optional(),
      title: z.string().min(3).max(200), description: z.string().max(5000).default(''), category: z.enum(CATEGORIES).default('TASK'),
      use_case_type: z.string().max(60).optional(), platform: z.string().max(60).optional(), owner_id: z.string().uuid().nullable().optional(),
      bu_id: z.string().uuid().nullable().optional(), answers: z.record(z.string(), z.unknown()).default({}),
      documents: z.array(z.object({ kind: z.string(), name: z.string(), url: z.string().url().optional() })).default([]),
      agent_id: z.string().uuid().optional(), cohort_id: z.string().uuid().optional()
    }));
    if (b.bu_id) assertBuAccess(ctx.p, 'intake:submit', b.bu_id);
    return ctx.tx((db) => submitIntake(db, ctx.tenantId, b, ctx.actor, ctx.p.kind === 'user' ? ctx.p.id : null));
  }, { status: 201 });

  r.route('GET', '/v1/intake/items/:id', 'intake:read', async (ctx) => ctx.tx(async (db) => {
    const item = await getItem(db, ctx.params.id);
    if (item.bu_id) assertBuAccess(ctx.p, 'intake:read', item.bu_id);
    return item;
  }));

  r.route('PATCH', '/v1/intake/items/:id', 'intake:submit', async (ctx) => {
    const b = ctx.body(z.object({
      title: z.string().min(3).max(200).optional(), description: z.string().max(5000).optional(), category: z.enum(CATEGORIES).optional(),
      owner_id: z.string().uuid().nullable().optional(), bu_id: z.string().uuid().nullable().optional(), platform: z.string().optional(),
      answers: z.record(z.string(), z.unknown()).optional(),
      documents: z.array(z.object({ kind: z.string(), name: z.string(), url: z.string().url().optional() })).optional(),
      cohort_id: z.string().uuid().nullable().optional()
    }));
    return ctx.tx(async (db) => {
      const item = await getItem(db, ctx.params.id);
      if (item.bu_id) assertBuAccess(ctx.p, 'intake:submit', item.bu_id);
      if (b.bu_id) assertBuAccess(ctx.p, 'intake:submit', b.bu_id);
      if (item.status !== 'open') throw forbidden('Only open items can be edited');
      await db.query(`UPDATE intake_item SET title = coalesce($2, title), description = coalesce($3, description), category = coalesce($4, category),
          owner_id = CASE WHEN $5::boolean THEN $6::uuid ELSE owner_id END, bu_id = CASE WHEN $7::boolean THEN $8::uuid ELSE bu_id END,
          platform = coalesce($9, platform), answers = answers || $10::jsonb, documents = coalesce($11::jsonb, documents),
          cohort_id = CASE WHEN $12::boolean THEN $13::uuid ELSE cohort_id END
        WHERE item_id = $1`, [item.item_id, b.title ?? null, b.description ?? null, b.category ?? null, b.owner_id !== undefined, b.owner_id ?? null,
        b.bu_id !== undefined, b.bu_id ?? null, b.platform ?? null, b.answers ?? {}, b.documents ? JSON.stringify(b.documents) : null, b.cohort_id !== undefined, b.cohort_id ?? null]);
      await evaluateItem(db, item.item_id);
      return getItem(db, item.item_id);
    });
  });

  // Reviewer confirms the proposed regulatory classification (FR-INTK-12).
  r.route('POST', '/v1/intake/items/:id/classification', 'intake:review', async (ctx) => {
    const b = ctx.body(z.object({ confirm: z.boolean().default(true), eu_ai_act: z.enum(['prohibited', 'high', 'limited', 'minimal']).optional(), tier: z.number().int().min(1).max(4).optional(), reason: z.string().max(2000).optional() }));
    return ctx.tx(async (db) => {
      const item = await getItem(db, ctx.params.id);
      if (item.bu_id) assertBuAccess(ctx.p, 'intake:review', item.bu_id);
      if (item.status !== 'open') throw conflict('Only open items can be classified');
      const cls = { ...item.suggested_classification, ...(b.eu_ai_act ? { eu_ai_act: b.eu_ai_act } : {}), ...(b.tier ? { tier: b.tier } : {}), confirmed_by: ctx.p.id, reason: b.reason ?? null };
      if ((b.eu_ai_act || b.tier) && !b.reason?.trim()) throw forbidden('Overriding the suggestion requires a reason');
      await db.query(`UPDATE intake_item SET confirmed_classification = $2, proposed_tier = coalesce($3, proposed_tier) WHERE item_id = $1`, [item.item_id, cls, b.tier ?? null]);
      await ctx.audit(db, { action: 'intake.classification_confirmed', subjectType: 'intake_item', subjectId: item.item_id, payload: cls });
      await evaluateItem(db, item.item_id);
      return getItem(db, item.item_id);
    });
  });

  r.route('POST', '/v1/intake/items/:id/reuse-decision', 'intake:review', async (ctx) => {
    const b = ctx.body(z.object({ decision: z.enum(['reuse', 'not_same']), agent_id: z.string().uuid().optional() }));
    return ctx.tx(async (db) => {
      const item = await getItem(db, ctx.params.id);
      if (item.bu_id) assertBuAccess(ctx.p, 'intake:review', item.bu_id);
      if (item.status !== 'open') throw conflict('Item is not open');
      await db.query(`UPDATE intake_item SET reuse_decision = $2 WHERE item_id = $1`, [item.item_id, b.decision]);
      await ctx.audit(db, { action: `intake.reuse_${b.decision}`, subjectType: 'intake_item', subjectId: item.item_id, payload: { agent_id: b.agent_id } });
      if (b.decision === 'reuse') return reject(db, ctx.tenantId, item.item_id, `Reuse existing agent ${b.agent_id ?? ''}`.trim(), ctx.actor, 'withdrawn');
      return getItem(db, item.item_id);
    });
  });

  r.route('POST', '/v1/intake/items/:id/advance', 'intake:review', async (ctx) => ctx.tx(async (db) => {
    const item = await getItem(db, ctx.params.id);
    if (item.bu_id) assertBuAccess(ctx.p, 'intake:review', item.bu_id);
    return advance(db, ctx.tenantId, item.item_id, ctx.actor);
  }));

  r.route('POST', '/v1/intake/items/:id/tasks/:kind/decision', 'intake:review', async (ctx) => {
    const b = ctx.body(z.object({ decision: z.enum(['approved', 'rejected']), comment: z.string().max(2000).optional() }));
    const k = ctx.params.kind;
    return ctx.tx(async (db) => {
      const item = await getItem(db, ctx.params.id);
      if (item.bu_id) assertBuAccess(ctx.p, 'intake:review', item.bu_id);
      const task = item.tasks.find((t: any) => t.review_kind === k && t.status === 'open');
      if (!task) throw notFound('Open review task');
      if (item.requester_id && String(item.requester_id) === ctx.p.id && !hasRole(ctx.p, 'tenant_admin')) {
        throw forbidden('Separation of duties: the requester cannot decide their own intake review task');
      }
      const isDelegate = task.delegated_to && String(task.delegated_to) === ctx.p.id;
      if (!isDelegate) {
        if (k === 'finance') requirePerm(ctx.p, 'contracts:approve_finance');
        else if (k === 'security') {
          if (!ctx.p.roles.some((g) => ['security_analyst', 'tenant_admin'].includes(g.role))) throw forbidden('Security review needs the security analyst role');
        } else if (k === 'owner') {
          if (!ctx.p.roles.some((g) => ['business_owner', 'tenant_admin'].includes(g.role))) throw forbidden('Owner review needs the business owner role');
        } else {
          if (!ctx.p.roles.some((g) => ['governance_lead', 'tenant_admin'].includes(g.role))) throw forbidden(`${k} review needs the governance lead role`);
        }
      }
      return decideTask(db, ctx.tenantId, item.item_id, k, b.decision, b.comment, ctx.actor, ctx.p.kind === 'user' ? ctx.p.id : null);
    });
  });

  r.route('POST', '/v1/intake/items/:id/tasks/:kind/delegate', 'intake:review', async (ctx) => {
    const b = ctx.body(z.object({ user_id: z.string().uuid() }));
    if (b.user_id === ctx.p.id) throw forbidden('Cannot delegate to yourself');
    return ctx.tx(async (db) => {
      const item = await getItem(db, ctx.params.id);
      if (item.bu_id) assertBuAccess(ctx.p, 'intake:review', item.bu_id);
      const target = await one(db, `SELECT user_id FROM app_user WHERE user_id = $1 AND status = 'active'`, [b.user_id]);
      if (!target) throw notFound('Active user');
      if (item.requester_id && String(item.requester_id) === b.user_id) throw forbidden('Cannot delegate a review task to the requester');
      const t = await one(db, `UPDATE intake_review_task SET delegated_to = $3 WHERE item_id = $1 AND review_kind = $2 AND status = 'open' RETURNING *`, [item.item_id, ctx.params.kind, b.user_id]);
      if (!t) throw notFound('Open review task');
      await ctx.audit(db, { action: 'intake.review.delegated', subjectType: 'intake_item', subjectId: item.item_id, payload: { kind: ctx.params.kind, to: b.user_id } });
      return t;
    });
  });

  r.route('POST', '/v1/intake/items/:id/approve', 'intake:approve', async (ctx) => {
    const b = ctx.body(z.object({ note: z.string().max(2000).default('Approved') }));
    return ctx.tx(async (db) => {
      const item = await getItem(db, ctx.params.id);
      if (item.bu_id) assertBuAccess(ctx.p, 'intake:approve', item.bu_id);
      if (item.requester_id && String(item.requester_id) === ctx.p.id && !hasRole(ctx.p, 'tenant_admin')) {
        throw forbidden('Separation of duties: the requester cannot approve their own intake item');
      }
      return approve(db, ctx.tenantId, item.item_id, ctx.actor, b.note);
    });
  });
  r.route('POST', '/v1/intake/items/:id/onboard', 'intake:approve', async (ctx) => ctx.tx(async (db) => {
    const item = await getItem(db, ctx.params.id);
    if (item.bu_id) assertBuAccess(ctx.p, 'intake:approve', item.bu_id);
    return onboard(db, ctx.tenantId, item.item_id, ctx.actor);
  }));
  r.route('POST', '/v1/intake/items/:id/reject', 'intake:review', async (ctx) => {
    const b = ctx.body(z.object({ reason: z.string().min(3).max(2000) }));
    return ctx.tx(async (db) => {
      const item = await getItem(db, ctx.params.id);
      if (item.bu_id) assertBuAccess(ctx.p, 'intake:review', item.bu_id);
      return reject(db, ctx.tenantId, item.item_id, b.reason, ctx.actor);
    });
  });
  r.route('POST', '/v1/intake/items/:id/withdraw', 'intake:submit', async (ctx) => {
    const b = ctx.body(z.object({ reason: z.string().min(3).max(2000) }));
    return ctx.tx(async (db) => {
      const item = await getItem(db, ctx.params.id);
      if (item.bu_id) assertBuAccess(ctx.p, 'intake:submit', item.bu_id);
      return reject(db, ctx.tenantId, item.item_id, b.reason, ctx.actor, 'withdrawn');
    });
  });
  r.route('POST', '/v1/intake/items/:id/return-built', 'intake:submit', async (ctx) => {
    const b = ctx.body(z.object({ agent_id: z.string().uuid() }));
    return ctx.tx(async (db) => {
      const item = await getItem(db, ctx.params.id);
      if (item.bu_id) assertBuAccess(ctx.p, 'intake:submit', item.bu_id);
      return returnBuilt(db, ctx.tenantId, item.item_id, b.agent_id, ctx.actor);
    });
  });

  r.route('GET', '/v1/intake/templates', 'intake:read', async () => ({ items: INTAKE_TEMPLATES }));

  // Tenant questionnaire with branching (FR-INTK-02).
  r.route('GET', '/v1/intake/questionnaire', 'intake:read', async (ctx) => {
    const q = ctx.query(z.object({ answers: z.string().optional() }));
    const row = await ctx.tx((db) => one(db, `SELECT schema FROM questionnaire WHERE key = 'default' AND active ORDER BY version DESC LIMIT 1`));
    const schema = row?.schema ?? DEFAULT_QUESTIONNAIRE;
    let answers: Record<string, unknown> = {};
    if (q.answers) {
      try {
        const parsed = JSON.parse(q.answers);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) answers = parsed;
      } catch {
        throw badRequest('Invalid answers JSON');
      }
    }
    return { schema, visible: visibleQuestions(schema, answers).map((x: any) => x.id) };
  });
  r.route('PUT', '/v1/intake/questionnaire', 'admin:tenant', async (ctx) => {
    const b = ctx.body(z.object({ title: z.string(), questions: z.array(z.object({ id: z.string(), label: z.string(), type: z.string(), required: z.boolean().optional(), options: z.array(z.unknown()).optional(), showIf: z.record(z.string(), z.unknown()).optional() }).passthrough()).min(1) }));
    return ctx.tx(async (db) => {
      await db.query(`SELECT pg_advisory_xact_lock(727204, hashtext($1))`, [ctx.tenantId]);
      const cur = await one(db, `SELECT coalesce(max(version), 0) AS v FROM questionnaire WHERE key = 'default'`);
      await db.query(`UPDATE questionnaire SET active = false WHERE key = 'default'`);
      return one(db, `INSERT INTO questionnaire (tenant_id, key, version, title, schema) VALUES ($1,'default',$2,$3,$4) RETURNING *`, [ctx.tenantId, cur.v + 1, b.title, b]);
    });
  });
}
