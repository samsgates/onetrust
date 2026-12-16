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
import { getPool, withTenant } from '../db/pool.js';
import { audit } from '../services/audit.js';
import { idempotencyPreHandler, idempotencyOnSend } from './idempotency.js';
import { requirePerm, type Permission } from '../auth/rbac.js';
import { makeCtx, type Ctx } from './context.js';
import { safeEqual } from '../lib/crypto.js';

/** X-Forwarded-For is only honoured from these proxies; trusting every hop lets clients pick their own IP. */
export function parseTrustProxy(raw: string): boolean | number | string[] {
  const v = raw.trim();
  if (v === 'true') return true;
  if (v === 'false' || v === '') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}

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
  route(method: Method, path: string, perm: Permission | null, handler: Handler, opts?: { status?: number; public?: boolean; bodyLimit?: number; authRateLimit?: boolean }): void;
}

export function router(app: FastifyInstance): Router {
  return {
    app,
    route(method, path, perm, handler, opts = {}) {
      app.route({
        method,
        url: path,
        bodyLimit: opts.bodyLimit,
        config: {
          public: opts.public ?? false, perm: perm ?? undefined,
          ...(opts.authRateLimit ? { rateLimit: { max: config().AUTH_RATE_LIMIT_PER_MINUTE, timeWindow: '1 minute', keyGenerator: (req: FastifyRequest) => `auth:${req.ip}` } } : {})
        },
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
    // Cast: the boolean | number | list union trips Fastify's server-type overloads; every form is valid at runtime.
    trustProxy: parseTrustProxy(cfg.TRUST_PROXY) as boolean,
    genReqId: (req) => {
      const h = req.headers['x-request-id'];
      return typeof h === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(h) ? h : randomBytes(8).toString('hex');
    }
  });

  await app.register(helmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'same-site' } });
  await app.register(cookie);
  let rateLimitRedis: Redis | undefined;
  if (cfg.NODE_ENV !== 'test') {
    if (cfg.REDIS_URL) {
      rateLimitRedis = new Redis(cfg.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false });
      rateLimitRedis.on('error', (err) => { app.log.warn({ err }, 'redis rate-limit error'); });
      app.addHook('onClose', async () => { await rateLimitRedis?.quit().catch(() => rateLimitRedis?.disconnect()); });
    }
    await app.register(rateLimit, {
      hook: 'preHandler',
      max: cfg.RATE_LIMIT_PER_MINUTE,
      timeWindow: '1 minute',
      redis: rateLimitRedis,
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
    const match = typeof tp === 'string' ? /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/i.exec(tp.trim()) : null;
    req.traceId = match ? match[1].toLowerCase() : randomBytes(16).toString('hex');
    reply.header('x-trace-id', req.traceId);
    const routeCfg = req.routeOptions.config as { public?: boolean; perm?: Permission } | undefined;
    if (!routeCfg?.public) {
      await authenticate(req);
      // Enforce RBAC before preHandler hooks (such as idempotency replay) ever execute.
      if (routeCfg?.perm && req.principal) requirePerm(req.principal, routeCfg.perm);
    }
  });
  app.addHook('preHandler', idempotencyPreHandler);
  app.addHook('onSend', idempotencyOnSend);

  // Every write API call is recorded in the audit chain (NFR-SEC-05).
  app.addHook('onResponse', async (req, reply) => {
    httpDuration.labels(req.method, req.routeOptions.url ?? 'unknown', String(reply.statusCode)).observe(reply.elapsedTime / 1000);
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) || !req.principal) return;
    if (req.principal.kind === 'service') return;
    // GraphQL is strictly read-only; avoid taking the tenant audit lock on every dashboard query.
    if (req.routeOptions.url === '/v1/graphql') return;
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
    // Map constraint violations to 409/422 instead of 500 without leaking raw schema details.
    if (err.code === '23505') return reply.code(409).type('application/problem+json').send({ type: 'https://docs.platform.example/problems/conflict', title: 'Conflict', status: 409, detail: 'A record with these values already exists', trace_id: traceId });
    if (err.code === '23503') return reply.code(422).type('application/problem+json').send({ type: 'https://docs.platform.example/problems/validation', title: 'Validation failed', status: 422, detail: 'Referenced record does not exist', trace_id: traceId });
    if (err.code === '23514' || err.code === '22P02') return reply.code(422).type('application/problem+json').send({ type: 'https://docs.platform.example/problems/validation', title: 'Validation failed', status: 422, detail: 'One or more field values are invalid', trace_id: traceId });
    if (err.code === '42501') return reply.code(409).type('application/problem+json').send({ type: 'https://docs.platform.example/problems/immutable', title: 'Not allowed', status: 409, detail: 'Operation is not permitted on an immutable record', trace_id: traceId });
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).type('application/problem+json').send({
      type: 'https://docs.platform.example/problems/internal', title: 'Internal error', status: 500,
      detail: 'Something went wrong on our side. Quote the trace id when contacting support.', trace_id: traceId
    });
  });

  app.get('/healthz', { config: { public: true } }, async () => ({ status: 'ok' }));
  app.get('/readyz', { config: { public: true } }, async (_req, reply) => {
    try {
      await getPool().query('SELECT 1');
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'not_ready' });
    }
  });
  app.get('/metrics', { config: { public: true } }, async (req, reply) => {
    const token = cfg.METRICS_TOKEN;
    if (token) {
      const got = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      if (!safeEqual(got, token)) return reply.code(401).send({ status: 401, title: 'Unauthorized' });
    }
    reply.type(client.register.contentType);
    return client.register.metrics();
  });

  await register(router(app));
  return app;
}
