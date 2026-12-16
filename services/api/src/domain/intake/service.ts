import type { Db } from '../../db/pool.js';
import { one, many } from '../../db/pool.js';
import { badRequest, conflict, notFound, guardFailed } from '../../lib/errors.js';
import { audit, type Actor } from '../../services/audit.js';
import { notify } from '../../services/notifications.js';
import { queueApprovalCard, queueIntakeUpdate } from '../chat/queue.js';
import { classify, signalsFromAnswers } from '../governance/risk.js';
import { completeness, laneFor, monitorChecklist, nextStage, reviewersFor, slaDue, type Stage } from './lanes.js';
import { parseDelegationRules, parseMemberAnswers, templateFor } from './templates.js';
import { listMembers, setMembers } from '../registry/members.js';
import { createAgent, getAgent, transitionAgent, updateAgent, type AgentInput } from '../registry/service.js';

export type Channel = 'use_case_request' | 'developer_registration' | 'platform_sync' | 'discovery' | 'vendor' | 'bulk_import';

/** Reuse check (FR-INTK-03): agents with a similar purpose, by trigram similarity. */
export async function reuseCandidates(db: Db, title: string, description: string, excludeAgentId?: string | null) {
  const text = `${title} ${description}`.slice(0, 1000);
  return many(db, `SELECT agent_id, name, platform, lifecycle_state, bu_id,
      round(greatest(similarity(name, $1), similarity(purpose, $2), word_similarity($1, purpose))::numeric, 2) AS similarity
    FROM agent WHERE lifecycle_state NOT IN ('Retired','Discovered') AND ($3::uuid IS NULL OR agent_id <> $3)
      AND (name % $1 OR purpose % $2 OR word_similarity($1, purpose) > 0.4)
    ORDER BY similarity DESC LIMIT 5`, [title, text, excludeAgentId ?? null]);
}

async function contractReady(db: Db, agentId: string | null): Promise<boolean> {
  if (!agentId) return false;
  return !!(await one(db, `SELECT 1 FROM intent_contract c JOIN kpi_definition k ON k.contract_id = c.contract_id AND k.role = 'primary' AND k.evidence_source_id IS NOT NULL
    WHERE c.agent_id = $1 AND c.status IN ('in_review','approved')`, [agentId]));
}

/** Recompute triage, classification, lane, SLA and completeness for an item. */
export async function evaluateItem(db: Db, itemId: string): Promise<any> {
  const item = await one(db, `SELECT * FROM intake_item WHERE item_id = $1`, [itemId]);
  if (!item) throw notFound('Intake item');
  const agent = item.agent_id ? await one(db, `SELECT * FROM agent WHERE agent_id = $1`, [item.agent_id]) : null;
  const answers = { ...(agent ? { data_classes: agent.data_classes, autonomy_level: agent.autonomy_level, external_actions: agent.external_actions, user_population: agent.user_population, tools: agent.tools } : {}), ...item.answers };
  const signals = signalsFromAnswers(answers);
  const cls = classify(signals);
  const tmpl = templateFor(item.category);
  // Preserve reviewer-confirmed tier/classification if already confirmed.
  const effectiveTier = Number(item.confirmed_classification?.tier ?? cls.tier);
  let lane = laneFor(effectiveTier, signals);
  if (tmpl.min_lane === 'full' || (tmpl.min_lane === 'standard' && lane === 'fast')) lane = tmpl.min_lane;
  const comp = completeness({ ...item, answers, proposed_tier: effectiveTier }, agent, { contractReady: await contractReady(db, item.agent_id), templateQuestions: tmpl.questions });
  const reuse = item.kind === 'new_build' ? await reuseCandidates(db, item.title, item.description, item.agent_id) : [];
  const laneChanged = lane !== item.lane;
  return one(db, `UPDATE intake_item SET signals = $2, triage_score = $3, proposed_tier = $4, suggested_classification = $5, lane = $6,
      completeness = $7, missing = $8, reuse_candidates = $9, sla_due_at = CASE WHEN $10 THEN $11 ELSE sla_due_at END
    WHERE item_id = $1 RETURNING *`, [
    itemId, signals, cls.score, effectiveTier, cls, lane, comp.score, JSON.stringify(comp.items.filter((i) => i.required && !i.done)), JSON.stringify(reuse),
    laneChanged || !item.sla_due_at, slaDue(lane, new Date(item.created_at))
  ]);
}

