import type { Db } from '../../db/pool.js';
import { many, one } from '../../db/pool.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { BUILTINS, JUDGES } from './library.js';
import { evaluate } from './service.js';

/** One evaluator applied to every output of an experiment. Either inline or a saved evaluator by name. */
export interface ExperimentEvaluator {
  name: string;
  kind: 'builtin' | 'llm_judge';
  template: string;
  params?: Record<string, unknown>;
  rubric?: string | null;
  judge_key_id?: string | null;
  judge_model?: string | null;
  pass_threshold?: number;
}

/** Resolve evaluator specs: `{ evaluator: "<saved evaluator name>" }` copies a live evaluator's settings. */
export async function resolveEvaluators(db: Db, specs: any[]): Promise<ExperimentEvaluator[]> {
  if (!Array.isArray(specs) || specs.length === 0) throw badRequest('Give at least one evaluator');
  if (specs.length > 10) throw badRequest('At most 10 evaluators per experiment');
  const out: ExperimentEvaluator[] = [];
  for (const s of specs) {
    if (typeof s?.evaluator === 'string') {
      const ev = await one(db, `SELECT * FROM evaluator WHERE name = $1`, [s.evaluator]);
      if (!ev) throw badRequest(`No evaluator named ${s.evaluator}`);
      out.push({ name: ev.name, kind: ev.kind, template: ev.template, params: ev.params, rubric: ev.rubric, judge_key_id: ev.judge_key_id, judge_model: ev.judge_model, pass_threshold: ev.pass_threshold });
      continue;
    }
    const kind = s?.kind === 'llm_judge' ? 'llm_judge' : 'builtin';
    const template = String(s?.template ?? '');
    const t = kind === 'builtin' ? BUILTINS[template] : JUDGES[template];
    if (!t) throw badRequest(`Unknown ${kind === 'builtin' ? 'built-in evaluator' : 'judge template'} ${template}`);
    if (!t.targets.includes('example')) throw badRequest(`${template} cannot score dataset examples`);
    if (kind === 'llm_judge' && (!s.judge_key_id || !s.judge_model)) throw badRequest(`${template} needs judge_key_id and judge_model`);
    const threshold = s.pass_threshold === undefined ? 0.5 : Number(s.pass_threshold);
    if (!(threshold >= 0 && threshold <= 1)) throw badRequest('pass_threshold must be between 0 and 1');
    out.push({ name: String(s.name ?? template).slice(0, 63), kind, template, params: s.params ?? {}, rubric: s.rubric ?? null, judge_key_id: s.judge_key_id ?? null, judge_model: s.judge_model ?? null, pass_threshold: threshold });
  }
  if (new Set(out.map((e) => e.name)).size !== out.length) throw badRequest('Evaluator names in one experiment must be unique');
  return out;
}

export const liveExamples = (version: number) => `added_version <= ${Number(version)} AND (removed_version IS NULL OR removed_version > ${Number(version)})`;

/** Score submitted outputs and store them. Re-submitting an example replaces its result. */
export async function recordResults(db: Db, tenantId: string, exp: any, results: { example_id: string; output?: string | null; error?: string | null; latency_ms?: number | null; trace_id?: string | null }[]) {
  if (exp.status !== 'running') throw conflict(`Experiment is ${exp.status}`);
  const ids = results.map((r) => r.example_id);
  const examples = await many(db, `SELECT example_id, input, expected_output, metadata FROM dataset_example WHERE dataset_id = $1 AND example_id = ANY($2::uuid[]) AND ${liveExamples(exp.dataset_version)}`, [exp.dataset_id, ids]);
  const byId = new Map(examples.map((e) => [e.example_id, e]));
  const out: any[] = [];
  let tokens = 0;
  for (const r of results) {
    const ex = byId.get(r.example_id);
    if (!ex) throw badRequest(`Example ${r.example_id} is not in version ${exp.dataset_version} of the dataset`);
    const scores: any[] = [];
    if (!r.error) {
      for (const ev of exp.evaluators as ExperimentEvaluator[]) {
        try {
          const { result, tokens: t } = await evaluate(db, tenantId, { kind: ev.kind, template: ev.template, params: (ev.params ?? {}) as any, rubric: ev.rubric ?? null, judge_key_id: ev.judge_key_id ?? null, judge_model: ev.judge_model ?? null },
            { input: ex.input, output: r.output ?? '', expected: ex.expected_output ?? undefined, status: 'ok', duration_ms: r.latency_ms ?? undefined, metadata: ex.metadata });
          tokens += t;
          scores.push({ evaluator: ev.name, label: result.label, score: result.score, explanation: result.explanation, passed: result.score >= (ev.pass_threshold ?? 0.5) });
        } catch (e: any) {
          scores.push({ evaluator: ev.name, label: 'evaluator_error', score: null, explanation: String(e?.message ?? e).slice(0, 500), passed: false });
        }
      }
    }
    const passed = !r.error && scores.length > 0 && scores.every((s) => s.passed);
    const row = await one(db, `INSERT INTO experiment_result (tenant_id, experiment_id, example_id, output, error, latency_ms, trace_id, scores, passed)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (experiment_id, example_id) DO UPDATE SET output = EXCLUDED.output, error = EXCLUDED.error, latency_ms = EXCLUDED.latency_ms, trace_id = EXCLUDED.trace_id,
        scores = EXCLUDED.scores, passed = EXCLUDED.passed, created_at = now() RETURNING *`,
      [tenantId, exp.experiment_id, r.example_id, r.output ?? null, r.error ?? null, r.latency_ms ?? null, r.trace_id ?? null, JSON.stringify(scores), passed]);
    out.push(row);
  }
  if (tokens) await db.query(`UPDATE dataset_experiment SET metadata = jsonb_set(metadata, '{judge_tokens}', to_jsonb(coalesce((metadata->>'judge_tokens')::bigint, 0) + $2::bigint)) WHERE experiment_id = $1`, [exp.experiment_id, tokens]);
  return out;
}

