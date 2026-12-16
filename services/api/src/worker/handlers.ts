import type { Db } from '../db/pool.js';
import { one, many, getPool } from '../db/pool.js';
import { buildBundle } from '../domain/governance/bundles.js';
import { assertSafeOutboundUrl } from '../lib/outbound.js';
import { computeContractRange, yesterday } from '../domain/ledger/service.js';
import { reallocate } from '../domain/cost/service.js';
import { runConnector } from '../domain/integrations/service.js';
import { detectFindings } from '../domain/change/findings.js';
import { generateRecommendations } from '../domain/change/playbooks.js';
import { checkExperiments, executeAction, verifyAction } from '../domain/change/actions.js';
import { generatePack } from '../domain/evidence/pack.js';
import { importAgents } from '../domain/registry/import.js';
import { objectStoreForTenant } from '../services/storage.js';
import { notify } from '../services/notifications.js';
import { finalize } from '../services/approvals.js';
import { resolveCredential } from '../domain/integrations/credentials.js';
import { config } from '../config.js';
import { isoDate, addDays } from '../lib/time.js';
import { intelligence } from '../services/intelligence.js';
import { telemetry } from '../services/clickhouse.js';
import { raiseFinding } from '../domain/change/findings.js';
import { dispatchOutbox, deliverWebhooks } from './webhooks.js';
import { runMcpDiscovery } from '../domain/mcp/discovery.js';
import { CHAT_HANDLERS } from '../domain/chat/jobs.js';

export type Handler = (db: Db, tenantId: string, payload: any) => Promise<unknown>;

