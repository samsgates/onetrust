import type { Db } from '../../db/pool.js';
import { many, one } from '../../db/pool.js';
import { badRequest } from '../../lib/errors.js';
import { telemetry } from '../../services/clickhouse.js';
import { BUILTINS, JUDGES, contentText, judgePrompt, parseJudgeReply, sampled, type EvalInput, type EvalResult } from './library.js';
import { runJudge } from './judge.js';
import type { ExternalEvaluation } from '../integrations/types.js';

export const ANNOTATION_SOURCES = ['human', 'end_user', 'evaluator', 'import'] as const;
export type AnnotationSource = (typeof ANNOTATION_SOURCES)[number];

export interface AnnotationInput {
  agent_id?: string | null;
  target_type: 'span' | 'trace' | 'session';
  trace_id?: string | null;
  span_id?: string | null;
  session_id?: string | null;
  name: string;
  label?: string | null;
  score?: number | null;
  explanation?: string | null;
  source: AnnotationSource;
  identifier?: string;
  author?: string | null;
  evaluator_id?: string | null;
  external_source?: string | null;
  metadata?: Record<string, unknown>;
}

/** Annotation configs every tenant starts with. */
export const DEFAULT_CONFIGS = [
  { name: 'user_feedback', description: 'Thumbs up or down from the person who used the agent (SDK feedback call).', kind: 'categorical', labels: ['thumbs_up', 'thumbs_down'], label_scores: { thumbs_up: 1, thumbs_down: 0 }, min_score: 0, max_score: 1 },
  { name: 'correctness', description: 'A reviewer marks whether the answer was right.', kind: 'categorical', labels: ['correct', 'partially_correct', 'incorrect'], label_scores: { correct: 1, partially_correct: 0.5, incorrect: 0 }, min_score: 0, max_score: 1 },
  { name: 'helpfulness', description: 'A reviewer scores how helpful the answer was, from 0 to 1.', kind: 'continuous', labels: [], label_scores: {}, min_score: 0, max_score: 1 },
  { name: 'note', description: 'Free-text reviewer note on a trace or session.', kind: 'freeform', labels: [], label_scores: {}, min_score: null, max_score: null }
] as const;

export async function ensureDefaultConfigs(db: Db, tenantId: string): Promise<void> {
  for (const c of DEFAULT_CONFIGS) {
    await db.query(`INSERT INTO annotation_config (tenant_id, name, description, kind, labels, label_scores, min_score, max_score, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'system') ON CONFLICT (tenant_id, name) DO NOTHING`, [tenantId, c.name, c.description, c.kind, c.labels, c.label_scores, c.min_score, c.max_score]);
  }
}

/** Check a value against its annotation config (when there is one) and fill the score from the label. */
export async function normalizeAnnotation(db: Db, a: AnnotationInput): Promise<AnnotationInput> {
  const cfg = await one(db, `SELECT * FROM annotation_config WHERE name = $1`, [a.name]);
  if (!cfg) return a;
  const out = { ...a };
  if (cfg.kind === 'categorical') {
    if (!out.label) throw badRequest(`${a.name} needs a label: ${cfg.labels.join(', ')}`);
    if (!cfg.labels.includes(out.label)) throw badRequest(`${a.name} label must be one of ${cfg.labels.join(', ')}`);
    if (out.score === undefined || out.score === null) out.score = cfg.label_scores?.[out.label] ?? null;
  }
  if (cfg.kind === 'continuous') {
    if (out.score === undefined || out.score === null) throw badRequest(`${a.name} needs a score`);
  }
  if (out.score !== undefined && out.score !== null && ((cfg.min_score !== null && out.score < cfg.min_score) || (cfg.max_score !== null && out.score > cfg.max_score))) {
    throw badRequest(`${a.name} score must be between ${cfg.min_score} and ${cfg.max_score}`);
  }
  return out;
}

export function validateTarget(a: AnnotationInput): void {
  if (a.trace_id && !/^[0-9a-f]{32}$/.test(a.trace_id)) throw badRequest('trace_id must be 32 lowercase hex characters');
  if (a.span_id && !/^[0-9a-f]{16}$/.test(a.span_id)) throw badRequest('span_id must be 16 lowercase hex characters');
  if (a.target_type === 'span' && !(a.trace_id && a.span_id)) throw badRequest('A span annotation needs trace_id and span_id');
  if (a.target_type === 'trace' && !a.trace_id) throw badRequest('A trace annotation needs trace_id');
  if (a.target_type === 'session' && !a.session_id) throw badRequest('A session annotation needs session_id');
  if ((a.label ?? null) === null && (a.score ?? null) === null && !a.explanation) throw badRequest('Give a label, a score or an explanation');
  if (a.score !== undefined && a.score !== null && !Number.isFinite(a.score)) throw badRequest('score must be a finite number');
}