export interface SubmitInput {
  channel: Channel;
  kind?: 'new_build' | 'existing';
  title: string;
  description?: string;
  category: string;
  use_case_type?: string;
  platform?: string;
  owner_id?: string | null;
  bu_id?: string | null;
  answers?: Record<string, unknown>;
  documents?: { kind: string; name: string; url?: string }[];
  source_ref?: string;
  manifest?: unknown;
  agent_id?: string | null;
  cohort_id?: string | null;
  /** Where the request was made: the console, the API, or Teams, Slack or ServiceNow. */
  source_app?: SourceApp;
  /** How to reach the requester there for status updates (channel, thread, record). */
  source_meta?: Record<string, unknown>;
}

export type SourceApp = 'console' | 'api' | 'teams' | 'slack' | 'servicenow';

export async function submitIntake(db: Db, tenantId: string, input: SubmitInput, actor: Actor, requesterUserId: string | null): Promise<any> {
  const kind = input.kind ?? (input.channel === 'use_case_request' ? 'new_build' : 'existing');
  if (input.source_ref) {
    const dup = await one(db, `SELECT item_id FROM intake_item WHERE channel = $1 AND source_ref = $2 AND status = 'open'`, [input.channel, input.source_ref]);
    if (dup) return getItem(db, dup.item_id);
  }
  const item = await one(db, `INSERT INTO intake_item (tenant_id, channel, kind, title, description, category, use_case_type, platform, requester_id, owner_id, bu_id,
      agent_id, answers, documents, source_ref, manifest, cohort_id, stage, source_app, source_meta)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'Submitted',$18,$19) RETURNING *`, [
    tenantId, input.channel, kind, input.title, input.description ?? '', input.category, input.use_case_type ?? null, input.platform ?? null,
    requesterUserId, input.owner_id ?? null, input.bu_id ?? null, input.agent_id ?? null, input.answers ?? {}, JSON.stringify(input.documents ?? []),
    input.source_ref ?? null, input.manifest ? JSON.stringify(input.manifest) : null, input.cohort_id ?? null,
    input.source_app ?? 'console', JSON.stringify(input.source_meta ?? {})
  ]);
  await db.query(`INSERT INTO intake_stage_history (tenant_id, item_id, from_stage, to_stage, actor) VALUES ($1,$2,NULL,'Submitted',$3)`, [tenantId, item.item_id, actor.id]);
  await audit(db, tenantId, actor, { action: 'intake.submitted', subjectType: 'intake_item', subjectId: item.item_id, payload: { channel: input.channel, source_app: input.source_app ?? 'console' } });
  // Triage is automatic: classify, pick a lane and move on.
  await evaluateItem(db, item.item_id);
  await moveStage(db, tenantId, item.item_id, 'Triage', actor, 'automatic triage');
  return getItem(db, item.item_id);
}

export async function openIntakeForAgent(db: Db, tenantId: string, agent: any, channel: Channel, requesterUserId: string | null, sourceRef?: string): Promise<any> {
  return submitIntake(db, tenantId, {
    channel, kind: 'existing', title: agent.name, description: agent.purpose || agent.description, category: agent.category, platform: agent.platform,
    owner_id: agent.owner_id, bu_id: agent.bu_id, agent_id: agent.agent_id, source_ref: sourceRef ?? `agent:${agent.agent_id}`,
    answers: { data_classes: agent.data_classes, autonomy_level: agent.autonomy_level, external_actions: agent.external_actions, user_population: agent.user_population, tools: agent.tools }
  }, { type: 'system', id: 'intake' }, requesterUserId);
}

export async function getItem(db: Db, id: string): Promise<any> {
  const item = await one(db, `SELECT i.*, o.display_name AS owner_name, bu.name AS bu_name, w.name AS cohort_name
    FROM intake_item i LEFT JOIN person o ON o.person_id = i.owner_id LEFT JOIN business_unit bu ON bu.bu_id = i.bu_id LEFT JOIN wave w ON w.wave_id = i.cohort_id
    WHERE i.item_id::text = $1 OR i.ref_no::text = $1`, [id]);
  if (!item) throw notFound('Intake item');
  item.tasks = await many(db, `SELECT t.*, u.display_name AS assignee_name FROM intake_review_task t LEFT JOIN app_user u ON u.user_id = coalesce(t.delegated_to, t.assignee_user_id) WHERE t.item_id = $1 ORDER BY t.review_kind`, [item.item_id]);
  item.history = await many(db, `SELECT * FROM intake_stage_history WHERE item_id = $1 ORDER BY at`, [item.item_id]);
  item.template = templateFor(item.category);
  return item;
}

