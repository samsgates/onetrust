import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { many, one } from '../../db/pool.js';
import { assertBuAccess, buScope } from '../../auth/rbac.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { telemetry } from '../../services/clickhouse.js';
import { getAgent } from '../registry/service.js';
import { contentText } from './library.js';
import { completeExperiment, getExperiment, liveExamples, qualityGate, recordResults, resolveEvaluators } from './experiments.js';

const TRACE = z.string().regex(/^[0-9a-fA-F]{32}$/).transform((s) => s.toLowerCase());
const SPAN = z.string().regex(/^[0-9a-fA-F]{16}$/).transform((s) => s.toLowerCase());
const exampleSchema = z.object({
  input: z.union([z.string().min(1).max(100_000), z.record(z.string(), z.any())]).transform((v) => (typeof v === 'string' ? v : JSON.stringify(v))),
  expected_output: z.union([z.string().max(100_000), z.record(z.string(), z.any())]).nullable().optional().transform((v) => (v === undefined || v === null ? null : typeof v === 'string' ? v : JSON.stringify(v))),
  metadata: z.record(z.string(), z.any()).default({})
});

async function getDataset(db: any, id: string) {
  const d = await one(db, `SELECT * FROM dataset WHERE dataset_id::text = $1 OR name = $1`, [id]);
  if (!d) throw notFound('Dataset');
  return d;
}

/** Datasets tied to an agent follow the agent's business unit scope. */
async function checkAgentScope(ctx: any, db: any, agentId: string | null | undefined, perm: 'telemetry:read' | 'datasets:write') {
  if (!agentId) return null;
  const a = await getAgent(db, agentId);
  assertBuAccess(ctx.p, perm, a.bu_id);
  return a;
}

async function bump(db: any, datasetId: string): Promise<number> {
  return (await one(db, `UPDATE dataset SET version = version + 1 WHERE dataset_id = $1 RETURNING version`, [datasetId])).version;
}

