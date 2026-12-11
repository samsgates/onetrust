import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { many, one } from '../../db/pool.js';
import { buScope } from '../../auth/rbac.js';
import { scopeClause, valueStatus } from '../registry/routes.js';
import { isoDate, monthRange, daysInMonth } from '../../lib/time.js';

export function dashboardRoutes(r: Router) {
  // Executive overview (S02): hero tiles, agents to act on, critical findings.
  r.route('GET', '/v1/overview', 'ledger:read', async (ctx) => {
    const q = ctx.query(z.object({ period: z.string().regex(/^\d{4}-\d{2}$/).default(isoDate(new Date()).slice(0, 7)), bu_id: z.string().uuid().optional() }));
    const m = monthRange(q.period);
    const prevPeriod = isoDate(new Date(Date.UTC(Number(q.period.slice(0, 4)), Number(q.period.slice(5, 7)) - 2, 1))).slice(0, 7);
    const pm = monthRange(prevPeriod);
    const params: unknown[] = [];
    const scope = [scopeClause(buScope(ctx.p, 'ledger:read'), params)];
    if (q.bu_id) scope.push(`a.bu_id = $${params.push(q.bu_id)}`);
    const where = scope.join(' AND ');
    return ctx.tx(async (db) => {
      const sum = async (from: string, to: string) => one(db, `SELECT round(coalesce(sum(s.benefit), 0), 2) AS benefit, round(coalesce(sum(s.cost_total), 0), 2) AS cost, round(coalesce(sum(s.net_value), 0), 2) AS net_value,
          round(coalesce(sum(s.target_daily), 0), 2) AS target, max(s.period_date) AS through,
          CASE WHEN sum(abs(s.net_value)) > 0 THEN round(sum(s.confidence * abs(s.net_value)) / sum(abs(s.net_value)), 2) END AS confidence
        FROM value_snapshot s JOIN agent a ON a.agent_id = s.agent_id WHERE s.period_date BETWEEN $${params.length + 1} AND $${params.length + 2} AND ${where}`, [...params, from, to]);
      const cur = await sum(m.from, m.to);
      const prev = await sum(pm.from, pm.to);
      const comp = await many(db, `SELECT key AS component, round(sum(value::numeric), 2) AS amount FROM value_snapshot s JOIN agent a ON a.agent_id = s.agent_id, jsonb_each_text(s.cost_by_component)
        WHERE s.period_date BETWEEN $${params.length + 1} AND $${params.length + 2} AND ${where} GROUP BY key`, [...params, m.from, m.to]);
      const agents = await one(db, `SELECT count(*)::int AS total, count(*) FILTER (WHERE lifecycle_state IN ('Active','Restricted'))::int AS active,
          count(*) FILTER (WHERE lifecycle_state IN ('Discovered','Intake'))::int AS in_intake,
          count(*) FILTER (WHERE EXISTS (SELECT 1 FROM intent_contract c WHERE c.agent_id = a.agent_id AND c.status = 'approved'))::int AS with_contract,
          count(*) FILTER (WHERE lifecycle_state = 'Discovered')::int AS unregistered, count(DISTINCT platform)::int AS platforms
        FROM agent a WHERE a.lifecycle_state <> 'Retired' AND ${where}`, params);
      const elapsed = cur?.through ? Number(String(cur.through).slice(8, 10)) : 0;
      const act = await many(db, `SELECT a.agent_id, a.name, a.platform, a.lifecycle_state, a.risk_tier, bu.name AS business_unit,
          round(coalesce(sum(s.net_value), 0), 2) AS net_value, round(coalesce(sum(s.target_daily), 0), 2) AS target, c.target_net_value_monthly,
          (SELECT r.title FROM recommendation r WHERE r.agent_id = a.agent_id AND r.status = 'open' ORDER BY r.rank_score DESC LIMIT 1) AS top_fix,
          (SELECT r.expected_delta_value FROM recommendation r WHERE r.agent_id = a.agent_id AND r.status = 'open' ORDER BY r.rank_score DESC LIMIT 1) AS fix_value,
          (SELECT count(*) FROM finding f WHERE f.agent_id = a.agent_id AND f.status = 'open' AND f.severity IN ('high','critical'))::int AS high_findings
        FROM agent a LEFT JOIN business_unit bu ON bu.bu_id = a.bu_id LEFT JOIN intent_contract c ON c.agent_id = a.agent_id AND c.status = 'approved'
        LEFT JOIN value_snapshot s ON s.agent_id = a.agent_id AND s.period_date BETWEEN $${params.length + 1} AND $${params.length + 2}
        WHERE a.lifecycle_state IN ('Active','Restricted','Approved','Paused') AND ${where}
        GROUP BY a.agent_id, bu.name, c.target_net_value_monthly
        HAVING coalesce(sum(s.net_value), 0) < 0.8 * coalesce(sum(s.target_daily), 0) OR (SELECT count(*) FROM finding f WHERE f.agent_id = a.agent_id AND f.status = 'open' AND f.severity IN ('high','critical')) > 0
        ORDER BY (coalesce(sum(s.target_daily), 0) - coalesce(sum(s.net_value), 0)) DESC LIMIT 8`, [...params, m.from, m.to]);
      const critical = await many(db, `SELECT f.finding_id, f.type, f.severity, f.title, f.detected_at, a.name AS agent_name, a.agent_id FROM finding f LEFT JOIN agent a ON a.agent_id = f.agent_id
        WHERE f.status = 'open' AND f.severity IN ('critical','high') AND (f.agent_id IS NULL OR ${where}) ORDER BY CASE f.severity WHEN 'critical' THEN 0 ELSE 1 END, f.detected_at DESC LIMIT 6`, params);
      const n = (v: unknown) => Number(v ?? 0);
      return {
        period: q.period, through: cur?.through ?? null, days_elapsed: elapsed, days_in_month: daysInMonth(q.period),
        net_value: { value: n(cur?.net_value), previous: n(prev?.net_value), target_to_date: n(cur?.target), pct_target: n(cur?.target) ? n(cur?.net_value) / n(cur?.target) : null, confidence: cur?.confidence == null ? null : n(cur.confidence) },
        benefit: { value: n(cur?.benefit), previous: n(prev?.benefit) },
        cost: { value: n(cur?.cost), previous: n(prev?.cost), by_component: Object.fromEntries(comp.map((c) => [c.component, n(c.amount)])) },
        agents, agents_to_act_on: act.map((a) => ({ ...a, status: valueStatus({ net_value: n(a.net_value), pct_target: n(a.target) ? n(a.net_value) / n(a.target) : null, lifecycle_state: a.lifecycle_state }) })), critical_findings: critical
      };
    });
  });

  // Inbox (S16): notifications addressed to me or my roles, plus pending approvals I can decide.
  r.route('GET', '/v1/inbox', 'notifications:read', async (ctx) => {
    const q = ctx.query(z.object({ kind: z.string().optional(), unread: z.coerce.boolean().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }));
    const roles = ctx.p.roles.map((r) => r.role);
    const params: unknown[] = [ctx.p.id, roles];
    const where = [`(n.user_id::text = $1 OR (n.user_id IS NULL AND n.role = ANY($2::text[])) OR (n.user_id IS NULL AND n.role IS NULL))`];
    if (q.kind) where.push(`n.kind = ANY($${params.push(q.kind.split(','))}::text[])`);
    if (q.unread) where.push('n.read_at IS NULL');
    return ctx.tx(async (db) => {
      const items = await many(db, `SELECT n.* FROM notification n WHERE ${where.join(' AND ')} ORDER BY n.created_at DESC LIMIT ${q.limit}`, params);
      const counts = await many(db, `SELECT kind, count(*) FILTER (WHERE read_at IS NULL)::int AS unread FROM notification n WHERE ${where[0]} GROUP BY kind`, [ctx.p.id, roles]);
      const approvals = await many(db, `SELECT r.request_id, r.title, r.subject_type, r.subject_id, r.agent_id, r.context, r.created_at, r.due_at, s.step_id, s.due_at AS step_due_at
        FROM approval_request r JOIN approval_step s ON s.request_id = r.request_id AND s.decision = 'pending'
        WHERE r.status = 'pending' AND (s.delegated_to::text = $1 OR (s.delegated_to IS NULL AND (s.approver_user_id::text = $1 OR s.approver_role = ANY($2::text[]) OR 'tenant_admin' = ANY($2::text[]))))
          AND s.step_order = (SELECT min(step_order) FROM approval_step x WHERE x.request_id = r.request_id AND x.decision = 'pending')
        ORDER BY coalesce(s.due_at, r.due_at) NULLS LAST LIMIT 100`, [ctx.p.id, roles]);
      return { items, counts, approvals };
    });
  });
  r.route('POST', '/v1/inbox/read', 'notifications:read', async (ctx) => {
    const b = ctx.body(z.object({ ids: z.array(z.string().uuid()).max(500).optional(), all: z.boolean().default(false) }));
    return ctx.tx(async (db) => {
      const r = b.all
        ? await db.query(`UPDATE notification SET read_at = now() WHERE read_at IS NULL AND (user_id::text = $1 OR (user_id IS NULL AND role = ANY($2::text[])))`, [ctx.p.id, ctx.p.roles.map((x) => x.role)])
        : await db.query(`UPDATE notification SET read_at = now() WHERE notification_id = ANY($1::uuid[]) AND read_at IS NULL`, [b.ids ?? []]);
      return { updated: r.rowCount };
    });
  });

  // Global search (Ctrl K): agents, policies, intake items, connectors.
  r.route('GET', '/v1/search', 'agents:read', async (ctx) => {
    const q = ctx.query(z.object({ q: z.string().min(1).max(200) }));
    const params: unknown[] = [q.q];
    const scope = scopeClause(buScope(ctx.p, 'agents:read'), params);
    return ctx.tx(async (db) => ({
      agents: await many(db, `SELECT a.agent_id AS id, a.name, a.platform, a.lifecycle_state FROM agent a WHERE (a.name ILIKE '%' || $1 || '%' OR a.slug ILIKE '%' || $1 || '%' OR a.search @@ websearch_to_tsquery('english', $1)) AND ${scope}
        ORDER BY similarity(a.name, $1) DESC LIMIT 8`, params),
      policies: await many(db, `SELECT policy_id AS id, key, name FROM policy WHERE key ILIKE '%' || $1 || '%' OR name ILIKE '%' || $1 || '%' LIMIT 5`, [q.q]),
      intake: await many(db, `SELECT item_id AS id, 'INT-' || ref_no AS ref, title, stage FROM intake_item WHERE title ILIKE '%' || $1 || '%' OR ('INT-' || ref_no) ILIKE '%' || $1 || '%' LIMIT 5`, [q.q]),
      connectors: await many(db, `SELECT connector_id AS id, name, kind FROM connector WHERE name ILIKE '%' || $1 || '%' LIMIT 5`, [q.q])
    }));
  });
}