async function moveStage(db: Db, tenantId: string, itemId: string, to: Stage, actor: Actor, note?: string): Promise<void> {
  const item = await one(db, `SELECT stage FROM intake_item WHERE item_id = $1`, [itemId]);
  await db.query(`UPDATE intake_item SET stage = $2, stage_entered_at = now() WHERE item_id = $1`, [itemId, to]);
  await db.query(`INSERT INTO intake_stage_history (tenant_id, item_id, from_stage, to_stage, actor, note) VALUES ($1,$2,$3,$4,$5,$6)`, [tenantId, itemId, item?.stage ?? null, to, actor.id, note ?? null]);
}

/** Advance one stage with the stage's exit checks. Approval and Onboarding require explicit endpoints with intake:approve. */
export async function advance(db: Db, tenantId: string, itemId: string, actor: Actor): Promise<any> {
  let item = await evaluateItem(db, itemId);
  if (item.status !== 'open') throw conflict(`Item is ${item.status}`);
  if (item.stage === 'Approval') throw conflict('Use POST /v1/intake/items/:id/approve (requires intake:approve) to approve this item');
  const to = nextStage(item.stage, item.kind);
  if (!to) throw conflict('Item is already at the last stage');
  const euClass = item.confirmed_classification?.eu_ai_act ?? item.suggested_classification?.eu_ai_act;
  if (euClass === 'prohibited') throw guardFailed('A prohibited practice cannot proceed; reject the request', ['not prohibited']);
  if (item.stage === 'Assessment' && Number(item.completeness) < 100) {
    throw guardFailed(`Completeness is ${item.completeness}%. Required items are missing.`, (item.missing ?? []).map((m: any) => m.label));
  }
  if (to === 'Approval') await createReviewTasks(db, tenantId, item);
  await moveStage(db, tenantId, itemId, to, actor);
  item = await getItem(db, itemId);
  // Fast lane: automatic approval against the standard policy bundle (target 1 business day).
  if (to === 'Approval' && item.lane === 'fast') return approve(db, tenantId, itemId, { type: 'system', id: 'fast-lane' }, 'Fast lane automatic approval');
  return item;
}

async function createReviewTasks(db: Db, tenantId: string, item: any) {
  const kinds = reviewersFor(item.lane, item.proposed_tier ?? 3);
  for (const k of kinds) {
    await db.query(`INSERT INTO intake_review_task (tenant_id, item_id, review_kind, due_at) VALUES ($1,$2,$3,$4) ON CONFLICT (item_id, review_kind) DO NOTHING`,
      [tenantId, item.item_id, k, item.sla_due_at ?? slaDue(item.lane)]);
    const role = k === 'security' ? 'security_analyst' : k === 'finance' ? 'finops_analyst' : k === 'owner' ? 'business_owner' : 'governance_lead';
    await notify(db, tenantId, { kind: 'approval', role, title: `${k.replace('_', ' ')} review: ${item.title}`, body: `Lane ${item.lane}, tier ${item.proposed_tier}`, link: `/intake/${item.item_id}`, subjectType: 'intake_item', subjectId: item.item_id });
    await queueApprovalCard(db, tenantId, { type: 'intake_task', item_id: item.item_id, kind: k });
  }
  if (kinds.length) await queueIntakeUpdate(db, tenantId, item.item_id, 'reviews_opened');
}

export async function decideTask(db: Db, tenantId: string, itemId: string, kind: string, decision: 'approved' | 'rejected', comment: string | undefined, actor: Actor, userId: string | null): Promise<any> {
  const t = await one(db, `UPDATE intake_review_task SET status = $3, comment = $4, completed_by = $5, completed_at = now()
    WHERE item_id = $1 AND review_kind = $2 AND status = 'open' RETURNING *`, [itemId, kind, decision, comment ?? null, userId]);
  if (!t) throw notFound('Open review task');
  await audit(db, tenantId, actor, { action: `intake.review.${decision}`, subjectType: 'intake_item', subjectId: itemId, payload: { kind, comment } });
  if (decision === 'rejected') return reject(db, tenantId, itemId, `${kind} review rejected: ${comment ?? 'no reason given'}`, actor);
  const open = await one(db, `SELECT count(*)::int AS n FROM intake_review_task WHERE item_id = $1 AND status = 'open'`, [itemId]);
  if (open.n === 0) return approve(db, tenantId, itemId, actor, 'All reviews approved');
  return getItem(db, itemId);
}