export function datasetRoutes(r: Router) {
  // ---- Datasets
  r.route('GET', '/v1/datasets', 'telemetry:read', async (ctx) => {
    const q = ctx.query(z.object({ agent_id: z.string().uuid().optional() }));
    return ctx.tx(async (db) => {
      const scope = buScope(ctx.p, 'telemetry:read');
      const params: unknown[] = [];
      const where = ['true'];
      if (q.agent_id) where.push(`d.agent_id = $${params.push(q.agent_id)}`);
      if (scope !== null) where.push(`(d.agent_id IS NULL OR d.agent_id IN (SELECT agent_id FROM agent WHERE bu_id = ANY($${params.push(scope)}::uuid[])))`);
      return { items: await many(db, `SELECT d.*, a.name AS agent_name,
          (SELECT count(*)::int FROM dataset_example e WHERE e.dataset_id = d.dataset_id AND e.removed_version IS NULL) AS examples,
          (SELECT row_to_json(x) FROM (SELECT experiment_id, name, passed, summary->'pass_rate' AS pass_rate, completed_at FROM dataset_experiment WHERE dataset_id = d.dataset_id AND status = 'completed' ORDER BY completed_at DESC LIMIT 1) x) AS last_experiment
        FROM dataset d LEFT JOIN agent a ON a.agent_id = d.agent_id WHERE ${where.join(' AND ')} ORDER BY d.updated_at DESC`, params) };
    });
  });

  r.route('POST', '/v1/datasets', 'datasets:write', async (ctx) => {
    const b = ctx.body(z.object({ name: z.string().min(1).max(120), description: z.string().max(4000).default(''), agent_id: z.string().uuid().nullable().default(null), examples: z.array(exampleSchema).max(5000).default([]) }));
    return ctx.tx(async (db) => {
      await checkAgentScope(ctx, db, b.agent_id, 'datasets:write');
      if (await one(db, `SELECT 1 FROM dataset WHERE name = $1`, [b.name])) throw conflict(`A dataset named ${b.name} exists`);
      const d = await one(db, `INSERT INTO dataset (tenant_id, name, description, agent_id, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *`, [ctx.tenantId, b.name, b.description, b.agent_id, ctx.actor.id]);
      for (const e of b.examples) {
        await db.query(`INSERT INTO dataset_example (tenant_id, dataset_id, input, expected_output, metadata, added_version, created_by) VALUES ($1,$2,$3,$4,$5,1,$6)`, [ctx.tenantId, d.dataset_id, e.input, e.expected_output, e.metadata, ctx.actor.id]);
      }
      await ctx.audit(db, { action: 'dataset.created', subjectType: 'dataset', subjectId: d.dataset_id, payload: { name: b.name, examples: b.examples.length, agent_id: b.agent_id } });
      return { ...d, examples: b.examples.length };
    });
  }, { status: 201 });

  r.route('GET', '/v1/datasets/:id', 'telemetry:read', async (ctx) => ctx.tx(async (db) => {
    const d = await getDataset(db, ctx.params.id);
    await checkAgentScope(ctx, db, d.agent_id, 'telemetry:read');
    const q = ctx.query(z.object({ version: z.coerce.number().int().min(1).optional() }));
    const v = q.version ?? d.version;
    if (v > d.version) throw badRequest(`The dataset is at version ${d.version}`);
    const examples = await many(db, `SELECT example_id, input, expected_output, metadata, source_trace_id, source_span_id, added_version, created_at FROM dataset_example WHERE dataset_id = $1 AND ${liveExamples(v)} ORDER BY created_at LIMIT 10000`, [d.dataset_id]);
    const experiments = await many(db, `SELECT x.experiment_id, x.name, x.status, x.passed, x.summary, x.dataset_version, x.agent_id, a.name AS agent_name, v.version_no AS agent_version, x.source, x.created_at, x.completed_at, x.baseline_experiment_id
      FROM dataset_experiment x LEFT JOIN agent a ON a.agent_id = x.agent_id LEFT JOIN agent_version v ON v.agent_version_id = x.agent_version_id WHERE x.dataset_id = $1 ORDER BY x.created_at DESC LIMIT 100`, [d.dataset_id]);
    return { ...d, viewing_version: v, examples, experiments };
  }));

  r.route('PATCH', '/v1/datasets/:id', 'datasets:write', async (ctx) => {
    const b = ctx.body(z.object({ description: z.string().max(4000).optional(), agent_id: z.string().uuid().nullable().optional() }));
    return ctx.tx(async (db) => {
      const d = await getDataset(db, ctx.params.id);
      await checkAgentScope(ctx, db, d.agent_id, 'datasets:write');
      if (b.agent_id) await checkAgentScope(ctx, db, b.agent_id, 'datasets:write');
      return one(db, `UPDATE dataset SET description = coalesce($2, description), agent_id = CASE WHEN $4 THEN $3 ELSE agent_id END WHERE dataset_id = $1 RETURNING *`,
        [d.dataset_id, b.description ?? null, b.agent_id ?? null, b.agent_id !== undefined]);
    });
  });

  r.route('DELETE', '/v1/datasets/:id', 'datasets:write', async (ctx) => ctx.tx(async (db) => {
    const d = await getDataset(db, ctx.params.id);
    await checkAgentScope(ctx, db, d.agent_id, 'datasets:write');
    if (await one(db, `SELECT 1 FROM agent WHERE regression_dataset_id = $1`, [d.dataset_id])) throw conflict('An agent uses this dataset as its regression dataset; change that first');
    await db.query(`DELETE FROM dataset WHERE dataset_id = $1`, [d.dataset_id]);
    await ctx.audit(db, { action: 'dataset.deleted', subjectType: 'dataset', subjectId: d.dataset_id, payload: { name: d.name } });
    return { deleted: true };
  }));

  // Add examples (a new dataset version).
  r.route('POST', '/v1/datasets/:id/examples', 'datasets:write', async (ctx) => {
    const b = ctx.body(z.object({ examples: z.array(exampleSchema).min(1).max(5000) }));
    return ctx.tx(async (db) => {
      const d = await getDataset(db, ctx.params.id);
      await checkAgentScope(ctx, db, d.agent_id, 'datasets:write');
      const v = await bump(db, d.dataset_id);
      const ids: string[] = [];
      for (const e of b.examples) {
        ids.push((await one(db, `INSERT INTO dataset_example (tenant_id, dataset_id, input, expected_output, metadata, added_version, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING example_id`,
          [ctx.tenantId, d.dataset_id, e.input, e.expected_output, e.metadata, v, ctx.actor.id])).example_id);
      }
      return { version: v, added: ids.length, example_ids: ids };
    });
  }, { status: 201 });

  // "Add to dataset" from the span inspector: the span's (or trace's) input, and its output as the expected answer.
  r.route('POST', '/v1/datasets/:id/examples/from-trace', 'datasets:write', async (ctx) => {
    const b = ctx.body(z.object({ trace_id: TRACE, span_id: SPAN.optional(), expected_output: z.string().max(100_000).nullable().optional() }));
    const rows = await telemetry().query<any>(`SELECT span_id, agent_id, start_ts, content_in, content_out FROM spans WHERE tenant_id = {tenant_id:UUID} AND trace_id = {trace_id:String} AND content_expires > now() ORDER BY start_ts LIMIT 5000`,
      { tenant_id: ctx.tenantId, trace_id: b.trace_id });
    const pick = b.span_id ? rows.filter((x) => x.span_id === b.span_id) : rows;
    const input = pick.find((x) => x.content_in)?.content_in;
    const output = [...pick].reverse().find((x) => x.content_out)?.content_out;
    if (!input) throw badRequest('No captured input for this trace or span. Content capture must be on for the agent, and content expires per its retention.');
    return ctx.tx(async (db) => {
      const d = await getDataset(db, ctx.params.id);
      await checkAgentScope(ctx, db, d.agent_id, 'datasets:write');
      const owner = pick[0]?.agent_id;
      if (owner && owner !== '00000000-0000-0000-0000-000000000000') await checkAgentScope(ctx, db, owner, 'telemetry:read');
      const v = await bump(db, d.dataset_id);
      const e = await one(db, `INSERT INTO dataset_example (tenant_id, dataset_id, input, expected_output, metadata, source_trace_id, source_span_id, added_version, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [ctx.tenantId, d.dataset_id, contentText(input, 'input'), b.expected_output !== undefined ? b.expected_output : output ? contentText(output, 'output') : null,
          { source: 'trace', agent_id: owner ?? null }, b.trace_id, b.span_id ?? null, v, ctx.actor.id]);
      return { ...e, version: v };
    });
  }, { status: 201 });

  r.route('DELETE', '/v1/datasets/:id/examples/:exampleId', 'datasets:write', async (ctx) => ctx.tx(async (db) => {
    const d = await getDataset(db, ctx.params.id);
    await checkAgentScope(ctx, db, d.agent_id, 'datasets:write');
    const e = await one(db, `SELECT example_id FROM dataset_example WHERE example_id = $1 AND dataset_id = $2 AND removed_version IS NULL`, [ctx.params.exampleId, d.dataset_id]);
    if (!e) throw notFound('Example');
    const v = await bump(db, d.dataset_id);
    await db.query(`UPDATE dataset_example SET removed_version = $2 WHERE example_id = $1`, [e.example_id, v]);
    return { version: v, removed: true };
  }));

  // ---- Experiments: the caller runs the agent version over the examples and submits outputs; the platform scores them.
  r.route('POST', '/v1/datasets/:id/experiments', 'datasets:write', async (ctx) => {
    const b = ctx.body(z.object({
      name: z.string().min(1).max(200), description: z.string().max(4000).default(''), agent_id: z.string().uuid().nullable().default(null),
      agent_version: z.number().int().min(1).optional(), evaluators: z.array(z.record(z.string(), z.any())).min(1).max(10),
      required_pass_rate: z.number().min(0).max(1).default(0.8), baseline_experiment_id: z.string().uuid().nullable().default(null),
      source: z.enum(['api', 'sdk', 'ci', 'console']).default('api'), metadata: z.record(z.string(), z.any()).default({})
    }));
    return ctx.tx(async (db) => {
      const d = await getDataset(db, ctx.params.id);
      await checkAgentScope(ctx, db, d.agent_id, 'datasets:write');
      const agent = await checkAgentScope(ctx, db, b.agent_id ?? d.agent_id, 'datasets:write');
      let versionId: string | null = agent?.current_version_id ?? null;
      if (agent && b.agent_version) {
        const v = await one(db, `SELECT agent_version_id FROM agent_version WHERE agent_id = $1 AND version_no = $2`, [agent.agent_id, b.agent_version]);
        if (!v) throw badRequest(`${agent.name} has no version ${b.agent_version}`);
        versionId = v.agent_version_id;
      }
      const evaluators = await resolveEvaluators(db, b.evaluators);
      if (b.baseline_experiment_id && !(await one(db, `SELECT 1 FROM dataset_experiment WHERE experiment_id = $1 AND dataset_id = $2`, [b.baseline_experiment_id, d.dataset_id]))) throw badRequest('The baseline must be an experiment on the same dataset');
      const examples = await many(db, `SELECT example_id, input, expected_output, metadata FROM dataset_example WHERE dataset_id = $1 AND ${liveExamples(d.version)} ORDER BY created_at`, [d.dataset_id]);
      if (!examples.length) throw badRequest('The dataset has no examples');
      const x = await one(db, `INSERT INTO dataset_experiment (tenant_id, dataset_id, dataset_version, agent_id, agent_version_id, name, description, evaluators, required_pass_rate, baseline_experiment_id, source, metadata, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [ctx.tenantId, d.dataset_id, d.version, agent?.agent_id ?? null, versionId, b.name, b.description, JSON.stringify(evaluators), b.required_pass_rate, b.baseline_experiment_id, b.source, b.metadata, ctx.actor.id]);
      await ctx.audit(db, { action: 'experiment.started', subjectType: agent ? 'agent' : 'dataset', subjectId: agent?.agent_id ?? d.dataset_id, payload: { experiment_id: x.experiment_id, dataset: d.name, dataset_version: d.version } });
      return { ...x, examples };
    });
  }, { status: 201 });

  r.route('GET', '/v1/dataset-experiments/:id', 'telemetry:read', async (ctx) => ctx.tx(async (db) => {
    const x = await getExperiment(db, ctx.params.id);
    await checkAgentScope(ctx, db, x.agent_id, 'telemetry:read');
    const results = await many(db, `SELECT r.*, e.input, e.expected_output FROM experiment_result r JOIN dataset_example e ON e.example_id = r.example_id WHERE r.experiment_id = $1 ORDER BY e.created_at`, [x.experiment_id]);
    const baseline = x.baseline_experiment_id ? await many(db, `SELECT example_id, passed, scores, output FROM experiment_result WHERE experiment_id = $1`, [x.baseline_experiment_id]) : [];
    const byEx = new Map(baseline.map((b) => [b.example_id, b]));
    return {
      ...x,
      results: results.map((r) => ({ ...r, baseline: byEx.has(r.example_id) ? { passed: byEx.get(r.example_id).passed, scores: byEx.get(r.example_id).scores, output: byEx.get(r.example_id).output } : null })),
      regressions: results.filter((r) => byEx.get(r.example_id)?.passed === true && !r.passed).map((r) => r.example_id)
    };
  }));

  r.route('POST', '/v1/dataset-experiments/:id/results', 'datasets:write', async (ctx) => {
    const b = ctx.body(z.object({ results: z.array(z.object({
      example_id: z.string().uuid(), output: z.string().max(100_000).nullable().optional(), error: z.string().max(4000).nullable().optional(),
      latency_ms: z.number().int().nonnegative().nullable().optional(), trace_id: TRACE.nullable().optional()
    })).min(1).max(500) }));
    return ctx.tx(async (db) => {
      const x = await getExperiment(db, ctx.params.id);
      await checkAgentScope(ctx, db, x.agent_id, 'datasets:write');
      const rows = await recordResults(db, ctx.tenantId, x, b.results);
      return { recorded: rows.length, passed: rows.filter((r) => r.passed).length, results: rows.map((r) => ({ example_id: r.example_id, passed: r.passed, scores: r.scores })) };
    });
  });

  r.route('POST', '/v1/dataset-experiments/:id/complete', 'datasets:write', async (ctx) => ctx.tx(async (db) => {
    const x = await getExperiment(db, ctx.params.id);
    await checkAgentScope(ctx, db, x.agent_id, 'datasets:write');
    const done = await completeExperiment(db, x);
    await ctx.audit(db, { action: done.passed ? 'experiment.passed' : 'experiment.failed', subjectType: x.agent_id ? 'agent' : 'dataset', subjectId: x.agent_id ?? x.dataset_id,
      payload: { experiment_id: x.experiment_id, pass_rate: done.summary.pass_rate, required: done.summary.required_pass_rate, agent_version_id: x.agent_version_id } });
    return done;
  }));

  // ---- Quality gate
  r.route('GET', '/v1/quality-gate', 'telemetry:read', async (ctx) => ctx.tx(async (db) => {
    const t = await one(db, `SELECT settings FROM tenant WHERE tenant_id = $1`, [ctx.tenantId]);
    return { tiers: t?.settings?.quality_gate?.tiers ?? [] };
  }));
  r.route('PUT', '/v1/quality-gate', 'admin:tenant', async (ctx) => {
    const b = ctx.body(z.object({ tiers: z.array(z.number().int().min(1).max(4)).max(4) }));
    return ctx.tx(async (db) => {
      const tiers = [...new Set(b.tiers)].sort();
      await db.query(`UPDATE tenant SET settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{quality_gate}', $2::jsonb) WHERE tenant_id = $1`, [ctx.tenantId, JSON.stringify({ tiers })]);
      await ctx.audit(db, { action: 'quality_gate.updated', subjectType: 'tenant', subjectId: ctx.tenantId, payload: { tiers } });
      return { tiers };
    });
  });

  r.route('GET', '/v1/agents/:id/quality-gate', 'telemetry:read', async (ctx) => ctx.tx(async (db) => {
    const a = await getAgent(db, ctx.params.id);
    assertBuAccess(ctx.p, 'telemetry:read', a.bu_id);
    const gate = await qualityGate(db, a);
    const ds = a.regression_dataset_id ? await one(db, `SELECT dataset_id, name, version FROM dataset WHERE dataset_id = $1`, [a.regression_dataset_id]) : null;
    const v = a.current_version_id ? await one(db, `SELECT version_no FROM agent_version WHERE agent_version_id = $1`, [a.current_version_id]) : null;
    return { ...gate, dataset: ds, current_version: v?.version_no ?? null };
  }));

  r.route('PUT', '/v1/agents/:id/regression-dataset', 'agents:write', async (ctx) => {
    const b = ctx.body(z.object({ dataset_id: z.string().uuid().nullable() }));
    return ctx.tx(async (db) => {
      const a = await getAgent(db, ctx.params.id);
      assertBuAccess(ctx.p, 'agents:write', a.bu_id);
      if (b.dataset_id) await getDataset(db, b.dataset_id);
      await db.query(`UPDATE agent SET regression_dataset_id = $2 WHERE agent_id = $1`, [a.agent_id, b.dataset_id]);
      await ctx.audit(db, { action: 'agent.regression_dataset_set', subjectType: 'agent', subjectId: a.agent_id, before: { dataset_id: a.regression_dataset_id }, after: { dataset_id: b.dataset_id } });
      return qualityGate(db, { ...a, regression_dataset_id: b.dataset_id });
    });
  });
}
