import type { Db } from '../../db/pool.js';
import { one, many } from '../../db/pool.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import type { Principal } from '../../auth/rbac.js';
import { hasRole } from '../../auth/rbac.js';
import { audit, type Actor } from '../../services/audit.js';
import { emit } from '../../services/outbox.js';
import { enqueue } from '../../services/jobs.js';
import { notify } from '../../services/notifications.js';
import { requestApproval, onApprovalDecided } from '../../services/approvals.js';
import { fgaClient } from '../../services/fga.js';
import { refreshGateways } from '../../services/policy-engine.js';
import { buildBundle } from '../governance/bundles.js';
import { getAgent, transitionAgent, updateAgent } from '../registry/service.js';
import { actThroughConnector } from '../integrations/service.js';
import { adapterFor } from '../integrations/adapters/catalogue.js';
import { telemetry } from '../../services/clickhouse.js';
import { isoDate, addDays } from '../../lib/time.js';

export const ACTION_TYPES = ['pause', 'resume', 'restrict', 'revoke_identity', 'retire', 'kill', 'policy_change', 'model_route', 'remove_permissions', 'itsm_ticket', 'manual', 'experiment'] as const;
/** FR-CHG-04: pause, revoke and retire need the owner or a governance lead. */
const DESTRUCTIVE = new Set(['pause', 'restrict', 'revoke_identity', 'retire', 'remove_permissions', 'model_route']);
const EXECUTOR: Record<string, string> = {
  pause: 'platform', resume: 'platform', restrict: 'platform', revoke_identity: 'platform', retire: 'platform', kill: 'gateway',
  policy_change: 'policy', model_route: 'gateway', remove_permissions: 'platform', itsm_ticket: 'itsm', manual: 'manual', experiment: 'gateway'
};

export interface ActionInput { agent_id?: string | null; rec_id?: string | null; action_type: (typeof ACTION_TYPES)[number]; title: string; params?: Record<string, unknown>; reason?: string }

export async function getAction(db: Db, id: string) {
  const a = await one(db, `SELECT c.*, ag.name AS agent_name FROM change_action c LEFT JOIN agent ag ON ag.agent_id = c.agent_id WHERE c.action_id = $1`, [id]);
  if (!a) throw notFound('Change action');
  a.verifications = await many(db, `SELECT * FROM verification WHERE action_id = $1 ORDER BY window_days`, [id]);
  return a;
}

export async function createAction(db: Db, tenantId: string, input: ActionInput, p: Principal): Promise<any> {
  if (input.action_type === 'kill') throw badRequest('Use the kill switch endpoint for kill actions');
  if (input.action_type !== 'manual' && input.action_type !== 'itsm_ticket' && !input.agent_id) throw badRequest('agent_id is required for this action');
  const destructive = DESTRUCTIVE.has(input.action_type);
  const a = await one(db, `INSERT INTO change_action (tenant_id, rec_id, agent_id, title, action_type, executor, params, destructive, state, requested_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'proposed',$9) RETURNING *`, [tenantId, input.rec_id ?? null, input.agent_id ?? null, input.title, input.action_type, EXECUTOR[input.action_type],
    { ...(input.params ?? {}), reason: input.reason ?? null }, destructive, p.id]);
  await audit(db, tenantId, { type: 'user', id: p.id, name: p.name }, { action: 'change_action.created', subjectType: 'change_action', subjectId: a.action_id, payload: { action_type: input.action_type, agent_id: input.agent_id } });
  if (destructive) {
    const agent = await getAgent(db, input.agent_id!);
    const owner = agent.owner_id ? await one(db, `SELECT user_id FROM app_user WHERE person_id = $1 AND status = 'active'`, [agent.owner_id]) : null;
    const req = await requestApproval(db, tenantId, {
      subjectType: 'change_action', subjectId: a.action_id, agentId: agent.agent_id, title: `${input.title} (${agent.name})`, mode: 'parallel',
      steps: [{ userId: owner?.user_id, role: 'governance_lead', dueHours: 72 }], requestedBy: p.id,
      context: { summary: input.reason ?? input.title, action_type: input.action_type, params: input.params ?? {} }
    });
    await db.query(`UPDATE change_action SET state = 'pending_approval', approval_request_id = $2 WHERE action_id = $1`, [a.action_id, req.request_id]);
  } else {
    await db.query(`UPDATE change_action SET state = 'approved' WHERE action_id = $1`, [a.action_id]);
    await enqueue(db, tenantId, 'action.execute', { action_id: a.action_id });
  }
  if (input.rec_id) await db.query(`UPDATE recommendation SET status = 'in_progress' WHERE rec_id = $1`, [input.rec_id]);
  return getAction(db, a.action_id);
}

