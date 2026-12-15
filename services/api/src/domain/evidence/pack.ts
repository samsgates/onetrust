import PDFDocument from 'pdfkit';
import type { Db } from '../../db/pool.js';
import { one, many } from '../../db/pool.js';
import { sha256 } from '../../lib/crypto.js';
import { canonicalJson } from '../../lib/canonical.js';
import { objectStoreForTenant } from '../../services/storage.js';
import { signer } from '../../services/signing.js';
import { telemetry } from '../../services/clickhouse.js';
import { agentCompliance } from '../governance/compliance.js';
import { policyAppliesTo } from '../registry/service.js';
import { notFound } from '../../lib/errors.js';
import { brand } from '../../brand.js';
import { notify } from '../../services/notifications.js';

/** Collect the evidence for one agent and period (section 8.4, acceptance test "Evidence pack"). */
export async function collectEvidence(db: Db, tenantId: string, agentId: string, from: string, to: string) {
  const agent = await one(db, `SELECT a.*, o.display_name AS owner_name, bu.name AS business_unit FROM agent a LEFT JOIN person o ON o.person_id = a.owner_id LEFT JOIN business_unit bu ON bu.bu_id = a.bu_id WHERE a.agent_id = $1`, [agentId]);
  if (!agent) throw notFound('Agent');
  const range = [agentId, from, to];
  const transitions = await many(db, `SELECT from_state, to_state, event, actor, reason, at FROM agent_state_transition WHERE agent_id = $1 AND at::date BETWEEN $2 AND $3 ORDER BY at`, range);
  const versions = await many(db, `SELECT version_no AS version, change_reason AS reason, created_by, valid_from AS created_at, prompt_hash, model_refs AS models, tools FROM agent_version WHERE agent_id = $1 ORDER BY version_no`, [agentId]);
  const assessments = await many(db, `SELECT coalesce(override_tier, computed_tier) AS risk_tier, score AS risk_score, eu_ai_act_class, override_reason, signals, created_by, created_at FROM risk_assessment WHERE agent_id = $1 ORDER BY created_at`, [agentId]);
  const contracts = await many(db, `SELECT version, status, outcome_statement, target_net_value_monthly, cost_cap_monthly, currency, attribution_method, approved_at FROM intent_contract WHERE agent_id = $1 ORDER BY version`, [agentId]);
  const approvals = await many(db, `SELECT r.title, r.subject_type, r.status, r.created_at, r.decided_at, (SELECT jsonb_agg(jsonb_build_object('role', s.approver_role, 'decision', s.decision, 'by', s.decided_by, 'at', s.decided_at, 'comment', s.comment)) FROM approval_step s WHERE s.request_id = r.request_id) AS steps
    FROM approval_request r WHERE r.agent_id = $1 AND r.created_at::date BETWEEN $2 AND $3 ORDER BY r.created_at`, range);
  const actions = await many(db, `SELECT title, action_type, state, requested_by, approver_id, executed_at, external_ref FROM change_action WHERE agent_id = $1 AND created_at::date BETWEEN $2 AND $3 ORDER BY created_at`, range);
  const incidents = await many(db, `SELECT kind, severity, summary, opened_at, contained_at, closed_at, root_cause FROM incident WHERE agent_id = $1 AND opened_at::date BETWEEN $2 AND $3`, range);
  const findings = await many(db, `SELECT type, severity, title, status, detected_at, resolved_at FROM finding WHERE agent_id = $1 AND detected_at::date BETWEEN $2 AND $3 ORDER BY detected_at`, range);
  const audit = await many(db, `SELECT seq, at, actor_name, action, hash FROM audit_event WHERE subject_type = 'agent' AND subject_id = $1 AND at::date BETWEEN $2 AND $3 ORDER BY seq`, [agentId, from, to]);
  const value = await one(db, `SELECT round(sum(benefit), 2) AS benefit, round(sum(cost_total), 2) AS cost, round(sum(net_value), 2) AS net_value, count(*)::int AS days FROM value_snapshot WHERE agent_id = $1 AND period_date BETWEEN $2 AND $3`, range);
  const guard = telemetry().available() ? await telemetry().query<any>(`SELECT decision, policy, uniqExact(decision_id) AS n FROM guardrail_events WHERE tenant_id = {tenant_id:UUID} AND agent_id = {agent_id:UUID}
      AND toDate(ts) BETWEEN toDate({from:String}) AND toDate({to:String}) GROUP BY decision, policy ORDER BY n DESC LIMIT 100`, { tenant_id: tenantId, agent_id: agentId, from, to }) : [];
  const runs = telemetry().available() ? (await telemetry().query<any>(`SELECT sum(runs) AS runs, sum(errors) AS errors FROM agent_hourly WHERE tenant_id = {tenant_id:UUID} AND agent_id = {agent_id:UUID} AND toDate(hour) BETWEEN toDate({from:String}) AND toDate({to:String})`, { tenant_id: tenantId, agent_id: agentId, from, to }))[0] : null;
  // Measured quality (accuracy and robustness evidence): evaluator results, reviewer labels and end-user feedback.
  const quality = await many(db, `SELECT name, source, count(*)::int AS n, round(avg(score)::numeric, 3) AS mean_score
    FROM annotation WHERE agent_id = $1 AND updated_at::date BETWEEN $2 AND $3 GROUP BY name, source ORDER BY n DESC LIMIT 50`, range);
  const experiments = await many(db, `SELECT x.name, d.name AS dataset, x.dataset_version, v.version_no AS agent_version, x.passed, round((x.summary->>'pass_rate')::numeric, 3) AS pass_rate, x.required_pass_rate, x.completed_at
    FROM dataset_experiment x JOIN dataset d ON d.dataset_id = x.dataset_id LEFT JOIN agent_version v ON v.agent_version_id = x.agent_version_id
    WHERE x.agent_id = $1 AND x.status = 'completed' AND x.completed_at::date BETWEEN $2 AND $3 ORDER BY x.completed_at`, range);
  const compliance = await agentCompliance(db, agent);
  const allPolicies = await many(db, `SELECT p.key, p.name, p.mode, p.scope, pv.version, pv.status, pv.activated_at FROM policy p LEFT JOIN policy_version pv ON pv.policy_id = p.policy_id AND pv.version = p.active_version WHERE p.status = 'active' AND p.mode <> 'off' ORDER BY p.key`);
  const policies = allPolicies.filter((p) => (agent.policy_keys ?? []).includes(p.key) || policyAppliesTo(p.scope, agent)).map(({ scope: _s, ...rest }) => rest);
  return {
    generated_at: new Date().toISOString(), period: { from, to },
    agent: { id: agent.agent_id, name: agent.name, platform: agent.platform, category: agent.category, owner: agent.owner_name, business_unit: agent.business_unit, risk_tier: agent.risk_tier,
      risk_score: Number(agent.risk_score), lifecycle_state: agent.lifecycle_state, autonomy_level: agent.autonomy_level, data_classes: agent.data_classes, regulatory: agent.regulatory, recertify_due: agent.recertify_due },
    compliance, policies, transitions, versions, risk_assessments: assessments, contracts, approvals, change_actions: actions, incidents, findings,
    value: { ...value, currency: contracts.at(-1)?.currency ?? 'USD' },
    quality: quality.map((q) => ({ ...q, mean_score: q.mean_score === null ? null : Number(q.mean_score) })),
    experiments: experiments.map((x) => ({ ...x, pass_rate: x.pass_rate === null ? null : Number(x.pass_rate) })), operations: { runs: Number(runs?.runs ?? 0), errors: Number(runs?.errors ?? 0), guardrail_decisions: guard },
    audit_events: audit
  };
}

