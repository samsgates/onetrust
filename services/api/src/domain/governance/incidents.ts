/**
 * AI incident reporting: anyone can report a problem with an AI system, anonymously if they wish
 * (EU AI Act Art. 73, Colorado anti-discrimination, California SB 53 whistleblower channel).
 *
 * Anonymous reports go through the public routes only. Those run without authentication, so no
 * user id reaches the API audit hook, and the report stores nothing that identifies the reporter
 * (no user id, IP address or user agent). The reporter gets a one-time receipt code to follow the
 * status. Named reports go through the authenticated route and keep the reporter's user id.
 */
import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { withTenant, withTx, one, many, type Db } from '../../db/pool.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { randomToken, sha256 } from '../../lib/crypto.js';
import { buScope } from '../../auth/rbac.js';
import { audit, type Actor } from '../../services/audit.js';
import { notify } from '../../services/notifications.js';

export const INCIDENT_CATEGORIES = ['algorithmic_discrimination', 'safety', 'privacy', 'security', 'misleading_output', 'unauthorized_action', 'other'] as const;
export const INCIDENT_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export const INCIDENT_STATUSES = ['new', 'triaging', 'investigating', 'resolved', 'dismissed'] as const;

/** Regulator notification deadlines a reviewer can apply to a report (hours from now). */
export const REGULATOR_DEADLINES: Record<string, { label: string; hours: number }> = {
  eu_ai_act_art73: { label: 'EU AI Act Art. 73 serious incident (15 days)', hours: 15 * 24 },
  eu_ai_act_art73_death: { label: 'EU AI Act Art. 73 death of a person (10 days)', hours: 10 * 24 },
  eu_ai_act_art73_widespread: { label: 'EU AI Act Art. 73 widespread or critical infrastructure (2 days)', hours: 2 * 24 },
  ca_sb53_critical: { label: 'California SB 53 critical safety incident (15 days)', hours: 15 * 24 },
  ca_sb53_imminent: { label: 'California SB 53 imminent risk of death or serious injury (24 hours)', hours: 24 },
  other: { label: 'Other regulator or contractual deadline', hours: 0 }
};

const ANONYMOUS_ACTOR: Actor = { type: 'system', id: 'anonymous-reporter', name: 'Anonymous reporter' };

const reportBody = z.object({
  agent_id: z.string().uuid().nullable().optional(),
  agent_hint: z.string().trim().max(200).nullable().optional(),
  category: z.enum(INCIDENT_CATEGORIES),
  severity: z.enum(INCIDENT_SEVERITIES).default('medium'),
  summary: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(20000),
  occurred_on: z.string().date().nullable().optional()
});

export const incidentRef = (seq: number) => `AIR-${String(seq).padStart(4, '0')}`;
const receiptCode = () => randomToken(12).replace(/[-_]/g, 'x');

async function channelFor(slug: string): Promise<{ tenant_id: string; name: string } | null> {
  const t = await withTx((db) => one(db, `SELECT tenant_id, name, settings, status FROM tenant WHERE slug = $1`, [slug]));
  if (!t || t.status !== 'active' || t.settings?.anonymous_incident_reporting === false) return null;
  return { tenant_id: t.tenant_id, name: t.name };
}

async function insertReport(db: Db, tenantId: string, b: z.infer<typeof reportBody>, reporter: { anonymous: boolean; reporterId: string | null; source: 'in_app' | 'public_form' }) {
  // Agent ids from the public form are only kept when they exist in this tenant.
  let agentId: string | null = null;
  if (b.agent_id) agentId = (await one(db, `SELECT agent_id FROM agent WHERE agent_id = $1`, [b.agent_id]))?.agent_id ?? null;
  await db.query(`SELECT pg_advisory_xact_lock(727301, hashtext($1))`, [tenantId]);
  const seq = Number((await one(db, `SELECT coalesce(max(seq), 0) + 1 AS n FROM ai_incident_report`))!.n);
  const receipt = receiptCode();
  const row = await one(db, `INSERT INTO ai_incident_report (tenant_id, seq, agent_id, agent_hint, category, severity, summary, description, occurred_on,
      anonymous, reporter_id, source, receipt_hash, triage_due_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now() + ($14 || ' days')::interval) RETURNING report_id, seq, status, created_at`,
    [tenantId, seq, agentId, b.agent_hint || null, b.category, b.severity, b.summary, b.description, b.occurred_on ?? null,
      reporter.anonymous, reporter.reporterId, reporter.source, sha256(receipt), ['critical', 'high'].includes(b.severity) ? '2' : '7']);
  const ref = incidentRef(row.seq);
  await notify(db, tenantId, {
    kind: 'finding', role: 'governance_lead', severity: b.severity,
    title: `AI incident report ${ref}: ${b.summary}`, body: reporter.anonymous ? 'Submitted anonymously' : 'Submitted in the app',
    link: `/compliance?tab=incidents&report=${row.report_id}`, subjectType: 'ai_incident_report', subjectId: row.report_id
  });
  return { report_id: row.report_id, ref, status: row.status, receipt, created_at: row.created_at };
}

