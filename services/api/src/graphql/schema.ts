import { buildSchema, graphql, parse, validate, specifiedRules, type ValidationContext, GraphQLError, Kind, type ASTNode } from 'graphql';
import { z } from 'zod';
import type { Router } from '../http/app.js';
import { many, one } from '../db/pool.js';
import { badRequest } from '../lib/errors.js';
import { buScope, can, type Principal } from '../auth/rbac.js';
import { scopeClause } from '../domain/registry/routes.js';

/** Read-only GraphQL API (section 9.1) for dashboards and BI tools. Depth is limited to 6. */
const sdl = /* GraphQL */ `
  type Query {
    agents(state: String, platform: String, first: Int = 50, after: String): AgentConnection!
    agent(id: ID!): Agent
    findings(status: String = "open", first: Int = 50): [Finding!]!
    recommendations(first: Int = 20): [Recommendation!]!
    valueTrend(months: Int = 12): [ValuePoint!]!
  }
  type AgentConnection { nodes: [Agent!]!, endCursor: String }
  type Agent {
    id: ID!, slug: String!, name: String!, platform: String!, category: String!, lifecycleState: String!, riskTier: Int!, riskScore: Float!
    autonomyLevel: Int!, integrationDepth: String!, businessUnit: String, owner: String, tools: [String!]!, models: [String!]!
    contract: Contract, value(period: String): Value, findings: [Finding!]!, versions: [Version!]!
  }
  type Contract { id: ID!, version: Int!, status: String!, outcomeStatement: String!, targetNetValueMonthly: Float!, costCapMonthly: Float, currency: String!, attributionMethod: String! }
  type Value { period: String!, benefit: Float!, cost: Float!, netValue: Float!, confidence: Float }
  type Finding { id: ID!, type: String!, severity: String!, title: String!, detail: String!, status: String!, detectedAt: String!, agent: Agent }
  type Recommendation { id: ID!, title: String!, playbook: String!, expectedDeltaValue: Float!, confidence: Float!, effort: String!, status: String!, agent: Agent }
  type Version { version: Int!, reason: String, createdAt: String! }
  type ValuePoint { period: String!, benefit: Float!, cost: Float!, netValue: Float! }
`;
const schema = buildSchema(sdl);
const MAX_DEPTH = 6;

function depthRule(ctx: ValidationContext) {
  const check = (node: ASTNode, depth: number): void => {
    if (depth > MAX_DEPTH) { ctx.reportError(new GraphQLError(`Query depth exceeds ${MAX_DEPTH}`)); return; }
    const sel = (node as any).selectionSet;
    if (!sel) return;
    for (const s of sel.selections) check(s, s.kind === Kind.FIELD ? depth + 1 : depth);
  };
  return { OperationDefinition(node: any) { check(node, 0); } };
}

interface Gctx { p: Principal; tx: <T>(fn: (db: any) => Promise<T>) => Promise<T> }

const agentFields = (a: any) => ({
  id: a.agent_id, slug: a.slug, name: a.name, platform: a.platform, category: a.category, lifecycleState: a.lifecycle_state, riskTier: a.risk_tier, riskScore: Number(a.risk_score),
  autonomyLevel: a.autonomy_level, integrationDepth: a.integration_depth, businessUnit: a.bu_name ?? null, owner: a.owner_name ?? null, tools: a.tools ?? [], models: a.models ?? [],
  contract: async (_: unknown, g: Gctx) => {
    if (!can(g.p, 'contracts:read')) return null;
    const c = await g.tx((db) => one(db, `SELECT * FROM intent_contract WHERE agent_id = $1 AND status = 'approved'`, [a.agent_id]));
    return c && { id: c.contract_id, version: c.version, status: c.status, outcomeStatement: c.outcome_statement, targetNetValueMonthly: Number(c.target_net_value_monthly), costCapMonthly: c.cost_cap_monthly == null ? null : Number(c.cost_cap_monthly), currency: c.currency, attributionMethod: c.attribution_method };
  },
  value: async ({ period }: { period?: string }, g: Gctx) => {
    if (!can(g.p, 'ledger:read')) return null;
    const p = period ?? new Date().toISOString().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(p)) throw new GraphQLError('period must be YYYY-MM');
    const v = await g.tx((db) => one(db, `SELECT coalesce(sum(benefit),0) AS b, coalesce(sum(cost_total),0) AS c, coalesce(sum(net_value),0) AS n, avg(confidence) AS conf FROM value_snapshot WHERE agent_id = $1 AND to_char(period_date, 'YYYY-MM') = $2`, [a.agent_id, p]));
    return { period: p, benefit: Number(v.b), cost: Number(v.c), netValue: Number(v.n), confidence: v.conf == null ? null : Number(v.conf) };
  },
  findings: async (_: unknown, g: Gctx) => can(g.p, 'findings:read') ? (await g.tx((db) => many(db, `SELECT * FROM finding WHERE agent_id = $1 AND status IN ('open','acknowledged') ORDER BY detected_at DESC LIMIT 50`, [a.agent_id]))).map(findingFields) : [],
  versions: async (_: unknown, g: Gctx) => (await g.tx((db) => many(db, `SELECT version_no, change_reason, valid_from AS created_at FROM agent_version WHERE agent_id = $1 ORDER BY version_no DESC LIMIT 50`, [a.agent_id]))).map((v) => ({ version: v.version_no, reason: v.change_reason, createdAt: new Date(v.created_at).toISOString() }))
});
const agentById = (id: string, g: Gctx) => g.tx(async (db) => {
  const params: unknown[] = [id];
  const a = await one(db, `SELECT a.*, bu.name AS bu_name, p.display_name AS owner_name FROM agent a LEFT JOIN business_unit bu ON bu.bu_id = a.bu_id LEFT JOIN person p ON p.person_id = a.owner_id
    WHERE a.agent_id = $1 AND ${scopeClause(buScope(g.p, 'agents:read'), params)}`, params);
  return a ? agentFields(a) : null;
});
const findingFields = (f: any) => ({ id: f.finding_id, type: f.type, severity: f.severity, title: f.title, detail: f.detail, status: f.status, detectedAt: new Date(f.detected_at).toISOString(),
  agent: (_: unknown, g: Gctx) => (f.agent_id ? agentById(f.agent_id, g) : null) });