onApprovalDecided('change_action', async (db, tenantId, req, actor) => {
  const approved = req.status === 'approved';
  const a = await one(db, `UPDATE change_action SET state = $2, approver_id = $3 WHERE action_id = $1 AND state = 'pending_approval' RETURNING rec_id`, [req.subject_id, approved ? 'approved' : 'rejected', actor.id]);
  if (approved) await enqueue(db, tenantId, 'action.execute', { action_id: req.subject_id });
  else if (a?.rec_id) await db.query(`UPDATE recommendation SET status = 'open' WHERE rec_id = $1 AND status = 'in_progress'`, [a.rec_id]);
});

async function baseline(db: Db, tenantId: string, agentId: string | null, days = 30) {
  if (!agentId) return null;
  const v = await one(db, `SELECT coalesce(sum(net_value), 0) AS nv, coalesce(sum(volume), 0) AS vol FROM value_snapshot WHERE agent_id = $1 AND period_date > now() - make_interval(days => $2)`, [agentId, days]);
  const [q] = telemetry().available() ? await telemetry().query<any>(`SELECT sum(quality_sum) / nullIf(sum(quality_n), 0) AS q, sum(errors) / nullIf(sum(runs), 0) AS err FROM agent_hourly WHERE tenant_id = {tenant_id:UUID} AND agent_id = {agent_id:UUID} AND hour >= now() - toIntervalDay({d:UInt32})`, { tenant_id: tenantId, agent_id: agentId, d: days }) : [];
  return { net_value: Number(v?.nv ?? 0), volume: Number(v?.vol ?? 0), quality: q?.q == null ? null : Number(q.q), error_rate: q?.err == null ? null : Number(q.err), days };
}

async function pushGateway(db: Db, tenantId: string) {
  await buildBundle(db, tenantId);
  // Schedule an async bundle refresh job too so gateways refresh after the current transaction commits.
  await enqueue(db, tenantId, 'policy.bundle_build', {}, { dedupeKey: `bundle:${tenantId}` });
  return true;
}

async function platformAct(db: Db, tenantId: string, agentId: string, actionType: string, title: string, description: string, params: Record<string, unknown>) {
  const links = await many(db, `SELECT pl.*, c.kind, c.act_enabled FROM platform_link pl JOIN connector c ON c.connector_id = pl.connector_id WHERE pl.agent_id = $1 AND c.enabled`, [agentId]);
  const agent = await getAgent(db, agentId);
  const results: any[] = [];
  for (const l of links) {
    if (!adapterFor(l.kind)?.act) continue;
    if (!l.act_enabled) { results.push({ connector: l.kind, skipped: 'act scope not enabled' }); continue; }
    try {
      results.push({ connector: l.kind, ...(await actThroughConnector(db, tenantId, l.connector_id, { action_type: actionType, agent: { agent_id: agentId, name: agent.name, platform_agent_id: l.platform_agent_id, identity_id: l.identity_id ?? undefined }, title, description, params })) });
    } catch (e: any) { results.push({ connector: l.kind, error: e.message }); }
  }
  return results;
}