function present(r: any) {
  const { receipt_hash: _h, ...rest } = r;
  return { ...rest, ref: incidentRef(r.seq), reporter_id: r.anonymous ? null : r.reporter_id };
}

export function incidentRoutes(r: Router) {
  // ---- Public, unauthenticated: the anonymous form ----
  r.route('GET', '/v1/public/incident-reporting/:tenant', null, async (ctx) => {
    const t = await channelFor(ctx.params.tenant);
    if (!t) throw notFound('Incident reporting form');
    return { tenant_name: t.name, categories: INCIDENT_CATEGORIES, severities: INCIDENT_SEVERITIES };
  }, { public: true });

  r.route('POST', '/v1/public/incident-reports', null, async (ctx) => {
    const b = ctx.body(reportBody.extend({ tenant: z.string().trim().min(1).max(100) }));
    const t = await channelFor(b.tenant);
    if (!t) throw notFound('Incident reporting form');
    const out = await withTenant(t.tenant_id, async (db) => {
      const rep = await insertReport(db, t.tenant_id, b, { anonymous: true, reporterId: null, source: 'public_form' });
      await audit(db, t.tenant_id, ANONYMOUS_ACTOR, { action: 'incident_report.submitted', subjectType: 'ai_incident_report', subjectId: rep.report_id, payload: { category: b.category, severity: b.severity, anonymous: true } });
      return rep;
    });
    ctx.reply.code(201);
    return { ref: out.ref, status: out.status, receipt: out.receipt, created_at: out.created_at };
  }, { public: true, bodyLimit: 64 * 1024 });

  // Status lookup by receipt code. POST keeps the code out of URLs and access logs.
  r.route('POST', '/v1/public/incident-reports/status', null, async (ctx) => {
    const b = ctx.body(z.object({ tenant: z.string().trim().min(1).max(100), receipt: z.string().trim().min(8).max(64) }));
    const t = await channelFor(b.tenant);
    if (!t) throw notFound('Incident report');
    const row = await withTenant(t.tenant_id, (db) => one(db, `SELECT seq, status, reporter_note, created_at, updated_at FROM ai_incident_report WHERE receipt_hash = $1`, [sha256(b.receipt)]));
    if (!row) throw notFound('Incident report');
    return { ref: incidentRef(row.seq), status: row.status, reporter_note: row.reporter_note, created_at: row.created_at, updated_at: row.updated_at };
  }, { public: true });

  // ---- Authenticated ----
  // Named report from a signed-in user. Anonymous reports from the app use the public route.
  r.route('POST', '/v1/incident-reports', null, async (ctx) => {
    const b = ctx.body(reportBody);
    if (ctx.p.kind !== 'user') throw badRequest('Only people can file named incident reports');
    const out = await ctx.tx(async (db) => {
      const rep = await insertReport(db, ctx.tenantId, b, { anonymous: false, reporterId: ctx.p.id, source: 'in_app' });
      await ctx.audit(db, { action: 'incident_report.submitted', subjectType: 'ai_incident_report', subjectId: rep.report_id, payload: { category: b.category, severity: b.severity, anonymous: false } });
      return rep;
    });
    ctx.reply.code(201);
    return out;
  });

  r.route('GET', '/v1/incident-reports', 'compliance:read', async (ctx) => {
    const q = ctx.query(z.object({ status: z.string().optional(), agent_id: z.string().uuid().optional() }));
    return ctx.tx(async (db) => {
      const params: unknown[] = [];
      const where: string[] = [];
      const scope = buScope(ctx.p, 'compliance:read');
      // Reviewers limited to some business units see reports about their agents only.
      if (scope !== null) { params.push(scope); where.push(`a.bu_id = ANY($${params.length}::uuid[])`); }
      if (q.status) {
        const st = q.status.split(',').filter((s) => (INCIDENT_STATUSES as readonly string[]).includes(s));
        params.push(st); where.push(`r.status = ANY($${params.length}::text[])`);
      }
      if (q.agent_id) { params.push(q.agent_id); where.push(`r.agent_id = $${params.length}`); }
      const rows = await many(db, `SELECT r.*, a.name AS agent_name, u.display_name AS reporter_name,
          (r.status NOT IN ('resolved','dismissed') AND ((r.status = 'new' AND r.triage_due_at < now()) OR (r.regulator_due_at < now() AND r.regulator_notified_at IS NULL))) AS overdue
        FROM ai_incident_report r LEFT JOIN agent a ON a.agent_id = r.agent_id
        LEFT JOIN app_user u ON NOT r.anonymous AND u.user_id::text = r.reporter_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.created_at DESC LIMIT 500`, params);
      const items = rows.map((x) => ({ ...present(x), reporter_name: x.anonymous ? null : x.reporter_name }));
      return {
        items,
        counts: {
          open: items.filter((x) => !['resolved', 'dismissed'].includes(x.status)).length,
          overdue: items.filter((x) => x.overdue).length,
          anonymous: items.filter((x) => x.anonymous).length
        },
        regulator_deadlines: Object.entries(REGULATOR_DEADLINES).map(([key, v]) => ({ key, ...v }))
      };
    });
  });

  r.route('PATCH', '/v1/incident-reports/:id', 'compliance:write', async (ctx) => {
    const b = ctx.body(z.object({
      status: z.enum(INCIDENT_STATUSES).optional(),
      severity: z.enum(INCIDENT_SEVERITIES).optional(),
      agent_id: z.string().uuid().nullable().optional(),
      assignee_id: z.string().max(100).nullable().optional(),
      regulator: z.string().max(60).nullable().optional(),
      regulator_due_at: z.string().datetime({ offset: true }).nullable().optional(),
      regulator_notified: z.boolean().optional(),
      resolution: z.string().max(20000).nullable().optional(),
      reporter_note: z.string().max(2000).nullable().optional()
    }));
    return ctx.tx(async (db) => {
      const cur = await one(db, `SELECT * FROM ai_incident_report WHERE report_id::text = $1`, [ctx.params.id]);
      if (!cur) throw notFound('Incident report');
      if (buScope(ctx.p, 'compliance:write') !== null) {
        const a = cur.agent_id ? await one(db, `SELECT bu_id FROM agent WHERE agent_id = $1`, [cur.agent_id]) : null;
        if (!a || !buScope(ctx.p, 'compliance:write')!.includes(a.bu_id)) throw notFound('Incident report');
      }
      if ((b.status === 'resolved' || b.status === 'dismissed') && !(b.resolution ?? cur.resolution)?.trim()) throw badRequest('Record a resolution before closing the report');
      const sets: string[] = [];
      const params: unknown[] = [cur.report_id];
      const set = (col: string, v: unknown, cast = '') => { params.push(v); sets.push(`${col} = $${params.length}${cast}`); };
      if (b.status) set('status', b.status);
      if (b.severity) set('severity', b.severity);
      if (b.agent_id !== undefined) {
        if (b.agent_id && !(await one(db, `SELECT 1 FROM agent WHERE agent_id = $1`, [b.agent_id]))) throw notFound('Agent');
        set('agent_id', b.agent_id);
      }
      if (b.assignee_id !== undefined) set('assignee_id', b.assignee_id);
      if (b.regulator !== undefined) {
        set('regulator', b.regulator);
        const preset = b.regulator ? REGULATOR_DEADLINES[b.regulator] : undefined;
        if (b.regulator_due_at === undefined && preset?.hours) { params.push(preset.hours); sets.push(`regulator_due_at = now() + ($${params.length} || ' hours')::interval`); }
        if (!b.regulator) sets.push('regulator_due_at = NULL');
      }
      if (b.regulator_due_at !== undefined) set('regulator_due_at', b.regulator_due_at, '::timestamptz');
      if (b.regulator_notified !== undefined) sets.push(b.regulator_notified ? 'regulator_notified_at = coalesce(regulator_notified_at, now())' : 'regulator_notified_at = NULL');
      if (b.resolution !== undefined) set('resolution', b.resolution);
      if (b.reporter_note !== undefined) set('reporter_note', b.reporter_note);
      if (!sets.length) return present(cur);
      const row = await one(db, `UPDATE ai_incident_report SET ${sets.join(', ')} WHERE report_id = $1 RETURNING *`, params);
      await ctx.audit(db, { action: 'incident_report.updated', subjectType: 'ai_incident_report', subjectId: cur.report_id, payload: { changes: Object.keys(b), status: row.status } });
      return present(row);
    });
  });
}