/**
 * Approval output (FR-INTK-06): registry record, risk tier, bound policies, named owners,
 * recertification date, and an intent contract requirement for tiers 1 and 2.
 */
export async function approve(db: Db, tenantId: string, itemId: string, actor: Actor, note: string): Promise<any> {
  const item = await getItem(db, itemId);
  if (item.status !== 'open') throw conflict(`Item is ${item.status}`);
  if (item.stage !== 'Approval') throw conflict('Item is not in the Approval stage');
  const pending = item.tasks.filter((t: any) => t.status === 'open');
  if (pending.length) throw guardFailed('Reviews are still open', pending.map((t: any) => t.review_kind));
  const cls = item.confirmed_classification ?? item.suggested_classification;
  if (cls?.eu_ai_act === 'prohibited') throw guardFailed('A prohibited practice cannot be approved; reject the request', ['not prohibited']);
  const tier = cls?.tier ?? item.proposed_tier ?? 3;
  const tmpl = templateFor(item.category);
  if (item.kind === 'new_build') {
    // A new idea is approved to build; it returns to the board when built (developer registration).
    await db.query(`UPDATE intake_item SET status = 'approved', decided_by = $2, decided_at = now(), decision_reason = $3 WHERE item_id = $1`, [itemId, actor.id, note]);
    await audit(db, tenantId, actor, { action: 'intake.approved_to_build', subjectType: 'intake_item', subjectId: itemId });
    await queueIntakeUpdate(db, tenantId, itemId, 'approved');
    return getItem(db, itemId);
  }
  let agent = item.agent_id ? await getAgent(db, item.agent_id) : null;
  const answers = item.answers ?? {};
  const patch: Partial<AgentInput> = {
    risk_tier: tier,
    owner_id: item.owner_id ?? agent?.owner_id ?? null,
    bu_id: item.bu_id ?? agent?.bu_id ?? null,
    policy_keys: [...new Set([...(agent?.policy_keys ?? []), ...tmpl.default_policies])],
    ...(answers.autonomy_level !== undefined ? { autonomy_level: Number(answers.autonomy_level) } : {}),
    ...(Array.isArray(answers.data_classes) ? { data_classes: answers.data_classes } : {}),
    ...(answers.user_population ? { user_population: String(answers.user_population) } : {}),
    ...(answers.external_actions !== undefined ? { external_actions: !!answers.external_actions } : {}),
    regulated_use: !!(cls?.eu_ai_act === 'high')
  };
  const delegation = item.category === 'MAS' ? parseDelegationRules(answers.delegation_rules) : null;
  if (delegation) patch.delegation = delegation;
  if (!agent) {
    agent = await createAgent(db, tenantId, { name: item.title, purpose: item.description, category: item.category as any, platform: item.platform ?? 'custom', ...patch }, actor, 'Intake');
    await db.query(`UPDATE intake_item SET agent_id = $2 WHERE item_id = $1`, [itemId, agent.agent_id]);
  } else {
    agent = await updateAgent(db, tenantId, agent.agent_id, patch, actor);
  }
  await db.query(`UPDATE agent SET regulatory = $2 WHERE agent_id = $1`, [agent.agent_id, cls ?? {}]);
  if (agent.lifecycle_state === 'Discovered') agent = await transitionAgent(db, tenantId, agent.agent_id, { event: 'intake_started', actor, actorRoles: [] });
  if (agent.lifecycle_state === 'Intake') {
    agent = await transitionAgent(db, tenantId, agent.agent_id, { event: 'profile_complete', actor, actorRoles: [] }).catch((e) => {
      if (e.extra?.missing) throw guardFailed(`Agent profile is incomplete: ${e.extra.missing.join(', ')}`, e.extra.missing);
      throw e;
    });
  }
  let approvalNote = note;
  if (agent.lifecycle_state === 'Registered') {
    try {
      agent = await transitionAgent(db, tenantId, agent.agent_id, { event: 'approval_granted', actor, actorRoles: [], skipApproval: true, reason: note });
    } catch (e: any) {
      if (!e.extra?.missing) throw e;
      approvalNote = `${note}. Agent stays Registered until: ${e.extra.missing.join(', ')}`;
    }
  }
  if (item.category === 'MAS') {
    const res = await materializeMembers(db, tenantId, item, agent, cls, tier, actor, note);
    if (res.note) approvalNote = `${approvalNote}. ${res.note}`;
  }
  await db.query(`UPDATE intake_item SET status = 'approved', decided_by = $2, decided_at = now(), decision_reason = $3 WHERE item_id = $1`, [itemId, actor.id, approvalNote]);
  await audit(db, tenantId, actor, { action: 'intake.approved', subjectType: 'intake_item', subjectId: itemId, payload: { agent_id: agent.agent_id, tier, note: approvalNote } });
  await queueIntakeUpdate(db, tenantId, itemId, 'approved');
  return getItem(db, itemId);
}