/** Insert or update (same name, target, source and identifier) one annotation. */
export async function upsertAnnotation(db: Db, tenantId: string, a: AnnotationInput): Promise<any> {
  validateTarget(a);
  const row = await one(db, `INSERT INTO annotation (tenant_id, agent_id, target_type, trace_id, span_id, session_id, name, label, score, explanation, source, identifier, author, evaluator_id, external_source, metadata)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
      ON CONFLICT (tenant_id, name, target_key, source, identifier) DO UPDATE SET
        label = EXCLUDED.label, score = EXCLUDED.score, explanation = EXCLUDED.explanation, author = EXCLUDED.author,
        agent_id = coalesce(EXCLUDED.agent_id, annotation.agent_id), metadata = EXCLUDED.metadata, evaluator_id = EXCLUDED.evaluator_id
      RETURNING *`,
    [tenantId, a.agent_id ?? null, a.target_type, a.target_type === 'session' ? null : a.trace_id ?? null, a.target_type === 'span' ? a.span_id : null,
      a.target_type === 'session' ? a.session_id : null, a.name, a.label ?? null, a.score ?? null, a.explanation ?? null, a.source, a.identifier ?? '',
      a.author ?? null, a.evaluator_id ?? null, a.external_source ?? null, a.metadata ?? {}]);
  return row;
}

/** Agent of each trace, from the runs table (root run first). */
export async function agentsForTraces(tenantId: string, traceIds: string[]): Promise<Map<string, string>> {
  if (!traceIds.length || !telemetry().available()) return new Map();
  const rows = await telemetry().query<any>(`SELECT trace_id, argMin(agent_id, delegation_depth) AS owner FROM runs WHERE tenant_id = {tenant_id:UUID} AND has({trace_ids:Array(String)}, trace_id) GROUP BY trace_id`,
    { tenant_id: tenantId, trace_ids: traceIds });
  return new Map(rows.map((r) => [r.trace_id, r.owner]));
}

// ---------------------------------------------------------------------------------------------
// Evaluators

export interface EvaluatorRow {
  evaluator_id: string; name: string; kind: 'builtin' | 'llm_judge'; template: string; target: 'trace' | 'session';
  agent_ids: string[]; min_risk_tier: number | null; only_errors: boolean; sample_rate: number; delay_seconds: number;
  params: Record<string, any>; rubric: string | null; judge_key_id: string | null; judge_model: string | null; pass_threshold: number;
  watermark: string | Date | null;
}

/** Score one input with an evaluator. Returns the result and the judge tokens spent. */
export async function evaluate(db: Db, tenantId: string, ev: Pick<EvaluatorRow, 'kind' | 'template' | 'params' | 'rubric' | 'judge_key_id' | 'judge_model'>, x: EvalInput): Promise<{ result: EvalResult; tokens: number }> {
  if (ev.kind === 'builtin') {
    const t = BUILTINS[ev.template];
    if (!t) throw badRequest(`Unknown built-in evaluator ${ev.template}`);
    return { result: t.run(x, ev.params ?? {}), tokens: 0 };
  }
  const t = JUDGES[ev.template];
  if (!t) throw badRequest(`Unknown judge template ${ev.template}`);
  if (!ev.judge_key_id || !ev.judge_model) throw badRequest('An LLM judge needs a model API key and a model');
  const p = judgePrompt(t, x, ev.rubric);
  const reply = await runJudge(db, tenantId, { ...p, model: ev.judge_model, keyId: ev.judge_key_id });
  return { result: parseJudgeReply(t, reply.text), tokens: reply.tokens };
}

export function needsContent(ev: Pick<EvaluatorRow, 'kind' | 'template'>): boolean {
  return ev.kind === 'llm_judge' || !!BUILTINS[ev.template]?.needsContent;
}

const chTs = (d: Date) => d.toISOString().replace('T', ' ').replace('Z', '');
const PER_TICK = 50;           // evaluations per evaluator per run (judge calls cost money)
const CANDIDATES = 2000;       // runs read per tick

async function scopedAgentIds(db: Db, ev: EvaluatorRow): Promise<string[] | null> {
  if (!ev.agent_ids?.length && !ev.min_risk_tier) return null;
  const params: unknown[] = [];
  const where: string[] = [];
  if (ev.agent_ids?.length) where.push(`agent_id = ANY($${params.push(ev.agent_ids)}::uuid[])`);
  if (ev.min_risk_tier) where.push(`risk_tier <= $${params.push(ev.min_risk_tier)}`);
  return (await many(db, `SELECT agent_id FROM agent WHERE ${where.join(' AND ')}`, params)).map((r) => r.agent_id);
}

