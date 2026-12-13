import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { Principal, Permission } from '../auth/rbac.js';
import { requirePerm } from '../auth/rbac.js';
import { withTenant, type Db } from '../db/pool.js';
import { validation, unauthorized } from '../lib/errors.js';
import { audit, type Actor, type AuditInput } from '../services/audit.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    public?: boolean;
    perm?: Permission;
  }
  interface FastifyRequest {
    principal?: Principal;
    traceId: string;
  }
}

export interface Ctx {
  req: FastifyRequest;
  reply: FastifyReply;
  p: Principal;
  tenantId: string;
  actor: Actor;
  /** Run fn in a tenant-scoped transaction. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  /** Append a domain audit event inside the given transaction. */
  audit(db: Db, input: AuditInput): Promise<void>;
  body<S extends z.ZodTypeAny>(schema: S): z.infer<S>;
  query<S extends z.ZodTypeAny>(schema: S): z.infer<S>;
  params: Record<string, string>;
}

export function parse<S extends z.ZodTypeAny>(schema: S, input: unknown, what: string): z.infer<S> {
  const r = schema.safeParse(input ?? {});
  if (!r.success) {
    throw validation(`Invalid ${what}`, r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  return r.data;
}

const ANONYMOUS: Principal = { kind: 'service', id: 'anonymous', name: 'anonymous', tenantId: '00000000-0000-0000-0000-000000000000', roles: [] };

export function makeCtx(req: FastifyRequest, reply: FastifyReply, perm?: Permission, isPublic = false): Ctx {
  const p = req.principal ?? (isPublic ? ANONYMOUS : undefined);
  if (!p) throw unauthorized();
  if (perm) requirePerm(p, perm);
  const actor: Actor = { type: p.kind === 'client' ? 'client' : p.kind === 'service' ? 'system' : 'user', id: p.id, name: p.name };
  return {
    req, reply, p, tenantId: p.tenantId, actor,
    tx: (fn) => withTenant(p.tenantId, fn),
    audit: async (db, input) => { await audit(db, p.tenantId, actor, { ip: req.ip, traceId: req.traceId, ...input }); },
    body: (schema) => parse(schema, req.body, 'request body'),
    query: (schema) => parse(schema, req.query, 'query parameters'),
    params: (req.params ?? {}) as Record<string, string>
  };
}
