import { buildSchema, execute, parse, validate, specifiedRules, type ValidationContext, GraphQLError, Kind, type ASTNode } from 'graphql';
import { z } from 'zod';
import type { Router } from '../http/app.js';
import { many, one, type Db } from '../db/pool.js';
import { badRequest } from '../lib/errors.js';
import { isUuid } from '../lib/uuid.js';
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
const MAX_FIELDS = 250;

function depthAndComplexityRule(ctx: ValidationContext) {
  let fieldCount = 0;
  let complexityReported = false;
  const check = (node: ASTNode, depth: number, visitedFragments: Set<string>): void => {
    if (depth > MAX_DEPTH) { ctx.reportError(new GraphQLError(`Query depth exceeds ${MAX_DEPTH}`)); return; }
    const sel = (node as any).selectionSet;
    if (!sel) return;
    for (const s of sel.selections) {
      if (s.kind === Kind.FIELD) {
        if (++fieldCount > MAX_FIELDS && !complexityReported) {
          complexityReported = true;
          ctx.reportError(new GraphQLError(`Query exceeds maximum field count of ${MAX_FIELDS}`));
          return;
        }
        check(s, depth + 1, visitedFragments);
      } else if (s.kind === Kind.INLINE_FRAGMENT) {
        check(s, depth, visitedFragments);
      } else if (s.kind === Kind.FRAGMENT_SPREAD) {
        const fragName = s.name.value;
        if (visitedFragments.has(fragName)) continue;
        const frag = ctx.getFragment(fragName);
        if (frag) {
          const nextVisited = new Set(visitedFragments);
          nextVisited.add(fragName);
          check(frag, depth, nextVisited);
        }
      }
    }
  };
  return { OperationDefinition(node: any) { check(node, 0, new Set()); } };
}

interface Gctx { p: Principal; db: Db; agentCache: Map<string, Promise<any>> }

const agentFields = (a: any) => ({
  id: a.agent_id, slug: a.slug, name: a.name, platform: a.platform, category: a.category, lifecycleState: a.lifecycle_state, riskTier: a.risk_tier, riskScore: Number(a.risk_score),
  autonomyLevel: a.autonomy_level, integrationDepth: a.integration_depth, businessUnit: a.bu_name ?? null, owner: a.owner_name ?? null, tools: a.tools ?? [], models: a.models ?? [],
  contract: async (_: unknown, g: Gctx) => {
    if (!can(g.p, 'contracts:read')) return null;
    const c = await one(g.db, `SELECT * FROM intent_contract WHERE agent_id = $1 AND status = 'approved'`, [a.agent_id]);
    return c && { id: c.contract_id, version: c.version, status: c.status, outcomeStatement: c.outcome_statement, targetNetValueMonthly: Number(c.target_net_value_monthly), costCapMonthly: c.cost_cap_monthly == null ? null : Number(c.cost_cap_monthly), currency: c.currency, attributionMethod: c.attribution_method };
  },
  value: async ({ period }: { period?: string }, g: Gctx) => {
    if (!can(g.p, 'ledger:read')) return null;
    const p = period ?? new Date().toISOString().slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(p)) throw new GraphQLError('period must be YYYY-MM');
    const from = `${p}-01`;
    const v = await one(g.db,
      `SELECT coalesce(sum(benefit),0) AS b, coalesce(sum(cost_total),0) AS c, coalesce(sum(net_value),0) AS n, avg(confidence) AS conf
       FROM value_snapshot WHERE agent_id = $1 AND period_date >= $2::date AND period_date < ($2::date + interval '1 month')`,
      [a.agent_id, from]);
    return { period: p, benefit: Number(v.b), cost: Number(v.c), netValue: Number(v.n), confidence: v.conf == null ? null : Number(v.conf) };
  },
  findings: async (_: unknown, g: Gctx) => can(g.p, 'findings:read')
    ? (await many(g.db, `SELECT * FROM finding WHERE agent_id = $1 AND status IN ('open','acknowledged') ORDER BY detected_at DESC LIMIT 50`, [a.agent_id])).map(findingFields) : [],
  versions: async (_: unknown, g: Gctx) => (await many(g.db, `SELECT version_no, change_reason, valid_from AS created_at FROM agent_version WHERE agent_id = $1 ORDER BY version_no DESC LIMIT 50`, [a.agent_id]))
    .map((v) => ({ version: v.version_no, reason: v.change_reason, createdAt: new Date(v.created_at).toISOString() }))
});

const agentById = (id: string, g: Gctx) => {
  if (!isUuid(id)) return Promise.resolve(null);
  let p = g.agentCache.get(id);
  if (!p) {
    const params: unknown[] = [id];
    p = one(g.db, `SELECT a.*, bu.name AS bu_name, p.display_name AS owner_name FROM agent a LEFT JOIN business_unit bu ON bu.bu_id = a.bu_id LEFT JOIN person p ON p.person_id = a.owner_id
      WHERE a.agent_id = $1 AND ${scopeClause(buScope(g.p, 'agents:read'), params)}`, params).then((a) => (a ? agentFields(a) : null));
    g.agentCache.set(id, p);
  }
  return p;
};