/**
 * Multi-agent template (MAS): turn the member_agents answer into real registry records linked
 * to the orchestrator. Existing agents are linked by id, slug or exact name; new ones are
 * registered with the orchestrator's owner, business unit, data classes and risk tier, the
 * default policies of their own category plus delegation tracking, and are moved through the
 * same lifecycle steps as the orchestrator (they stay behind where a guard is not met).
 */
export async function materializeMembers(db: Db, tenantId: string, item: any, orchestrator: any, cls: any, tier: number, actor: Actor, note: string): Promise<{ created: string[]; linked: string[]; note: string }> {
  const { members, errors } = parseMemberAnswers(item.answers?.member_agents);
  if (errors.length) throw guardFailed('The member agents answer is invalid', errors);
  const refs: { agent_id: string; role: string }[] = (await listMembers(db, orchestrator.agent_id)).map((m) => ({ agent_id: m.agent_id, role: m.role }));
  const created: string[] = [], linked: string[] = [], behind: string[] = [];
  for (const m of members) {
    let a = m.agent_id ? await one(db, `SELECT * FROM agent WHERE agent_id::text = $1 OR slug = $1`, [m.agent_id]) : null;
    if (m.agent_id && !a) throw guardFailed(`Member agent ${m.agent_id} is not in the registry`, [m.agent_id]);
    if (!a && m.name) a = await one(db, `SELECT * FROM agent WHERE (lower(name) = lower($1) OR slug = $1) AND lifecycle_state <> 'Retired' ORDER BY created_at LIMIT 1`, [m.name]);
    if (!a) {
      const category = (m.category ?? 'TASK') as any;
      const policies = [...new Set([...templateFor(category).default_policies, 'delegation-tracking'])];
      a = await createAgent(db, tenantId, {
        name: m.name!, purpose: m.purpose && m.purpose.length >= 10 ? m.purpose : `Sub-agent of ${orchestrator.name}${m.purpose ? `: ${m.purpose}` : ''}`,
        category, platform: m.platform ?? orchestrator.platform, bu_id: orchestrator.bu_id, cost_centre: orchestrator.cost_centre,
        owner_id: orchestrator.owner_id, tech_owner_id: orchestrator.tech_owner_id, risk_tier: tier,
        autonomy_level: m.autonomy_level ?? Math.min(orchestrator.autonomy_level, 2), data_classes: orchestrator.data_classes,
        user_population: orchestrator.user_population, external_actions: orchestrator.external_actions, regulated_use: orchestrator.regulated_use,
        environments: orchestrator.environments, tools: m.tools ?? [], models: m.models?.length ? m.models : orchestrator.models,
        fallback_model: orchestrator.fallback_model, timezone: orchestrator.timezone, approval_channel: orchestrator.approval_channel, policy_keys: policies
      }, actor, 'Intake');
      await db.query(`UPDATE agent SET regulatory = $2 WHERE agent_id = $1`, [a.agent_id, cls ?? {}]);
      created.push(a.agent_id);
      // Members are reviewed as part of the orchestrator; take them as far as their own guards allow.
      for (const event of ['profile_complete', 'approval_granted'] as const) {
        try { a = await transitionAgent(db, tenantId, a.agent_id, { event, actor, actorRoles: [], skipApproval: true, reason: `${note} (member of ${orchestrator.name})` }); }
        catch (e: any) { if (!e.extra?.missing) throw e; behind.push(`${a.name}: ${e.extra.missing.join(', ')}`); break; }
      }
    } else {
      linked.push(a.agent_id);
    }
    if (!refs.some((r) => r.agent_id === a.agent_id)) refs.push({ agent_id: a.agent_id, role: m.role ?? 'member' });
  }
  await setMembers(db, tenantId, orchestrator.agent_id, refs, actor);
  await db.query(`UPDATE intake_item SET answers = answers || jsonb_build_object('member_agent_ids', $2::jsonb) WHERE item_id = $1`, [item.item_id, JSON.stringify(refs.map((r) => r.agent_id))]);
  await audit(db, tenantId, actor, { action: 'intake.members_registered', subjectType: 'intake_item', subjectId: item.item_id, payload: { orchestrator: orchestrator.agent_id, created, linked } });
  const parts = [`${refs.length} member agent${refs.length === 1 ? '' : 's'} linked (${created.length} new)`];
  if (behind.length) parts.push(`members not yet approved: ${behind.join('; ')}`);
  return { created, linked, note: parts.join('; ') };
}

