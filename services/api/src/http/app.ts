import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import helmet from '@fastify/helmet';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { Redis } from 'ioredis';
import { randomBytes } from 'node:crypto';
import client from 'prom-client';
import { config } from '../config.js';
import { Problem } from '../lib/errors.js';
import { authenticate } from '../auth/authenticate.js';
import { withTenant } from '../db/pool.js';
import { audit } from '../services/audit.js';
import { idempotencyPreHandler, idempotencyOnSend } from './idempotency.js';
import type { Permission } from '../auth/rbac.js';
import { makeCtx, type Ctx } from './context.js';

const httpDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]
});
client.collectDefaultMetrics();

export type Handler = (ctx: Ctx) => Promise<unknown>;
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface Router {
  app: FastifyInstance;
  route(method: Method, path: string, perm: Permission | null, handler: Handler, opts?: { status?: number; public?: boolean; bodyLimit?: number }): void;
}

export function router(app: FastifyInstance): Router {
  return {
    app,
    route(method, path, perm, handler, opts = {}) {
      app.route({
        method,
        url: path,
        bodyLimit: opts.bodyLimit,
        config: { public: opts.public ?? false },
        handler: async (req: FastifyRequest, reply: FastifyReply) => {
          const ctx = makeCtx(req, reply, perm ?? undefined, opts.public ?? false);
          const out = await handler(ctx);
          if (reply.sent) return reply;
          if (opts.status) reply.code(opts.status);
          if (out === undefined) { reply.code(opts.status ?? 204); return reply.send(); }
          return out;
        }
      });
    }
  };
}

export async function buildApp(register: (r: Router) => Promise<void> | void): Promise<FastifyInstance> {
  const cfg = config();
  const app = Fastify({
    logger: cfg.NODE_ENV === 'test' ? false : {
      level: cfg.LOG_LEVEL,
      redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-internal-token"]']
    },
    bodyLimit: 10 * 1024 * 1024,
    trustProxy: true,
    genReqId: (req) => (req.headers['x-request-id'] as string) || randomBytes(8).toString('hex')
  });

  await app.register(helmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'same-site' } });
  await app.register(cookie);
  if (cfg.NODE_ENV !== 'test') {
    await app.register(rateLimit, {
      max: cfg.RATE_LIMIT_PER_MINUTE,
      timeWindow: '1 minute',
      redis: cfg.REDIS_URL ? new Redis(cfg.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false }) : undefined,
      keyGenerator: (req) => (req.principal ? `${req.principal.tenantId}:${req.principal.id}` : req.ip),
      skipOnError: true,
      errorResponseBuilder: (_req, ctx) => ({
        type: 'https://docs.platform.example/problems/rate-limited', title: 'Too many requests', status: 429,
        detail: `Limit of ${ctx.max} requests per minute reached. Retry after ${Math.ceil(ctx.ttl / 1000)} s.`
      })
    });
  }

  app.addContentTypeParser(['text/csv', 'text/plain'], { parseAs: 'string' }, (_req, body, done) => done(null, body));

  app.decorateRequest('principal', undefined);
  app.decorateRequest('traceId', '');
  app.addHook('onRequest', async (req, reply) => {
    const tp = req.headers.traceparent as string | undefined;
    req.traceId = (tp && tp.split('-')[1]) || randomBytes(16).toString('hex');
    reply.header('x-trace-id', req.traceId);
    const isPublic = (req.routeOptions.config as { public?: boolean } | undefined)?.public;
    if (!isPublic) await authenticate(req);
  });
  app.addHook('preHandler', idempotencyPreHandler);
  app.addHook('onSend', idempotencyOnSend);

  // Every write API call is recorded in the audit chain (NFR-SEC-05).
  app.addHook('onResponse', async (req, reply) => {
    httpDuration.labels(req.method, req.routeOptions.url ?? 'unknown', String(reply.statusCode)).observe(reply.elapsedTime / 1000);
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) || !req.principal) return;
    if (req.principal.kind === 'service') return;
    const p = req.principal;
    try {
      await withTenant(p.tenantId, (db) => audit(db, p.tenantId,
        { type: p.kind === 'client' ? 'client' : 'user', id: p.id, name: p.name },
        { action: `api.${req.method.toLowerCase()} ${req.routeOptions.url}`, subjectType: 'api',
          subjectId: req.url.split('?')[0], payload: { status: reply.statusCode }, ip: req.ip, traceId: req.traceId }));
    } catch (e) {
      req.log.error({ err: e }, 'audit write failed');
    }
  });

  app.setErrorHandler((err: any, req, reply) => {
    const traceId = req.traceId;
    if (err instanceof Problem) {
      return reply.code(err.status).type('application/problem+json')
        .send({ type: err.type, title: err.title, status: err.status, detail: err.detail, trace_id: traceId, ...err.extra });
    }
    if (err.validation) {
      return reply.code(400).type('application/problem+json').send({
        type: 'https://docs.platform.example/problems/bad-request', title: 'Bad request', status: 400, detail: err.message, trace_id: traceId
      });
    }
    if (err.statusCode && err.statusCode < 500) {
      return reply.code(err.statusCode).type('application/problem+json').send({
        type: 'https://docs.platform.example/problems/http', title: err.name ?? 'Error', status: err.statusCode, detail: err.message, trace_id: traceId
      });
    }
    // Map constraint violations to 409/422 instead of 500.
    if (err.code === '23505') return reply.code(409).type('application/problem+json').send({ type: 'https://docs.platform.example/problems/conflict', title: 'Conflict', status: 409, detail: 'A record with these values already exists', constraint: err.constraint, trace_id: traceId });
    if (err.code === '23503' || err.code === '23514' || err.code === '22P02') return reply.code(422).type('application/problem+json').send({ type: 'https://docs.platform.example/problems/validation', title: 'Validation failed', status: 422, detail: err.detail ?? err.message, trace_id: traceId });
    if (err.code === '42501') return reply.code(409).type('application/problem+json').send({ type: 'https://docs.platform.example/problems/immutable', title: 'Not allowed', status: 409, detail: err.message, trace_id: traceId });
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).type('application/problem+json').send({
      type: 'https://docs.platform.example/problems/internal', title: 'Internal error', status: 500,
      detail: 'Something went wrong on our side. Quote the trace id when contacting support.', trace_id: traceId
    });
  });

  app.get('/healthz', { config: { public: true } }, async () => ({ status: 'ok' }));
  app.get('/readyz', { config: { public: true } }, async (_req, reply) => {
    try {
      const { getPool } = await import('../db/pool.js');
      await getPool().query('SELECT 1');
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'not_ready' });
    }
  });
  app.get('/metrics', { config: { public: true } }, async (_req, reply) => {
    reply.type(client.register.contentType);
    return client.register.metrics();
  });

  await register(router(app));
  return app;
}