const findingFields = (f: any) => ({
  id: f.finding_id, type: f.type, severity: f.severity, title: f.title, detail: f.detail, status: f.status, detectedAt: new Date(f.detected_at).toISOString(),
  agent: (_: unknown, g: Gctx) => (f.agent_id ? agentById(f.agent_id, g) : null)
});

const root = {
  agents: async ({ state, platform, first, after }: any, g: Gctx) => {
    const lim = Math.min(Math.max(first ?? 50, 1), 200);
    const params: unknown[] = [];
    const where = [scopeClause(buScope(g.p, 'agents:read'), params)];
    if (state) where.push(`a.lifecycle_state = $${params.push(state)}`);
    if (platform) where.push(`a.platform = $${params.push(platform)}`);
    if (after) {
      const decoded = Buffer.from(after, 'base64url').toString();
      if (!isUuid(decoded)) throw new GraphQLError('Invalid pagination cursor');
      where.push(`a.agent_id > $${params.push(decoded)}::uuid`);
    }
    const rows = await many(g.db,
      `SELECT a.*, bu.name AS bu_name, p.display_name AS owner_name FROM agent a LEFT JOIN business_unit bu ON bu.bu_id = a.bu_id LEFT JOIN person p ON p.person_id = a.owner_id
       WHERE ${where.join(' AND ')} ORDER BY a.agent_id LIMIT $${params.push(lim + 1)}`, params);
    const hasMore = rows.length > lim;
    const page = hasMore ? rows.slice(0, lim) : rows;
    return { nodes: page.map(agentFields), endCursor: hasMore ? Buffer.from(page[page.length - 1].agent_id).toString('base64url') : null };
  },
  agent: ({ id }: { id: string }, g: Gctx) => agentById(id, g),
  findings: async ({ status, first }: any, g: Gctx) => {
    if (!can(g.p, 'findings:read')) return [];
    const lim = Math.min(Math.max(first ?? 50, 1), 200);
    const params: unknown[] = [status ?? 'open'];
    const scope = scopeClause(buScope(g.p, 'findings:read'), params);
    return (await many(g.db,
      `SELECT f.* FROM finding f LEFT JOIN agent a ON a.agent_id = f.agent_id
       WHERE f.status = $1 AND (f.agent_id IS NULL OR ${scope})
       ORDER BY f.detected_at DESC LIMIT $${params.push(lim)}`, params)).map(findingFields);
  },
  recommendations: async ({ first }: any, g: Gctx) => {
    if (!can(g.p, 'recommendations:read')) return [];
    const lim = Math.min(Math.max(first ?? 20, 1), 100);
    const params: unknown[] = [];
    const scope = scopeClause(buScope(g.p, 'recommendations:read'), params);
    const rows = await many(g.db,
      `SELECT r.* FROM recommendation r LEFT JOIN agent a ON a.agent_id = r.agent_id
       WHERE r.status = 'open' AND (r.agent_id IS NULL OR ${scope})
       ORDER BY r.rank_score DESC LIMIT $${params.push(lim)}`, params);
    return rows.map((r) => ({ id: r.rec_id, title: r.title, playbook: r.playbook, expectedDeltaValue: Number(r.expected_delta_value), confidence: Number(r.confidence), effort: r.effort, status: r.status, agent: (_: unknown, g2: Gctx) => (r.agent_id ? agentById(r.agent_id, g2) : null) }));
  },
  valueTrend: async ({ months }: any, g: Gctx) => {
    if (!can(g.p, 'ledger:read')) return [];
    const params: unknown[] = [Math.min(Math.max(months ?? 12, 1), 36)];
    const rows = await many(g.db, `SELECT to_char(date_trunc('month', s.period_date), 'YYYY-MM') AS period, sum(s.benefit) AS b, sum(s.cost_total) AS c, sum(s.net_value) AS n
      FROM value_snapshot s JOIN agent a ON a.agent_id = s.agent_id WHERE s.period_date >= date_trunc('month', now()) - make_interval(months => $1 - 1) AND ${scopeClause(buScope(g.p, 'ledger:read'), params)} GROUP BY 1 ORDER BY 1`, params);
    return rows.map((r) => ({ period: r.period, benefit: Number(r.b), cost: Number(r.c), netValue: Number(r.n) }));
  }
};

export function graphqlRoutes(r: Router) {
  r.route('POST', '/v1/graphql', 'agents:read', async (ctx) => {
    const b = ctx.body(z.object({ query: z.string().max(20_000), variables: z.record(z.string(), z.unknown()).optional(), operationName: z.string().optional() }));
    let doc;
    try { doc = parse(b.query); } catch (e: any) { return { errors: [{ message: e.message }] }; }
    const hasNonQuery = doc.definitions.some((d) => d.kind === Kind.OPERATION_DEFINITION && d.operation !== 'query');
    if (hasNonQuery) throw badRequest('The GraphQL API is read-only; use the REST API to make changes');
    const errors = validate(schema, doc, [...specifiedRules, depthAndComplexityRule]);
    if (errors.length) return { errors: errors.map((e) => ({ message: e.message })) };
    // Run the entire read-only query inside a single tenant transaction to prevent N+1 DB pool exhaustion.
    return ctx.tx(async (db) => execute({
      schema, document: doc, rootValue: root,
      contextValue: { p: ctx.p, db, agentCache: new Map() } satisfies Gctx,
      variableValues: b.variables, operationName: b.operationName
    }));
  });
}
