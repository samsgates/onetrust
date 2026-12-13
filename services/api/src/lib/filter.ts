import { badRequest } from './errors.js';
import { isUuid } from './uuid.js';

/**
 * Small filter expression language (section 9.1), compiled to parameterised SQL.
 *   filter=risk_tier le 2 and platform eq 'copilot_studio'
 *   filter=(state eq 'Active' or state eq 'Restricted') and not name contains 'test'
 *   filter=category in ('TASK','AUTO')
 * Only whitelisted fields are accepted, so user input never reaches SQL as identifiers.
 */
export type FieldType = 'text' | 'number' | 'bool' | 'date' | 'uuid' | 'text[]';
export interface FieldSpec { column: string; type: FieldType }

type Tok = { k: 'id' | 'str' | 'num' | 'lp' | 'rp' | 'comma'; v: string };

function lex(input: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < input.length) {
    const c = input[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '(') { toks.push({ k: 'lp', v: c }); i++; continue; }
    if (c === ')') { toks.push({ k: 'rp', v: c }); i++; continue; }
    if (c === ',') { toks.push({ k: 'comma', v: c }); i++; continue; }
    if (c === "'") {
      let s = '';
      i++;
      while (i < input.length) {
        if (input[i] === "'" && input[i + 1] === "'") { s += "'"; i += 2; continue; }
        if (input[i] === "'") break;
        s += input[i++];
      }
      if (input[i] !== "'") throw badRequest('Unterminated string in filter');
      i++;
      toks.push({ k: 'str', v: s });
      continue;
    }
    const num = /^-?\d+(\.\d+)?/.exec(input.slice(i));
    if (num) { toks.push({ k: 'num', v: num[0] }); i += num[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(input.slice(i));
    if (id) { toks.push({ k: 'id', v: id[0] }); i += id[0].length; continue; }
    throw badRequest(`Unexpected character '${c}' in filter`);
  }
  return toks;
}

const OPS: Record<string, string> = { eq: '=', ne: '<>', gt: '>', ge: '>=', lt: '<', le: '<=' };

export function compileFilter(
  input: string | undefined,
  fields: Record<string, FieldSpec>,
  params: unknown[]
): string | null {
  if (!input || !input.trim()) return null;
  if (input.length > 2000) throw badRequest('Filter is too long');
  const toks = lex(input);
  let p = 0;
  const peek = () => toks[p];
  const next = () => toks[p++];
  const kw = (w: string) => peek()?.k === 'id' && peek().v.toLowerCase() === w;

  const value = (spec: FieldSpec): unknown => {
    const t = next();
    if (!t) throw badRequest('Filter ended unexpectedly');
    if (t.k === 'id' && ['true', 'false'].includes(t.v)) return t.v === 'true';
    if (t.k === 'id' && t.v === 'null') return null;
    if (t.k === 'num') return Number(t.v);
    if (t.k === 'str') return t.v;
    throw badRequest(`Expected a value for ${spec.column}`);
  };
  const bind = (v: unknown, spec: FieldSpec) => {
    if (v === null) throw badRequest('Use eq null / ne null only');
    if (spec.type === 'number' && (typeof v !== 'number' || !Number.isFinite(v))) throw badRequest('Field expects a number');
    if (spec.type === 'bool' && typeof v !== 'boolean') throw badRequest('Field expects a boolean');
    if (spec.type === 'uuid' && (typeof v !== 'string' || !isUuid(v))) throw badRequest('Field expects a UUID');
    if (spec.type === 'date' && (typeof v !== 'string' || Number.isNaN(Date.parse(v)))) throw badRequest('Field expects a valid date');
    params.push(v);
    const cast = spec.type === 'uuid' ? '::uuid' : spec.type === 'date' ? '::timestamptz' : '';
    return `$${params.length}${cast}`;
  };

  const MAX_DEPTH = 16;
  const MAX_IN = 100;
  let depth = 0;

  const term = (): string => {
    if (++depth > MAX_DEPTH) throw badRequest('Filter expression is nested too deeply');
    try {
      if (kw('not')) { next(); return `NOT (${term()})`; }
      if (peek()?.k === 'lp') {
        next();
        const e = expr();
        if (next()?.k !== 'rp') throw badRequest('Missing ) in filter');
        return `(${e})`;
      }
      const f = next();
      if (!f || f.k !== 'id') throw badRequest('Expected a field name in filter');
      const spec = Object.hasOwn(fields, f.v) ? fields[f.v] : undefined;
      if (!spec) throw badRequest(`Unknown filter field '${f.v}'. Allowed: ${Object.keys(fields).join(', ')}`);
      const op = next();
      if (!op || op.k !== 'id') throw badRequest(`Expected an operator after ${f.v}`);
      const o = op.v.toLowerCase();
      if (Object.hasOwn(OPS, o)) {
        const v = value(spec);
        if (v === null) {
          if (o === 'eq') return `${spec.column} IS NULL`;
          if (o === 'ne') return `${spec.column} IS NOT NULL`;
        }
        if (spec.type === 'text[]') {
          if (o !== 'eq') throw badRequest(`Only eq, contains and in apply to ${f.v}`);
          return `${bind(v, { ...spec, type: 'text' })} = ANY(${spec.column})`;
        }
        return `${spec.column} ${OPS[o]} ${bind(v, spec)}`;
      }
      if (o === 'contains') {
        if (spec.type !== 'text' && spec.type !== 'text[]') throw badRequest(`Operator 'contains' only applies to text fields`);
        const v = value(spec);
        if (v === null) throw badRequest("Operator 'contains' does not accept null");
        if (spec.type === 'text[]') return `${bind(v, { ...spec, type: 'text' })} = ANY(${spec.column})`;
        params.push(`%${String(v).replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
        return `${spec.column} ILIKE $${params.length} ESCAPE '\\'`;
      }
      if (o === 'in') {
        if (next()?.k !== 'lp') throw badRequest('Expected ( after in');
        const vals: string[] = [];
        for (;;) {
          if (vals.length >= MAX_IN) throw badRequest(`'in' list may contain at most ${MAX_IN} values`);
          vals.push(bind(value(spec), spec));
          const t = next();
          if (t?.k === 'rp') break;
          if (t?.k !== 'comma') throw badRequest('Expected , or ) in list');
        }
        if (spec.type === 'text[]') return `${spec.column} && ARRAY[${vals.join(',')}]::text[]`;
        return `${spec.column} IN (${vals.join(',')})`;
      }
      throw badRequest(`Unknown operator '${op.v}'`);
    } finally {
      depth--;
    }
  };
  // AND binds tighter than OR.
  const andExpr = (): string => {
    let left = term();
    while (kw('and')) { next(); left = `${left} AND ${term()}`; }
    return left;
  };
  const expr = (): string => {
    let left = andExpr();
    while (kw('or')) { next(); left = `(${left} OR ${andExpr()})`; }
    return left;
  };
  const out = expr();
  if (p !== toks.length) throw badRequest('Unexpected trailing input in filter');
  return out;
}