function renderPdf(ev: any, manifestSha: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Title: `Evidence pack: ${ev.agent.name}`, Author: brand.productName } });
    const chunks: Buffer[] = [];
    doc.on('data', (c) => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
    const h = (t: string) => { doc.moveDown(0.8).font('Helvetica-Bold').fontSize(13).fillColor('#000').text(t).moveDown(0.3).font('Helvetica').fontSize(9.5).fillColor('#222'); };
    const row = (k: string, v: unknown) => doc.font('Helvetica-Bold').text(`${k}: `, { continued: true }).font('Helvetica').text(String(v ?? 'none'));
    doc.font('Helvetica-Bold').fontSize(18).text('Evidence pack').fontSize(11).font('Helvetica').fillColor('#545454')
      .text(`${ev.agent.name} · ${ev.period.from} to ${ev.period.to}`).text(`Generated ${ev.generated_at} by ${brand.productName}`);
    h('Agent profile');
    for (const [k, v] of Object.entries({ Platform: ev.agent.platform, Owner: ev.agent.owner, 'Business unit': ev.agent.business_unit, 'Risk tier': ev.agent.risk_tier, 'Risk score': ev.agent.risk_score,
      'Lifecycle state': ev.agent.lifecycle_state, 'Autonomy level': ev.agent.autonomy_level, 'Data classes': (ev.agent.data_classes ?? []).join(', ') || 'none', 'EU AI Act class': ev.agent.regulatory?.eu_ai_act ?? 'not assessed', 'Recertification due': ev.agent.recertify_due })) row(k, v);
    h('Control status');
    for (const c of ev.compliance) doc.text(`${c.status === 'met' ? '[met]' : c.status === 'partly_met' ? '[partly met]' : c.status === 'gap' ? '[gap]' : '[n/a]'}  ${c.control_id} ${c.title}. ${c.evidence}`);
    h('Risk assessments'); if (!ev.risk_assessments.length) doc.text('None in period.');
    for (const a of ev.risk_assessments) doc.text(`${new Date(a.created_at).toISOString().slice(0, 10)}: tier ${a.risk_tier}, score ${a.risk_score}, EU AI Act ${a.eu_ai_act_class ?? 'n/a'} (by ${a.created_by})`);
    h('Approvals'); if (!ev.approvals.length) doc.text('None in period.');
    for (const a of ev.approvals) doc.text(`${new Date(a.created_at).toISOString().slice(0, 10)} ${a.title}: ${a.status}${(a.steps ?? []).map((s: any) => `; ${s.role ?? 'named approver'} ${s.decision}`).join('')}`);
    h('Lifecycle changes'); if (!ev.transitions.length) doc.text('None in period.');
    for (const t of ev.transitions) doc.text(`${new Date(t.at).toISOString().slice(0, 16).replace('T', ' ')} ${t.from_state ?? 'new'} to ${t.to_state} (${t.event}) by ${t.actor}${t.reason ? `: ${t.reason}` : ''}`);
    h('Policies in force'); for (const p of ev.policies) doc.text(`${p.key} v${p.version ?? '-'} (${p.mode})`);
    h('Operations and guardrails');
    row('Runs', ev.operations.runs); row('Errors', ev.operations.errors);
    for (const g of ev.operations.guardrail_decisions.slice(0, 20)) doc.text(`${g.policy || 'no policy'}: ${g.decision} x ${g.n}`);
    h('Measured quality');
    if (!(ev.quality ?? []).length) doc.text('No evaluations, reviews or user feedback recorded in this period.');
    for (const q of ev.quality ?? []) doc.text(`${q.name} (${q.source}): ${q.n} result${q.n === 1 ? '' : 's'}${q.mean_score === null ? '' : `, mean score ${q.mean_score}`}`);
    for (const x of ev.experiments ?? []) doc.text(`Experiment ${x.name}: version ${x.agent_version ?? '?'} on ${x.dataset} v${x.dataset_version}, pass rate ${x.pass_rate} (needs ${x.required_pass_rate}), ${x.passed ? 'passed' : 'failed'}`);
    h('Value'); row('Benefit', ev.value.benefit); row('Cost', ev.value.cost); row('Net value', ev.value.net_value);
    h('Incidents and findings');
    for (const i of ev.incidents) doc.text(`Incident ${new Date(i.opened_at).toISOString().slice(0, 10)} ${i.severity}: ${i.summary}${i.root_cause ? `. Root cause: ${i.root_cause}` : ''}`);
    for (const f of ev.findings) doc.text(`Finding ${new Date(f.detected_at).toISOString().slice(0, 10)} ${f.severity}: ${f.title} (${f.status})`);
    if (!ev.incidents.length && !ev.findings.length) doc.text('None in period.');
    h('Integrity');
    doc.text(`Manifest SHA-256 of the JSON bundle: ${manifestSha}`).text('The manifest lists the SHA-256 of every file and is signed with Ed25519. Verify with the public key published at /v1/signing-keys.');
    doc.end();
  });
}