export async function onboard(db: Db, tenantId: string, itemId: string, actor: Actor): Promise<any> {
  const item = await getItem(db, itemId);
  if (item.status !== 'approved') throw conflict('Only approved items can be onboarded');
  if (!item.agent_id) throw conflict('Approved item has no agent record yet (new builds return when built)');
  const agent = await getAgent(db, item.agent_id);
  const evidence = await one(db, `SELECT count(*)::int AS n FROM kpi_definition k JOIN intent_contract c ON c.contract_id = k.contract_id WHERE c.agent_id = $1 AND k.evidence_source_id IS NOT NULL`, [agent.agent_id]);
  const tagged = await one(db, `SELECT (EXISTS (SELECT 1 FROM cost_allocation_rule WHERE agent_id = $1 AND active)
      OR EXISTS (SELECT 1 FROM cost_line WHERE allocated_agent_id = $1)) AS ok`, [agent.agent_id]);
  const check = monitorChecklist(agent, { evidenceSources: evidence.n, costTagged: !!tagged.ok });
  await db.query(`UPDATE intake_item SET monitor_checklist = $2 WHERE item_id = $1`, [itemId, check]);
  if (!check.ready) throw guardFailed('Ready-to-monitor checklist is incomplete', check.items.filter((i) => !i.done).map((i) => i.label));
  await moveStage(db, tenantId, itemId, 'Onboarded', actor);
  await db.query(`UPDATE intake_item SET status = 'onboarded' WHERE item_id = $1`, [itemId]);
  await audit(db, tenantId, actor, { action: 'intake.onboarded', subjectType: 'intake_item', subjectId: itemId });
  await queueIntakeUpdate(db, tenantId, itemId, 'onboarded');
  return getItem(db, itemId);
}

/** Rejected or withdrawn requests keep their record and reason (FR-INTK-08). */
export async function reject(db: Db, tenantId: string, itemId: string, reason: string, actor: Actor, status: 'rejected' | 'withdrawn' = 'rejected'): Promise<any> {
  if (!reason?.trim()) throw badRequest('A reason is required');
  const r = await one(db, `UPDATE intake_item SET status = $2, decision_reason = $3, decided_by = $4, decided_at = now() WHERE item_id = $1 AND status = 'open' RETURNING item_id`, [itemId, status, reason, actor.id]);
  if (!r) throw conflict('Item is not open');
  await db.query(`UPDATE intake_review_task SET status = 'cancelled' WHERE item_id = $1 AND status = 'open'`, [itemId]);
  await audit(db, tenantId, actor, { action: `intake.${status}`, subjectType: 'intake_item', subjectId: itemId, payload: { reason } });
  await queueIntakeUpdate(db, tenantId, itemId, status);
  return getItem(db, itemId);
}

/** A built agent returns to the board so its contract and policies are checked before production. */
export async function returnBuilt(db: Db, tenantId: string, itemId: string, agentId: string, actor: Actor): Promise<any> {
  const item = await getItem(db, itemId);
  if (item.kind !== 'new_build' || item.status !== 'approved') throw conflict('Only approved new builds can return');
  await getAgent(db, agentId);
  await db.query(`DELETE FROM intake_review_task WHERE item_id = $1`, [itemId]);
  await db.query(`UPDATE intake_item SET status = 'open', kind = 'existing', agent_id = $2 WHERE item_id = $1`, [itemId, agentId]);
  await moveStage(db, tenantId, itemId, 'Assessment', actor, 'returned when built');
  return evaluateItem(db, itemId).then(() => getItem(db, itemId));
}
