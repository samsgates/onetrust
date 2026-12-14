import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * ClickHouse resolves SELECT aliases inside WHERE. A query such as
 *   SELECT max(ts) AS ts ... WHERE ts >= now() - ...
 * therefore filters on the aggregate and fails with ILLEGAL_AGGREGATION (Code 184), and
 *   SELECT toString(agent_id) AS agent_id ... WHERE agent_id = {id:UUID}
 * compares a String with a UUID and fails with NO_COMMON_TYPE (Code 386).
 * This test reads every telemetry query in src and fails if an alias in a SELECT shadows a
 * name its own WHERE uses. Put the row filter in a subquery, or pick a different alias.
 */

const SRC = join(import.meta.dirname, '..', 'src');
const AGENT_FILTER = ' AND has({agent_ids:Array(UUID)}, agent_id)';

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? tsFiles(p) : p.endsWith('.ts') ? [p] : [];
  });
}

/** Template literal body with ${...} replaced by the SQL it can contribute. */
function expand(tpl: string): string {
  return tpl.replace(/\$\{((?:[^{}]|\{[^{}]*\})*)\}/g, (_, expr: string) => {
    if (expr.trim().startsWith('agentFilter')) return AGENT_FILTER;
    const lits = [...expr.matchAll(/"([^"]*)"|'([^']*)'|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? m[3]).filter(Boolean);
    return ` ${lits.join(' ')} `;
  });
}

function telemetryQueries(): { loc: string; sql: string }[] {
  const out: { loc: string; sql: string }[] = [];
  for (const file of tsFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/telemetry\(\)\.query(?:<[^(]*?>)?\(\s*`((?:[^`\\]|\\.)*)`/g)) {
      out.push({ loc: `${relative(SRC, file)}:${text.slice(0, m.index).split('\n').length}`, sql: expand(m[1]) });
    }
  }
  return out;
}

/** Splits a query into SELECT levels: each level's own text with nested subqueries blanked out. */
function levels(sql: string): string[] {
  const found: string[] = [];
  const walk = (s: string) => {
    let own = '';
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '(' && /^\(\s*SELECT\b/i.test(s.slice(i))) {
        let depth = 0, j = i;
        for (; j < s.length; j++) { if (s[j] === '(') depth++; else if (s[j] === ')' && --depth === 0) break; }
        walk(s.slice(i + 1, j));
        own += ' (subquery) ';
        i = j;
      } else own += s[i];
    }
    found.push(own);
  };
  walk(sql);
  return found;
}

function shadowedAliases(sql: string): string[] {
  const hits = new Set<string>();
  for (const level of levels(sql)) {
    const clean = level.replace(/'(?:[^'\\]|\\.)*'/g, "''").replace(/\{\w+:[^}]+\}/g, '?');
    const where = clean.match(/\b(?:PRE)?WHERE\b([\s\S]*?)(?=\bGROUP\s+BY\b|\bORDER\s+BY\b|\bHAVING\b|\bLIMIT\b|$)/i)?.[1];
    if (!where) continue;
    for (const m of clean.matchAll(/([\w.]+(?:\([^()]*(?:\([^()]*\)[^()]*)*\))?)\s+AS\s+(\w+)/gi)) {
      const [, expr, alias] = m;
      if (expr === alias) continue;
      if (new RegExp(`\\b${alias}\\b`).test(where)) hits.add(alias);
    }
  }
  return [...hits];
}

describe('ClickHouse queries', () => {
  it('flags an alias that shadows a column used in WHERE', () => {
    expect(shadowedAliases(`SELECT decision_id, max(ts) AS ts FROM guardrail_events WHERE tenant_id = {tenant_id:UUID} AND ts >= now() GROUP BY decision_id`)).toEqual(['ts']);
    expect(shadowedAliases(`SELECT toString(agent_id) AS agent_id FROM e WHERE tenant_id = {tenant_id:UUID} AND agent_id != {a:UUID}`)).toEqual(['agent_id']);
    expect(shadowedAliases(`SELECT decision_id, max(ts) AS ts FROM (SELECT * FROM guardrail_events WHERE tenant_id = {tenant_id:UUID} AND ts >= now()) GROUP BY decision_id ORDER BY ts`)).toEqual([]);
  });

  it('finds the telemetry queries, including the live decisions feed', () => {
    const qs = telemetryQueries();
    expect(qs.length).toBeGreaterThan(30);
    expect(qs.some((q) => q.loc.startsWith('domain/telemetry/routes.ts') && q.sql.includes('FROM guardrail_events') && /max\((?:e\.)?ts\) AS ts/.test(q.sql))).toBe(true);
  });

  it('has no SELECT alias that shadows a name used in the same WHERE', () => {
    const bad = telemetryQueries().map((q) => ({ loc: q.loc, aliases: shadowedAliases(q.sql) })).filter((q) => q.aliases.length);
    expect(bad).toEqual([]);
  });
});
