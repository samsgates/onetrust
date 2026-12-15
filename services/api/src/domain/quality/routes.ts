import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { many, one } from '../../db/pool.js';
import { assertBuAccess, buScope, can } from '../../auth/rbac.js';
import { badRequest, forbidden, notFound } from '../../lib/errors.js';
import { telemetry } from '../../services/clickhouse.js';
import { enqueue } from '../../services/jobs.js';
import { getAgent } from '../registry/service.js';
import { BUILTINS, JUDGES } from './library.js';
import { agentsForTraces, ensureDefaultConfigs, evaluate, normalizeAnnotation, upsertAnnotation, type AnnotationInput } from './service.js';

const NAME = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,62}$/, 'lowercase letters, digits, dot, dash or underscore');
const TRACE = z.string().regex(/^[0-9a-fA-F]{32}$/).transform((s) => s.toLowerCase());
const SPAN = z.string().regex(/^[0-9a-fA-F]{16}$/).transform((s) => s.toLowerCase());
const n = (v: unknown) => Number(v ?? 0);

const targetSchema = z.object({
  trace_id: TRACE.optional(), span_id: SPAN.optional(), session_id: z.string().min(1).max(256).optional(), agent_id: z.string().uuid().optional()
});
function targetOf(b: z.infer<typeof targetSchema>): Pick<AnnotationInput, 'target_type' | 'trace_id' | 'span_id' | 'session_id'> {
  if (b.span_id) {
    if (!b.trace_id) throw badRequest('span_id needs trace_id');
    return { target_type: 'span', trace_id: b.trace_id, span_id: b.span_id };
  }
  if (b.trace_id) return { target_type: 'trace', trace_id: b.trace_id };
  if (b.session_id) return { target_type: 'session', session_id: b.session_id };
  throw badRequest('Give trace_id (and span_id) or session_id');
}

/** Resolve the annotated agent and check the caller may touch it. */
async function resolveAgent(ctx: any, perm: 'annotations:write' | 'events:ingest', agentId: string | undefined, traceId: string | undefined): Promise<string | null> {
  let id = agentId ?? null;
  if (!id && traceId) id = (await agentsForTraces(ctx.tenantId, [traceId])).get(traceId) ?? null;
  if (id) {
    const a = await ctx.tx((db: any) => getAgent(db, id!));
    assertBuAccess(ctx.p, perm, a.bu_id);
    return a.agent_id;
  }
  if (buScope(ctx.p, perm) !== null) throw forbidden('Name the agent (agent_id) when your access is limited to some business units');
  return null;
}

const evaluatorSchema = z.object({
  name: NAME, description: z.string().max(2000).default(''),
  kind: z.enum(['builtin', 'llm_judge']), template: z.string().max(60),
  target: z.enum(['trace', 'session']).default('trace'),
  agent_ids: z.array(z.string().uuid()).max(500).default([]), min_risk_tier: z.number().int().min(1).max(4).nullable().default(null),
  only_errors: z.boolean().default(false), sample_rate: z.number().gt(0).max(1).default(0.1), delay_seconds: z.number().int().min(0).max(86400).default(300),
  params: z.record(z.string(), z.any()).default({}), rubric: z.string().max(4000).nullable().default(null),
  judge_key_id: z.string().uuid().nullable().default(null), judge_model: z.string().max(120).nullable().default(null),
  pass_threshold: z.number().min(0).max(1).default(0.5), enabled: z.boolean().default(true)
});

function checkEvaluator(b: Partial<z.infer<typeof evaluatorSchema>> & { kind: 'builtin' | 'llm_judge'; template: string; target: 'trace' | 'session' }) {
  const t = b.kind === 'builtin' ? BUILTINS[b.template] : JUDGES[b.template];
  if (!t) throw badRequest(`Unknown ${b.kind === 'builtin' ? 'built-in evaluator' : 'judge template'} ${b.template}. Options: ${Object.keys(b.kind === 'builtin' ? BUILTINS : JUDGES).join(', ')}`);
  if (!t.targets.includes(b.target)) throw badRequest(`${b.template} scores ${t.targets.filter((x) => x !== 'example').join(' or ')}, not ${b.target}`);
  if ('needsExpected' in t && t.needsExpected) throw badRequest(`${b.template} needs an expected answer, so it runs only in dataset experiments`);
  if (b.kind === 'llm_judge' && (!b.judge_key_id || !b.judge_model)) throw badRequest('An LLM judge needs judge_key_id (a model API key from Admin) and judge_model');
}