/** Job handlers. Each runs inside a tenant-scoped transaction (row-level security applies). */
export const HANDLERS: Record<string, Handler> = {
  // runJob() refreshes gateways after this transaction commits so gateways never observe stale revisions.
  'policy.bundle_build': async (db, t) => { const r = await buildBundle(db, t); return { ...r, refresh_gateways: r.changed }; },

  'ledger.compute': async (db, t, p) => computeContractRange(db, t, p.contract_id, p.from ?? isoDate(addDays(new Date(), -(p.days ?? 2))), p.to ?? yesterday()),
  'ledger.compute_all': async (db, t, p) => {
    const contracts = await many(db, `SELECT contract_id FROM intent_contract WHERE status = 'approved'`);
    const out: Record<string, number> = {};
    for (const c of contracts) out[c.contract_id] = (await computeContractRange(db, t, c.contract_id, p.from, p.to)).length;
    return { contracts: contracts.length, days: out };
  },
  'costs.reallocate': async (db) => reallocate(db),
  // Live scoring: every enabled evaluator (or one) scores traces and sessions finished since its watermark.
  'evaluations.run': async (db, t, p) => {
    const { runEvaluator } = await import('../domain/quality/service.js');
    const evs = await many(db, p?.evaluator_id ? `SELECT * FROM evaluator WHERE evaluator_id = $1` : `SELECT * FROM evaluator WHERE enabled ORDER BY name`, p?.evaluator_id ? [p.evaluator_id] : []);
    const out: Record<string, unknown> = {};
    for (const ev of evs) {
      await db.query('SAVEPOINT evr');
      try { out[ev.name] = await runEvaluator(db, t, ev); await db.query('RELEASE SAVEPOINT evr'); }
      catch (e: any) {
        await db.query('ROLLBACK TO SAVEPOINT evr');
        await db.query(`UPDATE evaluator SET last_run_at = now(), last_error = $2 WHERE evaluator_id = $1`, [ev.evaluator_id, String(e?.message ?? e).slice(0, 1000)]);
        out[ev.name] = { error: String(e?.message ?? e) };
      }
    }
    return out;
  },
  'connector.run': async (db, t, p) => runConnector(db, t, p.connector_id, p.function, { objects: p.objects }),
  'discovery.run': async (db, t, p) => {
    const run = await one(db, `UPDATE discovery_run SET status = 'running', started_at = now() WHERE run_id = $1 RETURNING *`, [p.run_id]);
    if (!run) return null;
    const stats: Record<string, any> = {};
    let failed = 0;
    for (const id of run.connector_ids) {
      await db.query('SAVEPOINT disc');
      try { stats[id] = await runConnector(db, t, id, 'discover', { discoveryRunId: run.run_id }); await db.query('RELEASE SAVEPOINT disc'); }
      catch (e: any) { await db.query('ROLLBACK TO SAVEPOINT disc'); failed++; stats[id] = { error: e.message }; }
    }
    const status = failed === 0 ? 'succeeded' : failed === run.connector_ids.length ? 'failed' : 'partial';
    await db.query(`UPDATE discovery_run SET status = $2, stats = $3, finished_at = now() WHERE run_id = $1`, [run.run_id, status, stats]);
    return { status, stats };
  },
  'findings.detect': async (db, t) => {
    const found = await detectFindings(db, t);
    // Anomalies on daily cost per agent from the intelligence service (best effort).
    if (telemetry().available()) {
      const series = await telemetry().query<any>(`SELECT agent_id, groupArray((toString(day), c)) AS pts FROM (SELECT agent_id, toDate(hour) AS day, sum(cost) AS c FROM agent_hourly
        WHERE tenant_id = {tenant_id:UUID} AND hour >= now() - INTERVAL 45 DAY GROUP BY agent_id, day ORDER BY day) GROUP BY agent_id`, { tenant_id: t }).catch(() => []);
      for (const s of series) {
        const pts = (s.pts as [string, number][]).map(([d, v]) => ({ t: d, value: Number(v) }));
        if (pts.length < 14) continue;
        const res = await intelligence().anomalies(pts).catch(() => ({ anomalies: [] as any[] }));
        const recent = res.anomalies.filter((a) => a.t >= isoDate(addDays(new Date(), -2)) && a.value > a.expected);
        for (const a of recent) await raiseFinding(db, t, { agent_id: s.agent_id, type: 'anomaly', severity: 'medium', title: `Unusual daily cost on ${a.t}`, detail: `Cost ${a.value.toFixed(2)} against an expected ${a.expected.toFixed(2)} (score ${a.score.toFixed(1)}).`, dedupe: `anomaly:${s.agent_id}:${a.t}` });
      }
    }
    const recs = await generateRecommendations(db, t);
    return { findings: found, recommendations: recs };
  },
  // Shadow MCP: servers seen in agent telemetry or declarations that are not in the registry.
  'mcp.discovery': async (db, t, p) => runMcpDiscovery(db, t, p.hours),
  'action.execute': async (db, t, p) => executeAction(db, t, p.action_id),
  'action.verify': async (db, t, p) => verifyAction(db, t, p.action_id, p.window_days),
  'experiments.guard': async (db, t) => checkExperiments(db, t),
  'evidence.pack': async (db, t, p) => generatePack(db, t, p.pack_id),
  'registry.import': async (db, t, p) => {
    const store = await objectStoreForTenant(t, db);
    const rows = JSON.parse((await store.get(p.ref)).toString('utf8'));
    return importAgents(db, t, rows, p.mode, p.actor);
  },
  'governance.recertification_scan': async (db, t) => {
    const due = await many(db, `SELECT a.agent_id, a.name, a.recertify_due, u.user_id FROM agent a LEFT JOIN app_user u ON u.person_id = a.owner_id
      WHERE a.lifecycle_state IN ('Approved','Active','Restricted','Paused') AND a.recertify_due <= current_date + 14
        AND NOT EXISTS (SELECT 1 FROM notification n WHERE n.kind = 'recertify' AND n.subject_id = a.agent_id::text AND n.created_at > now() - interval '7 days')`);
    for (const a of due) await notify(db, t, { kind: 'recertify', title: `Recertify ${a.name}`, body: `Recertification is due ${a.recertify_due}. Confirm owner, purpose, permissions and contract.`, userId: a.user_id ?? null, role: a.user_id ? null : 'governance_lead', link: `/agents/${a.agent_id}`, subjectType: 'agent', subjectId: a.agent_id, severity: 'medium' });
    return { notified: due.length };
  },

  // SLA timers for approvals (FR-GOV-06) and intake (FR-INTK-05): reminders, escalation, timeouts.
  'approvals.sla': async (db, t) => {
    const expired = await many(db, `SELECT * FROM approval_request WHERE status = 'pending' AND due_at IS NOT NULL AND due_at < now()`);
    let escalatedReqs = 0;
    for (const r of expired) {
      if (r.on_timeout === 'deny' || r.subject_type === 'gateway_hold') await finalize(db, t, r.request_id, 'expired', { type: 'system', id: 'sla' });
      else if (r.on_timeout === 'approve') await finalize(db, t, r.request_id, 'approved', { type: 'system', id: 'sla' });
      else if (r.on_timeout === 'escalate') {
        const already = await one(db, `SELECT 1 FROM notification WHERE subject_type = 'approval_request' AND subject_id = $1 AND title LIKE 'Escalated:%' AND created_at > now() - interval '1 day'`, [r.request_id]);
        if (!already) {
          await notify(db, t, { kind: 'approval', title: `Escalated: ${r.title}`, body: 'The approval request passed its due date.', role: 'governance_lead', link: `/approvals/${r.request_id}`, subjectType: 'approval_request', subjectId: r.request_id, severity: 'high' });
          escalatedReqs++;
        }
      }
    }
    // Only remind/escalate steps that are actually active (for sequential approvals, the lowest pending step_order).
    const late = await many(db, `SELECT s.*, r.title, r.mode FROM approval_step s
      JOIN approval_request r ON r.request_id = s.request_id
      WHERE s.decision = 'pending' AND r.status = 'pending' AND s.due_at < now()
        AND (r.mode <> 'sequential' OR s.step_order = (SELECT min(s2.step_order) FROM approval_step s2 WHERE s2.request_id = s.request_id AND s2.decision = 'pending'))`);
    let reminded = 0, escalated = 0;
    for (const s of late) {
      if (!s.reminded_at) {
        const targetUser = s.delegated_to ?? s.approver_user_id;
        await notify(db, t, { kind: 'approval', title: `Reminder: ${s.title}`, userId: targetUser, role: targetUser ? null : s.approver_role, link: `/approvals/${s.request_id}`, severity: 'medium' });
        await db.query(`UPDATE approval_step SET reminded_at = now() WHERE step_id = $1`, [s.step_id]); reminded++;
      } else if (!s.escalated_at && new Date(s.reminded_at).getTime() < Date.now() - 24 * 3600_000) {
        await notify(db, t, { kind: 'approval', title: `Escalated: ${s.title}`, body: 'The approver has not answered within the SLA.', role: 'governance_lead', link: `/approvals/${s.request_id}`, severity: 'high' });
        await db.query(`UPDATE approval_step SET escalated_at = now() WHERE step_id = $1`, [s.step_id]); escalated++;
      }
    }
    const intake = await many(db, `SELECT item_id, title, ref_no FROM intake_item WHERE status = 'open' AND sla_due_at < now()
      AND NOT EXISTS (SELECT 1 FROM notification n WHERE n.subject_id = intake_item.item_id::text AND n.kind = 'approval' AND n.title LIKE 'Intake SLA%' AND n.created_at > now() - interval '1 day')`);
    for (const i of intake) await notify(db, t, { kind: 'approval', title: `Intake SLA breached: INT-${i.ref_no} ${i.title}`, role: 'governance_lead', link: `/intake?item=${i.item_id}`, subjectType: 'intake_item', subjectId: i.item_id, severity: 'high' });
    return { expired: expired.length, escalated_requests: escalatedReqs, reminded, escalated, intake_breaches: intake.length };
  },

  // Channel fan-out: Teams and Slack incoming webhooks; email through an HTTP relay.
  'notification.fanout': async (db, t, p) => {
    const n = await one(db, `SELECT * FROM notification WHERE notification_id = $1`, [p.notification_id]);
    if (!n) return null;
    const channels = await many(db, `SELECT * FROM notification_channel WHERE active AND $1 = ANY(event_kinds)`, [n.kind]);
    const base = config().PUBLIC_BASE_URL ?? '';
    const link = n.link ? `${base}${n.link}` : base;
    const results: any[] = [];
    let transientErrors = 0;
    for (const c of channels) {
      try {
        if (c.kind === 'teams') {
          const url = await resolveCredential(c.target_ref, t);
          await assertSafeOutboundUrl(url, { resolveDns: true });
          const card = { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
            body: [{ type: 'TextBlock', text: n.title, weight: 'Bolder', wrap: true }, ...(n.body ? [{ type: 'TextBlock', text: n.body, wrap: true }] : [])],
            actions: link ? [{ type: 'Action.OpenUrl', title: n.kind === 'approval' ? 'Review and decide' : 'Open', url: link }] : [] } }] };
          const res = await fetch(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' }, body: JSON.stringify(card), signal: AbortSignal.timeout(15_000) });
          await res.body?.cancel().catch(() => undefined);
          if (res.status >= 500 || res.status === 429) transientErrors++;
          results.push({ channel: c.name, status: res.status });
        } else if (c.kind === 'slack') {
          const url = await resolveCredential(c.target_ref, t);
          await assertSafeOutboundUrl(url, { resolveDns: true });
          const res = await fetch(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15_000),
            body: JSON.stringify({ text: n.title, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `*${n.title}*${n.body ? `\n${n.body}` : ''}` } }, ...(link ? [{ type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Open' }, url: link }] }] : [])] }) });
          await res.body?.cancel().catch(() => undefined);
          if (res.status >= 500 || res.status === 429) transientErrors++;
          results.push({ channel: c.name, status: res.status });
        } else if (c.kind === 'email' && config().EMAIL_RELAY_URL) {
          const res = await fetch(config().EMAIL_RELAY_URL!, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', ...(config().EMAIL_RELAY_TOKEN ? { authorization: `Bearer ${config().EMAIL_RELAY_TOKEN}` } : {}) }, signal: AbortSignal.timeout(15_000),
            body: JSON.stringify({ to: c.target_ref, subject: n.title, text: `${n.body ?? ''}\n\n${link}` }) });
          await res.body?.cancel().catch(() => undefined);
          if (res.status >= 500 || res.status === 429) transientErrors++;
          results.push({ channel: c.name, status: res.status });
        }
      } catch (e: any) {
        if (e?.status !== 400) transientErrors++;
        results.push({ channel: c.name, error: String(e?.message ?? e).slice(0, 300) });
      }
    }
    if (transientErrors > 0 && results.every((r) => r.error || (r.status && r.status >= 500))) {
      throw new Error(`Notification fanout failed across channels: ${JSON.stringify(results).slice(0, 500)}`);
    }
    return results;
  },

  // Teams, Slack and ServiceNow: approval cards and status updates to where a request was made.
  ...CHAT_HANDLERS,

  'webhooks.dispatch': async (db, t) => dispatchOutbox(db, t),
  'webhooks.deliver': async (db, t) => deliverWebhooks(db, t),

  // Anchor the audit chain head in write-once storage daily (tamper evidence beyond the database).
  'audit.anchor': async (db, t) => {
    const head = await one(db, `SELECT seq, hash FROM audit_event ORDER BY seq DESC LIMIT 1`);
    if (!head) return null;
    const exists = await one(db, `SELECT 1 FROM audit_anchor WHERE seq = $1`, [head.seq]);
    if (exists) return { seq: head.seq, skipped: true };
    const store = await objectStoreForTenant(t, db);
    const loc = await store.put(`tenants/${t}/audit-anchors/${String(head.seq).padStart(12, '0')}.json`, JSON.stringify({ tenant_id: t, seq: head.seq, hash: head.hash, at: new Date().toISOString() }), 'application/json', { retainDays: 365 * 7 });
    await db.query(`INSERT INTO audit_anchor (tenant_id, seq, hash, location) VALUES ($1,$2,$3,$4)`, [t, head.seq, head.hash, loc]);
    return { seq: head.seq, location: loc };
  },

  'maintenance.retention': async (db, t) => {
    const r1 = await db.query(`DELETE FROM idempotency_key WHERE created_at < now() - interval '24 hours'`);
    const r2 = await db.query(`DELETE FROM notification WHERE created_at < now() - interval '180 days'`);
    const r3 = await db.query(`DELETE FROM webhook_delivery WHERE created_at < now() - interval '30 days' AND status IN ('delivered','abandoned')`);
    const r4 = await db.query(`DELETE FROM outbox_event e WHERE e.dispatched_at < now() - interval '7 days'
      AND NOT EXISTS (SELECT 1 FROM webhook_delivery d WHERE d.event_id = e.event_id AND d.status IN ('pending','failed'))`);
    const r5 = await db.query(`UPDATE elevation SET status = 'expired' WHERE status = 'active' AND expires_at < now()`);
    const r6 = await db.query(`DELETE FROM refresh_token WHERE expires_at < now() - interval '7 days' OR (revoked_at IS NOT NULL AND revoked_at < now() - interval '7 days')`);
    const r7 = await db.query(`DELETE FROM job WHERE tenant_id = $1 AND status IN ('succeeded','dead') AND finished_at < now() - interval '14 days'`, [t]);
    await db.query(`DELETE FROM chat_event WHERE received_at < now() - interval '7 days'`);
    await db.query(`DELETE FROM chat_link_code WHERE expires_at < now() - interval '1 day'`);
    return { idempotency: r1.rowCount, notifications: r2.rowCount, deliveries: r3.rowCount, outbox: r4.rowCount, elevations: r5.rowCount, refresh_tokens: r6.rowCount, jobs: r7.rowCount };
  },

  // Connector schedules: run cost and evidence functions when due.
  'connectors.schedule': async (db, t) => {
    const due = await many(db, `SELECT connector_id, kind FROM connector WHERE enabled AND status <> 'disabled' AND (last_run_at IS NULL OR last_run_at < now() - make_interval(secs => schedule_seconds))`);
    const { adapterFor } = await import('../domain/integrations/adapters/catalogue.js');
    let queued = 0;
    for (const c of due) {
      const a = adapterFor(c.kind);
      if (!a || a.maturity === 'planned') continue;
      for (const fn of ['cost', 'evidence', 'evaluations'] as const) {
        if (!a.functions.includes(fn)) continue;
        const ins = await db.query(`INSERT INTO job (tenant_id, kind, payload, dedupe_key) VALUES ($1,'connector.run',$2,$3) ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status = 'queued' DO NOTHING`,
          [t, { connector_id: c.connector_id, function: fn }, `conn:${c.connector_id}:${fn}`]);
        queued += ins.rowCount ?? 0;
      }
    }
    return { queued };
  }
};

/** Global (not tenant-scoped) maintenance. */
export async function ensurePartitions() {
  await getPool().query(`SELECT ensure_ledger_partition((date_trunc('month', now()) + make_interval(months => m))::date) FROM generate_series(0, 3) AS m`);
}