/**
 * Live scoring (online evaluation): score traces or sessions that finished since the evaluator's
 * watermark and have been quiet for its delay. Sampling is deterministic per trace or session.
 * Results are stored as annotations (source evaluator), so re-running updates in place.
 */
export async function runEvaluator(db: Db, tenantId: string, ev: EvaluatorRow, now = new Date()): Promise<{ examined: number; evaluated: number; skipped: number; failed: number; tokens: number; watermark: string }> {
  const cutoff = new Date(now.getTime() - ev.delay_seconds * 1000);
  const from = ev.watermark ? new Date(ev.watermark) : new Date(cutoff.getTime() - 3600_000);
  const stats = { examined: 0, evaluated: 0, skipped: 0, failed: 0, tokens: 0, watermark: cutoff.toISOString() };
  if (!telemetry().available() || from >= cutoff) return stats;
  const ids = await scopedAgentIds(db, ev);
  if (ids && ids.length === 0) return stats;
  const agentFilter = ids === null ? '' : ' AND has({agent_ids:Array(UUID)}, agent_id)';
  const params = { tenant_id: tenantId, from: chTs(from), cutoff: chTs(cutoff), agent_ids: ids ?? [], lim: CANDIDATES };
  let lastError: string | null = null;
  const record = async (key: string, agentId: string, target: Pick<AnnotationInput, 'target_type' | 'trace_id' | 'session_id'>, x: EvalInput) => {
    try {
      const { result, tokens } = await evaluate(db, tenantId, ev, x);
      stats.tokens += tokens;
      await db.query('SAVEPOINT ev');
      try {
        await upsertAnnotation(db, tenantId, {
          ...target, agent_id: agentId, name: ev.name, label: result.label, score: result.score, explanation: result.explanation, source: 'evaluator',
          identifier: ev.evaluator_id, author: ev.name, evaluator_id: ev.evaluator_id, metadata: { template: ev.template, passed: result.score >= ev.pass_threshold, judge_tokens: tokens }
        });
        await db.query('RELEASE SAVEPOINT ev');
      } catch (e) { await db.query('ROLLBACK TO SAVEPOINT ev'); throw e; }
      stats.evaluated++;
    } catch (e: any) {
      stats.failed++;
      lastError = `${key}: ${String(e?.message ?? e).slice(0, 300)}`;
    }
  };

  if (ev.target === 'trace') {
    const runs = await telemetry().query<any>(`SELECT trace_id, agent_id, end_ts, status, error_type, duration_ms, tool_calls
      FROM runs FINAL WHERE tenant_id = {tenant_id:UUID} AND end_ts > {from:DateTime64(3)} AND end_ts <= {cutoff:DateTime64(3)} AND parent_agent_id = ''${ev.only_errors ? ` AND status = 'error'` : ''}${agentFilter}
      ORDER BY end_ts LIMIT {lim:UInt32}`, params);
    const picked: any[] = [];
    let last: string | null = null;
    for (const r of runs) {
      if (picked.length >= PER_TICK) break;
      stats.examined++;
      last = r.end_ts;
      if (sampled(`${ev.evaluator_id}:${r.trace_id}`, ev.sample_rate)) picked.push(r);
    }
    const content = picked.length && needsContent(ev) ? await telemetry().query<any>(`SELECT trace_id, argMinIf(content_in, start_ts, content_in != '') AS first_in, argMaxIf(content_out, start_ts, content_out != '') AS last_out
      FROM spans WHERE tenant_id = {tenant_id:UUID} AND has({trace_ids:Array(String)}, trace_id) AND content_expires > now() GROUP BY trace_id`, { tenant_id: tenantId, trace_ids: picked.map((p) => p.trace_id) }) : [];
    const byTrace = new Map(content.map((c) => [c.trace_id, c]));
    for (const r of picked) {
      const c = byTrace.get(r.trace_id);
      if (needsContent(ev) && !c?.first_in && !c?.last_out) { stats.skipped++; continue; }
      await record(r.trace_id, r.agent_id, { target_type: 'trace', trace_id: r.trace_id }, {
        input: contentText(c?.first_in, 'input'), output: contentText(c?.last_out, 'output'), status: r.status, error_type: r.error_type, duration_ms: Number(r.duration_ms), tool_calls: Number(r.tool_calls)
      });
    }
    // Move on past everything examined; when the window was read to the end, up to the cutoff.
    if (stats.examined === runs.length && runs.length < CANDIDATES) stats.watermark = cutoff.toISOString();
    else if (last) stats.watermark = new Date(`${String(last).replace(' ', 'T')}Z`).toISOString();
  } else {
    const sessions = await telemetry().query<any>(`SELECT agent_id, session_id, max(last_ts) AS ended_at FROM sessions WHERE tenant_id = {tenant_id:UUID}${agentFilter}
      GROUP BY agent_id, session_id HAVING ended_at > {from:DateTime64(3)} AND ended_at <= {cutoff:DateTime64(3)} ORDER BY ended_at LIMIT {lim:UInt32}`, params);
    const picked: any[] = [];
    let last: string | null = null;
    for (const s of sessions) {
      if (picked.length >= PER_TICK) break;
      stats.examined++;
      last = s.ended_at;
      if (sampled(`${ev.evaluator_id}:${s.session_id}`, ev.sample_rate)) picked.push(s);
    }
    for (const s of picked) {
      const turns = await telemetry().query<any>(`SELECT run_id, status, start_ts FROM runs FINAL WHERE tenant_id = {tenant_id:UUID} AND session_id = {session_id:String} AND agent_id = {agent_id:UUID} AND parent_agent_id = '' ORDER BY start_ts LIMIT 200`,
        { tenant_id: tenantId, session_id: s.session_id, agent_id: s.agent_id });
      const content = needsContent(ev) ? await telemetry().query<any>(`SELECT run_id, argMinIf(content_in, start_ts, content_in != '') AS first_in, argMaxIf(content_out, start_ts, content_out != '') AS last_out
        FROM spans WHERE tenant_id = {tenant_id:UUID} AND session_id = {session_id:String} AND agent_id = {agent_id:UUID} AND content_expires > now() GROUP BY run_id`, { tenant_id: tenantId, session_id: s.session_id, agent_id: s.agent_id }) : [];
      const byRun = new Map(content.map((c) => [c.run_id, c]));
      if (needsContent(ev) && byRun.size === 0) { stats.skipped++; continue; }
      const t = turns.map((r) => ({ input: contentText(byRun.get(r.run_id)?.first_in, 'input'), output: contentText(byRun.get(r.run_id)?.last_out, 'output'), status: r.status }));
      await record(s.session_id, s.agent_id, { target_type: 'session', session_id: s.session_id }, { input: t[0]?.input ?? '', output: t.at(-1)?.output ?? '', turns: t });
    }
    if (stats.examined === sessions.length && sessions.length < CANDIDATES) stats.watermark = cutoff.toISOString();
    else if (last) stats.watermark = new Date(`${String(last).replace(' ', 'T')}Z`).toISOString();
  }
  await db.query(`UPDATE evaluator SET watermark = $2, last_run_at = now(), last_error = $3, evaluated = evaluated + $4, failed = failed + $5, judge_tokens = judge_tokens + $6 WHERE evaluator_id = $1`,
    [ev.evaluator_id, stats.watermark, lastError, stats.evaluated, stats.failed, stats.tokens]);
  return stats;
}