export function qualityRoutes(r: Router) {
  // ---- Annotation configs
  r.route('GET', '/v1/annotation-configs', 'telemetry:read', async (ctx) => ctx.tx(async (db) => {
    await ensureDefaultConfigs(db, ctx.tenantId);
    return { items: await many(db, `SELECT * FROM annotation_config ORDER BY name`) };
  }));
  r.route('POST', '/v1/annotation-configs', 'evaluators:write', async (ctx) => {
    const b = ctx.body(z.object({
      name: NAME, description: z.string().max(2000).default(''), kind: z.enum(['categorical', 'continuous', 'freeform']),
      labels: z.array(z.string().min(1).max(120)).max(50).default([]), label_scores: z.record(z.string(), z.number()).default({}),
      min_score: z.number().nullable().default(null), max_score: z.number().nullable().default(null), direction: z.enum(['maximize', 'minimize', 'none']).default('maximize')
    }));
    if (b.kind === 'categorical' && b.labels.length === 0) throw badRequest('A categorical config needs labels');
    return ctx.tx(async (db) => {
      const row = await one(db, `INSERT INTO annotation_config (tenant_id, name, description, kind, labels, label_scores, min_score, max_score, direction, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT (tenant_id, name) DO UPDATE SET description = EXCLUDED.description, kind = EXCLUDED.kind, labels = EXCLUDED.labels, label_scores = EXCLUDED.label_scores,
          min_score = EXCLUDED.min_score, max_score = EXCLUDED.max_score, direction = EXCLUDED.direction RETURNING *`,
        [ctx.tenantId, b.name, b.description, b.kind, b.labels, b.label_scores, b.min_score, b.max_score, b.direction, ctx.actor.id]);
      await ctx.audit(db, { action: 'annotation_config.saved', subjectType: 'annotation_config', subjectId: row.config_id, payload: { name: b.name } });
      return row;
    });
  });

  // ---- Annotations
  r.route('GET', '/v1/annotations', 'telemetry:read', async (ctx) => {
    const q = ctx.query(z.object({
      trace_id: TRACE.optional(), session_id: z.string().max(256).optional(), agent_id: z.string().uuid().optional(), name: NAME.optional(),
      source: z.enum(['human', 'end_user', 'evaluator', 'import']).optional(), hours: z.coerce.number().int().min(1).max(24 * 400).optional(),
      limit: z.coerce.number().int().min(1).max(1000).default(200)
    }));
    return ctx.tx(async (db) => {
      const params: unknown[] = [];
      const where: string[] = ['true'];
      const scope = buScope(ctx.p, 'telemetry:read');
      if (q.agent_id) {
        const a = await getAgent(db, q.agent_id);
        assertBuAccess(ctx.p, 'telemetry:read', a.bu_id);
        where.push(`an.agent_id = $${params.push(a.agent_id)}`);
      } else if (scope !== null) {
        where.push(`an.agent_id IN (SELECT agent_id FROM agent WHERE bu_id = ANY($${params.push(scope)}::uuid[]))`);
      }
      if (q.trace_id && q.session_id) where.push(`(an.trace_id = $${params.push(q.trace_id)} OR an.session_id = $${params.push(q.session_id)})`);
      else if (q.trace_id) where.push(`an.trace_id = $${params.push(q.trace_id)}`);
      else if (q.session_id) where.push(`an.session_id = $${params.push(q.session_id)}`);
      if (q.name) where.push(`an.name = $${params.push(q.name)}`);
      if (q.source) where.push(`an.source = $${params.push(q.source)}`);
      if (q.hours) where.push(`an.updated_at > now() - make_interval(hours => $${params.push(q.hours)})`);
      return { items: await many(db, `SELECT an.*, a.name AS agent_name FROM annotation an LEFT JOIN agent a ON a.agent_id = an.agent_id WHERE ${where.join(' AND ')} ORDER BY an.updated_at DESC LIMIT ${q.limit}`, params) };
    });
  });

  // A reviewer labels a span, trace or session in the console. One annotation per reviewer, name and target.
  r.route('POST', '/v1/annotations', 'annotations:write', async (ctx) => {
    const b = ctx.body(targetSchema.extend({ name: NAME, label: z.string().min(1).max(120).nullable().optional(), score: z.number().finite().nullable().optional(), explanation: z.string().max(8000).nullable().optional() }));
    const target = targetOf(b);
    const agentId = await resolveAgent(ctx, 'annotations:write', b.agent_id, b.trace_id);
    return ctx.tx(async (db) => {
      await ensureDefaultConfigs(db, ctx.tenantId);
      const a = await normalizeAnnotation(db, { ...target, agent_id: agentId, name: b.name, label: b.label ?? null, score: b.score ?? null, explanation: b.explanation ?? null, source: 'human', identifier: ctx.actor.id, author: ctx.actor.name });
      const row = await upsertAnnotation(db, ctx.tenantId, a);
      await ctx.audit(db, { action: 'annotation.saved', subjectType: 'annotation', subjectId: row.annotation_id, payload: { name: row.name, label: row.label, score: row.score, target: row.target_key } });
      return row;
    });
  });

  r.route('DELETE', '/v1/annotations/:id', 'annotations:write', async (ctx) => ctx.tx(async (db) => {
    const a = await one(db, `SELECT * FROM annotation WHERE annotation_id = $1`, [ctx.params.id]);
    if (!a) throw notFound('Annotation');
    if (a.source !== 'human') throw badRequest('Only reviewer annotations can be deleted; evaluator and imported results are replaced on the next run');
    if (a.identifier !== ctx.actor.id && !can(ctx.p, 'admin:tenant')) throw forbidden('You can delete only your own annotations');
    await db.query(`DELETE FROM annotation WHERE annotation_id = $1`, [a.annotation_id]);
    await ctx.audit(db, { action: 'annotation.deleted', subjectType: 'annotation', subjectId: a.annotation_id, payload: { name: a.name, target: a.target_key } });
    return { deleted: true };
  }));

  // End-user feedback from the agent's application (SDK feedback()), with an API client key.
  r.route('POST', '/v1/feedback', 'events:ingest', async (ctx) => {
    const b = ctx.body(targetSchema.extend({
      name: NAME.default('user_feedback'), label: z.string().min(1).max(120).optional(), score: z.number().finite().optional(),
      comment: z.string().max(8000).optional(), user_id: z.string().min(1).max(256).optional(), metadata: z.record(z.string(), z.any()).optional()
    }));
    const target = targetOf(b);
    const agentId = await resolveAgent(ctx, 'events:ingest', b.agent_id, b.trace_id);
    return ctx.tx(async (db) => {
      await ensureDefaultConfigs(db, ctx.tenantId);
      const a = await normalizeAnnotation(db, {
        ...target, agent_id: agentId, name: b.name, label: b.label ?? null, score: b.score ?? null, explanation: b.comment ?? null, source: 'end_user',
        // Without a user id every call is a separate vote; with one, a user's later vote replaces their earlier one.
        identifier: b.user_id ?? `anon:${crypto.randomUUID()}`, author: b.user_id ?? null, metadata: b.metadata ?? {}
      });
      const row = await upsertAnnotation(db, ctx.tenantId, a);
      return { annotation_id: row.annotation_id, name: row.name, label: row.label, score: row.score };
    });
  }, { status: 201 });

  // ---- Quality summary and review queue
  r.route('GET', '/v1/quality/summary', 'telemetry:read', async (ctx) => {
    const q = ctx.query(z.object({ hours: z.coerce.number().int().min(1).max(24 * 400).default(168), agent_id: z.string().uuid().optional() }));
    return ctx.tx(async (db) => {
      const params: unknown[] = [q.hours];
      const where = [`an.updated_at > now() - make_interval(hours => $1)`];
      const scope = buScope(ctx.p, 'telemetry:read');
      if (q.agent_id) {
        const a = await getAgent(db, q.agent_id);
        assertBuAccess(ctx.p, 'telemetry:read', a.bu_id);
        where.push(`an.agent_id = $${params.push(a.agent_id)}`);
      } else if (scope !== null) where.push(`an.agent_id IN (SELECT agent_id FROM agent WHERE bu_id = ANY($${params.push(scope)}::uuid[]))`);
      const w = where.join(' AND ');
      const metrics = await many(db, `SELECT an.name, an.source, count(*)::int AS n, avg(an.score) AS mean_score,
          avg(CASE WHEN an.score IS NULL THEN NULL WHEN an.score >= coalesce(ev.pass_threshold, 0.5) THEN 1 ELSE 0 END) AS pass_rate
        FROM annotation an LEFT JOIN evaluator ev ON ev.evaluator_id = an.evaluator_id
        WHERE ${w} GROUP BY an.name, an.source ORDER BY n DESC`, params);
      const labels = await many(db, `SELECT an.name, an.source, an.label, count(*)::int AS n FROM annotation an WHERE ${w} AND an.label IS NOT NULL GROUP BY 1, 2, 3`, params);
      const trend = await many(db, `SELECT an.name, date_trunc('day', an.updated_at) AS day, avg(an.score) AS mean_score, count(*)::int AS n FROM annotation an WHERE ${w} AND an.score IS NOT NULL GROUP BY 1, 2 ORDER BY 2`, params);
      const byAgent = await many(db, `SELECT an.agent_id, a.name AS agent_name, count(*)::int AS n, avg(an.score) AS mean_score,
          avg(an.score) FILTER (WHERE an.source = 'end_user') AS user_score, count(*) FILTER (WHERE an.source = 'human')::int AS reviewed
        FROM annotation an JOIN agent a ON a.agent_id = an.agent_id WHERE ${w} GROUP BY an.agent_id, a.name ORDER BY n DESC LIMIT 100`, params);
      return {
        window_hours: q.hours,
        metrics: metrics.map((m) => ({
          name: m.name, source: m.source, n: m.n, mean_score: m.mean_score === null ? null : Number(m.mean_score), pass_rate: m.pass_rate === null ? null : Number(m.pass_rate),
          labels: Object.fromEntries(labels.filter((l) => l.name === m.name && l.source === m.source).map((l) => [l.label, l.n]))
        })),
        trend: trend.map((t) => ({ name: t.name, day: t.day, mean_score: Number(t.mean_score), n: t.n })),
        agents: byAgent.map((a) => ({ ...a, mean_score: a.mean_score === null ? null : Number(a.mean_score), user_score: a.user_score === null ? null : Number(a.user_score) }))
      };
    });
  });

  // Runs that a reviewer should look at: recent sampled runs of tier 1 and 2 agents (or one agent)
  // with no reviewer annotation yet, errors and low evaluator scores first.
  r.route('GET', '/v1/quality/review-queue', 'telemetry:read', async (ctx) => {
    const q = ctx.query(z.object({ hours: z.coerce.number().int().min(1).max(24 * 30).default(168), agent_id: z.string().uuid().optional(), max_tier: z.coerce.number().int().min(1).max(4).default(2), limit: z.coerce.number().int().min(1).max(200).default(50) }));
    const agents = await ctx.tx(async (db) => {
      if (q.agent_id) {
        const a = await getAgent(db, q.agent_id);
        assertBuAccess(ctx.p, 'telemetry:read', a.bu_id);
        return [a];
      }
      const scope = buScope(ctx.p, 'telemetry:read');
      return scope === null ? many(db, `SELECT agent_id, name, risk_tier FROM agent WHERE risk_tier <= $1`, [q.max_tier])
        : many(db, `SELECT agent_id, name, risk_tier FROM agent WHERE risk_tier <= $1 AND bu_id = ANY($2::uuid[])`, [q.max_tier, scope]);
    });
    if (!agents.length) return { items: [] };
    const runs = await telemetry().query<any>(`SELECT run_id, trace_id, agent_id, start_ts, status, error_type, duration_ms, total_tokens, session_id
      FROM runs FINAL WHERE tenant_id = {tenant_id:UUID} AND start_ts >= now() - toIntervalHour({hours:UInt32}) AND sampled = 1 AND parent_agent_id = '' AND has({agent_ids:Array(UUID)}, agent_id)
      ORDER BY start_ts DESC LIMIT 1000`, { tenant_id: ctx.tenantId, hours: q.hours, agent_ids: agents.map((a: any) => a.agent_id) });
    const traceIds = runs.map((x) => x.trace_id);
    const anns = traceIds.length ? await ctx.tx((db) => many(db, `SELECT trace_id, source, min(score) AS min_score FROM annotation WHERE trace_id = ANY($1::text[]) GROUP BY trace_id, source`, [traceIds])) : [];
    const reviewed = new Set(anns.filter((a) => a.source === 'human').map((a) => a.trace_id));
    const worst = new Map(anns.filter((a) => a.source !== 'human' && a.min_score !== null).map((a) => [a.trace_id, Number(a.min_score)]));
    const names = new Map(agents.map((a: any) => [a.agent_id, a]));
    const items = runs.filter((x) => !reviewed.has(x.trace_id)).map((x) => ({
      ...x, agent_name: names.get(x.agent_id)?.name, risk_tier: names.get(x.agent_id)?.risk_tier, duration_ms: n(x.duration_ms), total_tokens: n(x.total_tokens),
      lowest_score: worst.get(x.trace_id) ?? null
    }));
    items.sort((a, b) => (a.status === 'error' ? 0 : 1) - (b.status === 'error' ? 0 : 1) || (a.lowest_score ?? 1) - (b.lowest_score ?? 1));
    return { items: items.slice(0, q.limit) };
  });

  // ---- Evaluators (live scoring)
  r.route('GET', '/v1/evaluators/library', 'telemetry:read', async () => ({
    builtin: Object.values(BUILTINS).map(({ run: _run, ...t }) => t),
    llm_judge: Object.values(JUDGES).map(({ instructions: _i, ...t }) => t)
  }));

  r.route('GET', '/v1/evaluators', 'telemetry:read', async (ctx) => ctx.tx(async (db) => ({
    items: await many(db, `SELECT ev.*, k.display_name AS judge_key_name,
        (SELECT avg(score) FROM annotation an WHERE an.evaluator_id = ev.evaluator_id AND an.updated_at > now() - interval '24 hours') AS mean_score_24h,
        (SELECT count(*)::int FROM annotation an WHERE an.evaluator_id = ev.evaluator_id AND an.updated_at > now() - interval '24 hours') AS results_24h,
        (SELECT avg(CASE WHEN an.score >= ev.pass_threshold THEN 1 ELSE 0 END) FROM annotation an WHERE an.evaluator_id = ev.evaluator_id AND an.updated_at > now() - interval '24 hours') AS pass_rate_24h,
        greatest(0, extract(epoch FROM (now() - make_interval(secs => ev.delay_seconds) - coalesce(ev.watermark, now()))))::int AS lag_seconds
      FROM evaluator ev LEFT JOIN tenant_provider_key k ON k.key_id = ev.judge_key_id ORDER BY ev.name`)
  })));

  r.route('POST', '/v1/evaluators', 'evaluators:write', async (ctx) => {
    const b = ctx.body(evaluatorSchema);
    checkEvaluator(b);
    return ctx.tx(async (db) => {
      if (b.judge_key_id && !(await one(db, `SELECT 1 FROM tenant_provider_key WHERE key_id = $1`, [b.judge_key_id]))) throw badRequest('judge_key_id is not one of this tenant\'s model API keys');
      const row = await one(db, `INSERT INTO evaluator (tenant_id, name, description, kind, template, target, agent_ids, min_risk_tier, only_errors, sample_rate, delay_seconds, params, rubric, judge_key_id, judge_model, pass_threshold, enabled, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
        [ctx.tenantId, b.name, b.description, b.kind, b.template, b.target, b.agent_ids, b.min_risk_tier, b.only_errors, b.sample_rate, b.delay_seconds, b.params, b.rubric, b.judge_key_id, b.judge_model, b.pass_threshold, b.enabled, ctx.actor.id]);
      await ctx.audit(db, { action: 'evaluator.created', subjectType: 'evaluator', subjectId: row.evaluator_id, payload: { name: b.name, kind: b.kind, template: b.template, sample_rate: b.sample_rate } });
      return row;
    });
  }, { status: 201 });

  r.route('PATCH', '/v1/evaluators/:id', 'evaluators:write', async (ctx) => {
    const b = ctx.body(evaluatorSchema.partial().omit({ name: true, kind: true, template: true }));
    return ctx.tx(async (db) => {
      const cur = await one(db, `SELECT * FROM evaluator WHERE evaluator_id = $1`, [ctx.params.id]);
      if (!cur) throw notFound('Evaluator');
      const next = { ...cur, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) };
      checkEvaluator(next);
      const row = await one(db, `UPDATE evaluator SET description = $2, target = $3, agent_ids = $4, min_risk_tier = $5, only_errors = $6, sample_rate = $7, delay_seconds = $8, params = $9, rubric = $10,
          judge_key_id = $11, judge_model = $12, pass_threshold = $13, enabled = $14 WHERE evaluator_id = $1 RETURNING *`,
        [cur.evaluator_id, next.description, next.target, next.agent_ids, next.min_risk_tier, next.only_errors, next.sample_rate, next.delay_seconds, next.params, next.rubric, next.judge_key_id, next.judge_model, next.pass_threshold, next.enabled]);
      await ctx.audit(db, { action: 'evaluator.updated', subjectType: 'evaluator', subjectId: cur.evaluator_id, payload: { fields: Object.keys(b) } });
      return row;
    });
  });

  r.route('DELETE', '/v1/evaluators/:id', 'evaluators:write', async (ctx) => ctx.tx(async (db) => {
    const cur = await one(db, `DELETE FROM evaluator WHERE evaluator_id = $1 RETURNING evaluator_id, name`, [ctx.params.id]);
    if (!cur) throw notFound('Evaluator');
    await ctx.audit(db, { action: 'evaluator.deleted', subjectType: 'evaluator', subjectId: cur.evaluator_id, payload: { name: cur.name } });
    return { deleted: true };
  }));

  // Score now instead of waiting for the next scheduled pass.
  r.route('POST', '/v1/evaluators/:id/run', 'evaluators:write', async (ctx) => ctx.tx(async (db) => {
    const cur = await one(db, `SELECT evaluator_id FROM evaluator WHERE evaluator_id = $1`, [ctx.params.id]);
    if (!cur) throw notFound('Evaluator');
    const job = await enqueue(db, ctx.tenantId, 'evaluations.run', { evaluator_id: cur.evaluator_id }, { dedupeKey: `eval:${cur.evaluator_id}` });
    return { queued: !!job, job_id: job };
  }), { status: 202 });

  // Try an evaluator on a sample input before saving it.
  r.route('POST', '/v1/evaluators/preview', 'evaluators:write', async (ctx) => {
    const b = ctx.body(z.object({
      kind: z.enum(['builtin', 'llm_judge']), template: z.string().max(60), params: z.record(z.string(), z.any()).default({}), rubric: z.string().max(4000).nullable().default(null),
      judge_key_id: z.string().uuid().nullable().default(null), judge_model: z.string().max(120).nullable().default(null),
      input: z.string().max(50_000).default(''), output: z.string().max(50_000).default(''), expected: z.string().max(50_000).optional(),
      status: z.enum(['ok', 'error']).default('ok'), duration_ms: z.number().nonnegative().default(0)
    }));
    return ctx.tx(async (db) => evaluate(db, ctx.tenantId, b, { input: b.input, output: b.output, expected: b.expected, status: b.status, duration_ms: b.duration_ms }));
  });
}