/** Close an experiment: pass rate over every example in the pinned dataset version (missing outputs fail). */
export async function completeExperiment(db: Db, exp: any) {
  if (exp.status !== 'running') throw conflict(`Experiment is ${exp.status}`);
  const total = (await one(db, `SELECT count(*)::int AS n FROM dataset_example WHERE dataset_id = $1 AND ${liveExamples(exp.dataset_version)}`, [exp.dataset_id])).n as number;
  const results = await many(db, `SELECT r.* FROM experiment_result r JOIN dataset_example e ON e.example_id = r.example_id WHERE r.experiment_id = $1 AND e.dataset_id = $2`, [exp.experiment_id, exp.dataset_id]);
  const passedN = results.filter((r) => r.passed).length;
  const per: Record<string, { n: number; sum: number; passed: number }> = {};
  for (const r of results) for (const s of r.scores ?? []) {
    const p = (per[s.evaluator] ??= { n: 0, sum: 0, passed: 0 });
    if (s.score !== null && s.score !== undefined) { p.n++; p.sum += Number(s.score); }
    if (s.passed) p.passed++;
  }
  const lat = results.map((r) => r.latency_ms).filter((x) => x !== null && x !== undefined).map(Number);
  const passRate = total ? passedN / total : 0;
  const summary: Record<string, any> = {
    examples: total, results: results.length, missing: Math.max(0, total - results.length), errors: results.filter((r) => r.error).length,
    passed: passedN, pass_rate: passRate, required_pass_rate: Number(exp.required_pass_rate),
    evaluators: Object.fromEntries(Object.entries(per).map(([k, v]) => [k, { mean_score: v.n ? v.sum / v.n : null, pass_rate: total ? v.passed / total : 0 }])),
    mean_latency_ms: lat.length ? lat.reduce((a, b) => a + b, 0) / lat.length : null
  };
  if (exp.baseline_experiment_id) {
    const b = await one(db, `SELECT summary FROM dataset_experiment WHERE experiment_id = $1`, [exp.baseline_experiment_id]);
    if (b?.summary?.pass_rate !== undefined) summary.baseline = { experiment_id: exp.baseline_experiment_id, pass_rate: b.summary.pass_rate, delta: passRate - Number(b.summary.pass_rate) };
  }
  const passed = total > 0 && passRate >= Number(exp.required_pass_rate);
  return one(db, `UPDATE dataset_experiment SET status = 'completed', passed = $2, summary = $3, completed_at = now() WHERE experiment_id = $1 RETURNING *`, [exp.experiment_id, passed, summary]);
}

export interface QualityGate {
  required: boolean;
  passed: boolean;
  reason: string;
  tiers: number[];
  dataset_id: string | null;
  agent_version_id: string | null;
  experiment: any | null;
}

/**
 * The quality gate for promoting an agent: required when the agent has a regression dataset or its
 * risk tier is in the tenant's quality_gate.tiers; passed when the latest completed experiment of the
 * agent's current version on that dataset passed.
 */
export async function qualityGate(db: Db, agent: any): Promise<QualityGate> {
  const t = await one(db, `SELECT settings FROM tenant WHERE tenant_id = $1`, [agent.tenant_id]);
  const tiers: number[] = Array.isArray(t?.settings?.quality_gate?.tiers) ? t.settings.quality_gate.tiers.map(Number) : [];
  const required = !!agent.regression_dataset_id || tiers.includes(Number(agent.risk_tier));
  const base = { required, tiers, dataset_id: agent.regression_dataset_id ?? null, agent_version_id: agent.current_version_id ?? null };
  if (!required) return { ...base, passed: true, reason: 'No quality gate applies to this agent', experiment: null };
  if (!agent.regression_dataset_id) return { ...base, passed: false, reason: `Tier ${agent.risk_tier} agents need a regression dataset and a passing experiment`, experiment: null };
  const exp = await one(db, `SELECT experiment_id, name, passed, summary, completed_at, agent_version_id FROM dataset_experiment
    WHERE dataset_id = $1 AND agent_id = $2 AND status = 'completed' AND agent_version_id IS NOT DISTINCT FROM $3 ORDER BY completed_at DESC LIMIT 1`,
    [agent.regression_dataset_id, agent.agent_id, agent.current_version_id ?? null]);
  if (!exp) return { ...base, passed: false, reason: 'No completed experiment for the current version on the regression dataset', experiment: null };
  return { ...base, passed: exp.passed === true, reason: exp.passed ? 'Latest experiment for the current version passed' : `Latest experiment for the current version failed (pass rate ${Math.round(Number(exp.summary?.pass_rate ?? 0) * 100)}%)`, experiment: exp };
}

export async function getExperiment(db: Db, id: string) {
  const e = await one(db, `SELECT * FROM dataset_experiment WHERE experiment_id = $1`, [id]);
  if (!e) throw notFound('Experiment');
  return e;
}