/** Imported evaluation results (TEL-09), e.g. from a customer's own Arize Phoenix. */
export type ImportedAnnotation = ExternalEvaluation;

export async function importAnnotations(db: Db, tenantId: string, source: string, records: ImportedAnnotation[], defaultAgentId?: string | null): Promise<{ written: number; unmatched: number; skipped: number }> {
  const owners = await agentsForTraces(tenantId, [...new Set(records.map((r) => r.trace_id))]);
  let written = 0, unmatched = 0, skipped = 0;
  for (const r of records) {
    const name = r.name.toLowerCase().replace(/[^a-z0-9_.-]+/g, '_').replace(/^[^a-z0-9]+/, '').slice(0, 63);
    if (!name || !/^[0-9a-f]{32}$/.test(r.trace_id) || (r.span_id && !/^[0-9a-f]{16}$/.test(r.span_id)) || ((r.label ?? null) === null && (r.score ?? null) === null && !r.explanation)) { skipped++; continue; }
    const agentId = owners.get(r.trace_id) ?? defaultAgentId ?? null;
    if (!agentId) unmatched++;
    await upsertAnnotation(db, tenantId, {
      agent_id: agentId, target_type: r.span_id ? 'span' : 'trace', trace_id: r.trace_id, span_id: r.span_id ?? null, name,
      label: r.label ? String(r.label).slice(0, 120) : null, score: typeof r.score === 'number' && Number.isFinite(r.score) ? r.score : null,
      explanation: r.explanation ? String(r.explanation).slice(0, 8000) : null, source: 'import', identifier: `${source}:${r.external_id}`,
      author: source, external_source: source, metadata: { ...(r.metadata ?? {}), annotator_kind: r.annotator_kind ?? null, external_created_at: r.created_at ?? null }
    });
    written++;
  }
  return { written, unmatched, skipped };
}