/** Execute an approved action (FR-CHG-03). Runs in the worker with retries. */
export async function executeAction(db: Db, tenantId: string, actionId: string): Promise<any> {
  const a = await getAction(db, actionId);
  if (!['approved', 'executing'].includes(a.state)) return a;
  await db.query(`UPDATE change_action SET state = 'executing', baseline_snapshot = coalesce(baseline_snapshot, $2) WHERE action_id = $1`, [actionId, await baseline(db, tenantId, a.agent_id)]);
  const system: Actor = { type: 'system', id: `change-action:${actionId}` };
  const reason = (a.params?.reason as string) || a.title;
  let result: any = {};
  let externalRef: string | null = null;
  const transition = async (to: string) => {
    const ag = await getAgent(db, a.agent_id);
    if (ag.lifecycle_state === to) return;
    await transitionAgent(db, tenantId, a.agent_id, { to: to as any, reason, actor: system, actorRoles: ['governance_lead'] });
  };
  switch (a.action_type) {
    case 'pause': case 'restrict': case 'resume': {
      await transition(a.action_type === 'pause' ? 'Paused' : a.action_type === 'restrict' ? 'Restricted' : 'Active');
      result.platform = await platformAct(db, tenantId, a.agent_id, a.action_type, a.title, reason, a.params);
      result.gateway_refreshed = await pushGateway(db, tenantId);
      break;
    }
    case 'retire': {
      await transition('Retiring');
      await db.query(`UPDATE agent_key SET revoked_at = now() WHERE agent_id = $1 AND revoked_at IS NULL`, [a.agent_id]);
      result.platform = await platformAct(db, tenantId, a.agent_id, 'retire', a.title, reason, a.params);
      result.gateway_refreshed = await pushGateway(db, tenantId);
      break;
    }
    case 'revoke_identity': case 'kill': {
      await db.query(`UPDATE agent_key SET revoked_at = now() WHERE agent_id = $1 AND revoked_at IS NULL`, [a.agent_id]);
      if (a.action_type === 'revoke_identity') {
        await db.query(`UPDATE agent_identity SET status = 'revoked', status_reason = $2, status_changed_at = now(), status_changed_by = $3 WHERE agent_id = $1 AND status <> 'revoked'`, [a.agent_id, reason, system.id]);
      }
      result.platform = await platformAct(db, tenantId, a.agent_id, a.action_type, a.title, reason, a.params);
      result.gateway_refreshed = await pushGateway(db, tenantId);
      break;
    }
    case 'remove_permissions': {
      const ag = await getAgent(db, a.agent_id);
      const remove = new Set((a.params.tools as string[]) ?? []);
      await updateAgent(db, tenantId, a.agent_id, { tools: (ag.tools as string[]).filter((t) => !remove.has(t)) }, system);
      const toolObjs = [...remove].map((t) => `tool:${t}`);
      await db.query(`DELETE FROM access_tuple WHERE (subject = $1 OR subject = $2) AND relation = 'can_invoke' AND object = ANY($3::text[])`, [`agent:${ag.slug}`, `agent:${ag.agent_id}`, toolObjs]);
      const fga = fgaClient();
      if (fga.configured() && toolObjs.length) {
        const deletes = toolObjs.flatMap((object) => [
          { user: `agent:${ag.slug}`, relation: 'can_invoke', object },
          { user: `agent:${ag.agent_id}`, relation: 'can_invoke', object }
        ]);
        await fga.write([], deletes);
      }
      result.removed = [...remove];
      result.gateway_refreshed = await pushGateway(db, tenantId);
      break;
    }
    case 'model_route': {
      if (!a.params.model) throw badRequest('model_route needs params.model');
      await updateAgent(db, tenantId, a.agent_id, { fallback_model: String(a.params.model), ...(a.params.primary ? { models: [String(a.params.model)] } : {}) }, system);
      result.gateway_refreshed = await pushGateway(db, tenantId);
      break;
    }
    case 'experiment': {
      const e = await one(db, `INSERT INTO experiment (tenant_id, agent_id, name, variants, guard, status, started_at, created_by) VALUES ($1,$2,$3,$4,$5,'running',now(),$6) RETURNING experiment_id`,
        [tenantId, a.agent_id, a.title, JSON.stringify(a.params.variants ?? []), a.params.guard ?? {}, a.requested_by]);
      result.experiment_id = e.experiment_id; externalRef = e.experiment_id;
      result.gateway_refreshed = await pushGateway(db, tenantId);
      break;
    }
    case 'itsm_ticket': case 'policy_change': {
      const itsm = await one(db, `SELECT connector_id, kind FROM connector WHERE kind IN ('servicenow','jira') AND enabled AND act_enabled ORDER BY kind = 'servicenow' DESC LIMIT 1`);
      if (!itsm) {
        // No ITSM act scope: fall back to a manual task in the inbox.
        await notify(db, tenantId, { kind: 'change', title: a.title, body: reason, role: a.action_type === 'policy_change' ? 'governance_lead' : 'platform_engineer', link: `/changes/${actionId}`, subjectType: 'change_action', subjectId: actionId });
        result.manual = true;
      } else {
        const out = await actThroughConnector(db, tenantId, itsm.connector_id, { action_type: 'itsm_ticket', agent: { agent_id: a.agent_id, name: a.agent_name ?? '' }, title: a.title,
          description: `${reason}\n\nRaised by the AI agent control tower. Action ${actionId}.`, params: a.params });
        externalRef = out.external_ref ?? null; result.ticket = out;
      }
      break;
    }
    case 'manual': {
      await notify(db, tenantId, { kind: 'change', title: a.title, body: reason, role: 'agent_owner', link: `/changes/${actionId}`, subjectType: 'change_action', subjectId: actionId });
      result.manual = true;
      break;
    }
  }
  const awaitingExternal = result.manual || (a.action_type === 'itsm_ticket' && externalRef);
  const failedPlatform = (result.platform ?? []).filter((r: any) => r.error);
  await db.query(`UPDATE change_action SET state = $2, executed_at = CASE WHEN $2 = 'executed' THEN now() ELSE executed_at END, result = coalesce(result, '{}'::jsonb) || $3::jsonb, external_ref = coalesce($4, external_ref),
      external_status = $5, error = $6 WHERE action_id = $1`, [actionId, awaitingExternal ? 'executing' : 'executed', result, externalRef, awaitingExternal ? 'open' : 'done',
    failedPlatform.length ? failedPlatform.map((f: any) => `${f.connector}: ${f.error}`).join('; ') : null]);
  if (!awaitingExternal) await afterExecuted(db, tenantId, actionId);
  await audit(db, tenantId, system, { action: 'change_action.executed', subjectType: 'change_action', subjectId: actionId, payload: result });
  return getAction(db, actionId);
}