const root = {
  agents: async ({ state, platform, first, after }: any, g: Gctx) => {
    const lim = Math.min(Math.max(first ?? 50, 1), 200);
    const params: unknown[] = [];
    const where = [scopeClause(buScope(g.p, 'agents:read'), params)];
    if (state) where.push(`a.lifecycle_state = $${params.push(state)}`);
    if (platform) where.push(`a.platform = $${params.push(platform)}`);
    if (after) where.push(`a.agent_id > $${params.push(Buffer.from(after, 'base64url').toString())}`);
    const rows = await g.tx((db) => many(db, `SELECT a.*, bu.name AS bu_name, p.display_name AS owner_name FROM agent a LEFT JOIN business_unit bu ON bu.bu_id = a.bu_id LEFT JOIN person p ON p.person_id = a.owner_id
      WHERE ${where.join(' AND ')} ORDER BY a.agent_id LIMIT ${lim}`, params));
    return { nodes: rows.map(agentFields), endCursor: rows.length === lim ? Buffer.from(rows[rows.length - 1].agent_id).toString('base64url') : null };
  },
  agent: ({ id }: { id: string }, g: Gctx) => agentById(id, g),
  findings: async ({ status, first }: any, g: Gctx) => {
    if (!can(g.p, 'findings:read')) return [];
    const params: unknown[] = [status ?? 'open'];
    return (await g.tx((db) => many(db, `SELECT f.* FROM finding f LEFT JOIN agent a ON a.agent_id = f.agent_id WHERE f.status = $1 AND (f.agent_id IS NULL OR ${scopeClause(buScope(g.p, 'findings:read'), params)}) ORDER BY f.detected_at DESC LIMIT ${Math.min(first ?? 50, 200)}`, params))).map(findingFields);
  },
  recommendations: async ({ first }: any, g: Gctx) => {
    if (!can(g.p, 'recommendations:read')) return [];
    const rows = await g.tx((db) => many(db, `SELECT * FROM recommendation WHERE status = 'open' ORDER BY rank_score DESC LIMIT ${Math.min(first ?? 20, 100)}`));
    return rows.map((r) => ({ id: r.rec_id, title: r.title, playbook: r.playbook, expectedDeltaValue: Number(r.expected_delta_value), confidence: Number(r.confidence), effort: r.effort, status: r.status, agent: (_: unknown, g2: Gctx) => (r.agent_id ? agentById(r.agent_id, g2) : null) }));
  },
  valueTrend: async ({ months }: any, g: Gctx) => {
    if (!can(g.p, 'ledger:read')) return [];
    const params: unknown[] = [Math.min(Math.max(months ?? 12, 1), 36)];
    const rows = await g.tx((db) => many(db, `SELECT to_char(date_trunc('month', s.period_date), 'YYYY-MM') AS period, sum(s.benefit) AS b, sum(s.cost_total) AS c, sum(s.net_value) AS n
      FROM value_snapshot s JOIN agent a ON a.agent_id = s.agent_id WHERE s.period_date >= date_trunc('month', now()) - make_interval(months => $1 - 1) AND ${scopeClause(buScope(g.p, 'ledger:read'), params)} GROUP BY 1 ORDER BY 1`, params));
    return rows.map((r) => ({ period: r.period, benefit: Number(r.b), cost: Number(r.c), netValue: Number(r.n) }));
  }
};

export function graphqlRoutes(r: Router) {
  r.route('POST', '/v1/graphql', 'agents:read', async (ctx) => {
    const b = ctx.body(z.object({ query: z.string().max(20_000), variables: z.record(z.string(), z.unknown()).optional(), operationName: z.string().optional() }));
    if (/\bmutation\b/.test(b.query)) throw badRequest('The GraphQL API is read-only; use the REST API to make changes');
    let doc;
    try { doc = parse(b.query); } catch (e: any) { return { errors: [{ message: e.message }] }; }
    const errors = validate(schema, doc, [...specifiedRules, depthRule]);
    if (errors.length) return { errors: errors.map((e) => ({ message: e.message })) };
    return graphql({ schema, source: b.query, rootValue: root, contextValue: { p: ctx.p, tx: ctx.tx } satisfies Gctx, variableValues: b.variables, operationName: b.operationName });
  });
}