/** Generate the pack: JSON bundle, PDF, manifest with hashes, Ed25519 signature; stored with object lock when configured. */
export async function generatePack(db: Db, tenantId: string, packId: string) {
  const pack = await one(db, `UPDATE evidence_pack SET status = 'running' WHERE pack_id = $1 AND status IN ('queued','running','failed') RETURNING *`, [packId]);
  if (!pack) return null;
  try {
    const ev = await collectEvidence(db, tenantId, pack.agent_id, String(pack.period_from), String(pack.period_to));
    const json = Buffer.from(canonicalJson(ev));
    const jsonSha = sha256(json);
    const pdf = await renderPdf(ev, jsonSha);
    const manifest = { pack_id: packId, tenant_id: tenantId, agent_id: pack.agent_id, period: ev.period, generated_at: ev.generated_at, algorithm: 'sha256',
      files: [{ name: 'evidence.json', sha256: jsonSha, bytes: json.length }, { name: 'evidence.pdf', sha256: sha256(pdf), bytes: pdf.length }] };
    const manifestBytes = canonicalJson(manifest);
    const sig = signer().sign(manifestBytes);
    const prefix = `tenants/${tenantId}/evidence/${packId}`;
    const t = await one(db, `SELECT settings->>'audit_retention_years' AS yrs FROM tenant WHERE tenant_id = $1`, [tenantId]);
    const retainYears = Math.max(7, Math.min(30, Number(t?.yrs ?? 7) || 7));
    const retainDays = 365 * retainYears;
    const store = await objectStoreForTenant(tenantId, db);
    const refs = {
      json: await store.put(`${prefix}/evidence.json`, json, 'application/json', { retainDays }),
      pdf: await store.put(`${prefix}/evidence.pdf`, pdf, 'application/pdf', { retainDays }),
      manifest: await store.put(`${prefix}/manifest.json`, manifestBytes, 'application/json', { retainDays }),
      signature: await store.put(`${prefix}/manifest.sig`, sig, 'text/plain', { retainDays })
    };
    await db.query(`UPDATE evidence_pack SET status = 'completed', manifest = $2, signature = $3, key_id = $4, storage_refs = $5, completed_at = now(), error = NULL WHERE pack_id = $1`,
      [packId, manifest, sig, signer().keyId, refs]);
    const requester = await one(db, `SELECT user_id FROM app_user WHERE user_id::text = $1`, [pack.requested_by]);
    await notify(db, tenantId, { kind: 'system', title: 'Evidence pack ready', body: `Pack for ${ev.agent.name} (${ev.period.from} to ${ev.period.to})`, userId: requester?.user_id ?? null, role: requester ? null : 'auditor', link: `/compliance?pack=${packId}` });
    return manifest;
  } catch (e: any) {
    await db.query(`UPDATE evidence_pack SET status = 'failed', error = $2 WHERE pack_id = $1`, [packId, String(e.message).slice(0, 1000)]);
    throw e;
  }
}