/** Schedule verification at 14 and 30 days (FR-CHG-05). */
export async function afterExecuted(db: Db, tenantId: string, actionId: string) {
  await db.query(`UPDATE change_action SET state = 'executed', executed_at = coalesce(executed_at, now()) WHERE action_id = $1`, [actionId]);
  const a = await getAction(db, actionId);
  await emit(db, tenantId, 'action.executed', `actions/${actionId}`, { action_id: actionId, agent_id: a.agent_id, action_type: a.action_type });
  if (a.agent_id && !['kill', 'retire', 'revoke_identity'].includes(a.action_type)) {
    for (const days of [14, 30]) {
      const due = addDays(new Date(a.executed_at ?? Date.now()), days);
      await db.query(`INSERT INTO verification (tenant_id, action_id, window_days, due_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [tenantId, actionId, days, due]);
      await enqueue(db, tenantId, 'action.verify', { action_id: actionId, window_days: days }, { runAt: due, dedupeKey: `verify:${actionId}:${days}` });
    }
  }
  if (a.rec_id) await db.query(`UPDATE recommendation SET status = 'done' WHERE rec_id = $1`, [a.rec_id]);
}

/** Pure comparison: equal windows before and after, normalised for volume. */
export function compareWindows(before: { value: number; volume: number }, after: { value: number; volume: number }) {
  if (before.volume <= 0 || after.volume <= 0) {
    const delta = after.value - before.value;
    return { normalised_delta: Math.round(delta * 100) / 100, verdict: (before.value === 0 && after.value === 0 ? 'insufficient_data' : delta > 0 ? 'confirmed' : delta < -Math.abs(before.value) * 0.05 ? 'regressed' : 'no_effect') as string };
  }
  const perUnitBefore = before.value / before.volume;
  const perUnitAfter = after.value / after.volume;
  const delta = (perUnitAfter - perUnitBefore) * after.volume;
  const rel = Math.abs(before.value) > 0 ? delta / Math.abs(before.value) : delta > 0 ? 1 : delta < 0 ? -1 : 0;
  return { normalised_delta: Math.round(delta * 100) / 100, verdict: rel > 0.02 ? 'confirmed' : rel < -0.05 ? 'regressed' : 'no_effect' };
}

export async function verifyAction(db: Db, tenantId: string, actionId: string, windowDays: number) {
  const a = await getAction(db, actionId);
  if (!a.executed_at || !a.agent_id) return null;
  const exec = isoDate(new Date(a.executed_at));
  const w = async (from: string, to: string) => one(db, `SELECT coalesce(sum(net_value), 0) AS v, coalesce(sum(volume), 0) AS vol, count(*)::int AS days FROM value_snapshot WHERE agent_id = $1 AND period_date >= $2 AND period_date < $3`, [a.agent_id, from, to]);
  const before = await w(isoDate(addDays(new Date(exec), -windowDays)), exec);
  const after = await w(exec, isoDate(addDays(new Date(exec), windowDays)));
  const cmp = before.days === 0 && after.days === 0 ? { normalised_delta: 0, verdict: 'insufficient_data' } : compareWindows({ value: Number(before.v), volume: Number(before.vol) }, { value: Number(after.v), volume: Number(after.vol) });
  const q = async (from: string, to: string) => telemetry().available() ? (await telemetry().query<any>(`SELECT sum(quality_sum) / nullIf(sum(quality_n), 0) AS q, sum(errors) / nullIf(sum(runs), 0) AS err FROM agent_hourly
      WHERE tenant_id = {tenant_id:UUID} AND agent_id = {agent_id:UUID} AND hour >= toDateTime({from:String}) AND hour < toDateTime({to:String})`, { tenant_id: tenantId, agent_id: a.agent_id, from, to }))[0] ?? null : null;
  const qb = await q(`${isoDate(addDays(new Date(exec), -windowDays))} 00:00:00`, `${exec} 00:00:00`);
  const qa = await q(`${exec} 00:00:00`, `${isoDate(addDays(new Date(exec), windowDays))} 00:00:00`);
  let verdict = cmp.verdict;
  if (verdict === 'confirmed' && qb?.q && qa?.q && Number(qa.q) < Number(qb.q) * 0.95) verdict = 'regressed';
  await db.query(`INSERT INTO verification (tenant_id, action_id, window_days, due_at, before_value, after_value, before_volume, after_volume, before_quality, after_quality, normalised_delta, verdict, computed_at)
    VALUES ($1,$2,$3,now(),$4,$5,$6,$7,$8,$9,$10,$11,now())
    ON CONFLICT (action_id, window_days) DO UPDATE SET before_value = EXCLUDED.before_value, after_value = EXCLUDED.after_value, before_volume = EXCLUDED.before_volume, after_volume = EXCLUDED.after_volume,
      before_quality = EXCLUDED.before_quality, after_quality = EXCLUDED.after_quality, normalised_delta = EXCLUDED.normalised_delta, verdict = EXCLUDED.verdict, computed_at = now()`,
    [tenantId, actionId, windowDays, Number(before.v), Number(after.v), Number(before.vol), Number(after.vol), qb, qa, cmp.normalised_delta, verdict]);
  if (windowDays >= 30 || verdict === 'regressed') {
    await db.query(`UPDATE change_action SET state = 'verified' WHERE action_id = $1 AND state = 'executed'`, [actionId]);
    await emit(db, tenantId, 'action.verified', `actions/${actionId}`, { action_id: actionId, window_days: windowDays, verdict, normalised_delta: cmp.normalised_delta });
  }
  return { action_id: actionId, window_days: windowDays, ...cmp, verdict, before, after };
}

/**
 * Kill switch (section 7.6, acceptance test "Kill switch"): security roles act without approval.
 * The agent is paused, keys revoked, the gateway bundle rebuilt and pushed (denies within the
 * poll interval even if the push fails), platform and identity disabled through connectors, and an incident opened.
 */
export async function killSwitch(db: Db, tenantId: string, agentId: string, p: Principal, confirmName: string, reason: string) {
  if (!hasRole(p, 'security_analyst', 'tenant_admin')) throw forbidden('Only security analysts and tenant admins can use the kill switch');
  const agent = await getAgent(db, agentId);
  if (confirmName.trim() !== agent.name.trim()) throw badRequest('Type the agent name exactly to confirm');
  if (reason.trim().length < 5) throw badRequest('A reason is required');
  const actor: Actor = { type: 'user', id: p.id, name: p.name };
  if (['Active', 'Restricted', 'Approved'].includes(agent.lifecycle_state)) {
    await transitionAgent(db, tenantId, agentId, { event: 'kill_switch', reason, actor, actorRoles: p.roles.map((r) => r.role) });
  } else if (agent.lifecycle_state !== 'Paused') {
    throw conflict(`Kill switch applies to Approved, Active or Restricted agents; this agent is ${agent.lifecycle_state}`);
  }
  await db.query(`UPDATE agent_key SET revoked_at = now() WHERE agent_id = $1 AND revoked_at IS NULL`, [agentId]);
  const bundle = await buildBundle(db, tenantId);
  const action = await one(db, `INSERT INTO change_action (tenant_id, agent_id, title, action_type, executor, params, destructive, state, requested_by, approver_id, executed_at, result)
    VALUES ($1,$2,$3,'kill','gateway',$4,true,'approved',$5,$5,now(),$6) RETURNING action_id`, [tenantId, agentId, `Kill switch: ${agent.name}`, { reason }, p.id, { bundle_revision: bundle.revision }]);
  const incident = await one(db, `INSERT INTO incident (tenant_id, agent_id, kind, severity, summary, steps, opened_by, contained_at) VALUES ($1,$2,'kill_switch','high',$3,$4,$5,now()) RETURNING incident_id`,
    [tenantId, agentId, reason, JSON.stringify([{ at: new Date().toISOString(), step: 'kill switch', by: p.name, bundle_revision: bundle.revision }]), p.id]);
  await audit(db, tenantId, actor, { action: 'agent.kill_switch', subjectType: 'agent', subjectId: agentId, payload: { reason, incident_id: incident.incident_id, bundle_revision: bundle.revision } });
  // Platform disable and identity revocation run in the worker with retries; the gateway push is attempted now.
  await enqueue(db, tenantId, 'action.execute', { action_id: action.action_id }, { maxAttempts: 10 });
  await notify(db, tenantId, { kind: 'system', title: `Kill switch used on ${agent.name}`, body: reason, severity: 'critical', role: 'governance_lead', link: `/agents/${agentId}`, subjectType: 'incident', subjectId: incident.incident_id });
  return { agent_id: agentId, state: 'Paused', action_id: action.action_id, incident_id: incident.incident_id, bundle_revision: bundle.revision };
}

/** Experiment guard (FR-CHG-06): stop automatically when any candidate breaks the quality or error guard. */
export async function checkExperiments(db: Db, tenantId: string) {
  if (!telemetry().available()) return [];
  const running = await many(db, `SELECT * FROM experiment WHERE status = 'running'`);
  const out = [];
  for (const e of running) {
    const rows = await telemetry().query<any>(`SELECT variant, count() AS runs, countIf(status = 'error') / count() AS err, avgIf(quality_score, quality_score IS NOT NULL) AS q, avg(cost) AS cost
      FROM runs FINAL WHERE tenant_id = {tenant_id:UUID} AND agent_id = {agent_id:UUID} AND experiment_key = {key:String} AND start_ts >= toDateTime64({since:String}, 3) GROUP BY variant`,
      { tenant_id: tenantId, agent_id: e.agent_id, key: e.experiment_id, since: new Date(e.started_at).toISOString().slice(0, 19).replace('T', ' ') });
    const control = rows.find((r) => r.variant === 'control');
    const cands = rows.filter((r) => r.variant !== 'control');
    const g = e.guard ?? {};
    let stop: string | null = null;
    for (const cand of cands) {
      if (Number(cand.runs) < 50) continue;
      if (g.max_error_rate != null && Number(cand.err) > Number(g.max_error_rate)) {
        stop = `${cand.variant}: error rate ${(Number(cand.err) * 100).toFixed(1)} % above guard`;
        break;
      }
      const ratio = control?.q && cand?.q ? Number(cand.q) / Number(control.q) : null;
      if (g.min_quality_ratio != null && ratio != null && ratio < Number(g.min_quality_ratio)) {
        stop = `${cand.variant}: quality ${Math.round(ratio * 100)} % of control, below guard`;
        break;
      }
      if (g.min_quality != null && cand.q != null && Number(cand.q) < Number(g.min_quality)) {
        stop = `${cand.variant}: quality ${Number(cand.q).toFixed(2)} below ${g.min_quality}`;
        break;
      }
    }
    const result = { variants: rows.map((r) => ({ variant: r.variant, runs: Number(r.runs), error_rate: Number(r.err), quality: r.q == null ? null : Number(r.q), cost_per_run: Number(r.cost) })) };
    if (stop) {
      await db.query(`UPDATE experiment SET status = 'stopped', stop_reason = $2, ended_at = now(), result = $3 WHERE experiment_id = $1`, [e.experiment_id, stop, result]);
      await pushGateway(db, tenantId);
      await notify(db, tenantId, { kind: 'change', title: `Experiment "${e.name}" stopped`, body: stop, severity: 'high', role: 'agent_owner', link: `/agents/${e.agent_id}?tab=changes` });
    } else await db.query(`UPDATE experiment SET result = $2 WHERE experiment_id = $1`, [e.experiment_id, result]);
    out.push({ experiment_id: e.experiment_id, stopped: !!stop, reason: stop });
  }
  return out;
}

export { refreshGateways };
