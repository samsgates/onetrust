import { readFileSync } from 'node:fs';
import { z } from 'zod';

const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(8080),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.string().default('info'),
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:8080'),
  EMAIL_RELAY_URL: z.string().url().optional(),
  EMAIL_RELAY_TOKEN: z.string().optional(),
  CONSOLE_ORIGIN: z.string().default('http://localhost:5173'),

  DATABASE_URL: z.string().min(1),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().max(200).default(20),
  DATABASE_SSL: bool,
  REDIS_URL: z.string().optional(),

  CLICKHOUSE_URL: z.string().optional(),
  CLICKHOUSE_USER: z.string().default('default'),
  CLICKHOUSE_PASSWORD: z.string().default(''),
  CLICKHOUSE_DATABASE: z.string().default('telemetry'),

  // Auth
  AUTH_TOKEN_SECRET: z.string().min(32, 'AUTH_TOKEN_SECRET must be at least 32 characters'),
  AUTH_ACCESS_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  AUTH_REFRESH_TTL_SECONDS: z.coerce.number().int().positive().default(60 * 60 * 12),
  LOCAL_AUTH_ENABLED: bool,
  OIDC_ISSUER: z.string().optional(),
  OIDC_AUDIENCE: z.string().optional(),
  OIDC_CLIENT_ID: z.string().optional(),
  OIDC_JWKS_URI: z.string().optional(),
  OIDC_DEFAULT_ROLE: z.enum([
    'tenant_admin', 'governance_lead', 'security_analyst', 'business_owner',
    'agent_owner', 'finops_analyst', 'platform_engineer', 'auditor', 'viewer'
  ]).default('viewer'),
  DEFAULT_TENANT_SLUG: z.string().optional(),
  COOKIE_SECURE: z.string().optional(),

  // Keys (base64 or PEM). Never committed; supplied through the secret store.
  DATA_ENCRYPTION_KEY: z.string().min(32, 'DATA_ENCRYPTION_KEY must be a base64 32-byte key')
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'DATA_ENCRYPTION_KEY must decode to 32 bytes'),
  SIGNING_PRIVATE_KEY_PEM: z.string().optional(),
  SIGNING_KEY_ID: z.string().default('platform-ed25519-1'),
  INTERNAL_SERVICE_TOKEN: z.string().min(32, 'INTERNAL_SERVICE_TOKEN must be at least 32 characters'),

  // Collaborators
  GATEWAY_INTERNAL_URL: z.string().default('http://gateway:8081'),
  INTELLIGENCE_URL: z.string().default('http://intelligence:8090'),
  // Public endpoints agents connect to (returned by /v1/connect-info for `agents connect`).
  GATEWAY_PUBLIC_URL: z.string().optional(),
  OTLP_PUBLIC_URL: z.string().optional(),
  OTLP_GRPC_PUBLIC_URL: z.string().optional(),
  OPENFGA_API_URL: z.string().optional(),
  OPENFGA_STORE_ID: z.string().optional(),
  OPENFGA_MODEL_ID: z.string().optional(),
  OPENFGA_API_TOKEN: z.string().optional(),

  // Object storage for evidence packs and audit anchors
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_LOCAL_DIR: z.string().default('/var/lib/platform/objects'),
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_ENDPOINT: z.string().optional(),
  S3_FORCE_PATH_STYLE: bool,

  // Vault for connector credentials (optional)
  VAULT_ADDR: z.string().optional(),
  VAULT_TOKEN: z.string().optional(),

  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(1000),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().max(64).default(4),
  WORKER_ID: z.string().default(`worker-${process.pid}`),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional()
});

export type Config = z.infer<typeof schema>;

let cached: Config | undefined;

/** Secrets may be mounted as files (Docker and Kubernetes secrets): NAME_FILE=/path sets NAME. */
const FILE_VARS = ['DATABASE_URL', 'AUTH_TOKEN_SECRET', 'DATA_ENCRYPTION_KEY', 'SIGNING_PRIVATE_KEY_PEM', 'INTERNAL_SERVICE_TOKEN', 'CLICKHOUSE_PASSWORD',
  'OPENFGA_API_TOKEN', 'VAULT_TOKEN', 'EMAIL_RELAY_TOKEN', 'BOOTSTRAP_ADMIN_PASSWORD'];
export function resolveFileVars(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of FILE_VARS) {
    const f = env[`${k}_FILE`];
    if (!out[k] && f) out[k] = readFileSync(f, 'utf8').replace(/\r?\n$/, '');
  }
  return out;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(resolveFileVars(env));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const cfg = parsed.data;
  if (cfg.OIDC_ISSUER && !cfg.OIDC_AUDIENCE && !cfg.OIDC_CLIENT_ID) {
    throw new Error('Invalid configuration: set OIDC_AUDIENCE or OIDC_CLIENT_ID when OIDC_ISSUER is set');
  }
  if (cfg.NODE_ENV === 'production') {
    if (!cfg.OIDC_ISSUER && !cfg.LOCAL_AUTH_ENABLED) {
      throw new Error('Invalid configuration: set OIDC_ISSUER or LOCAL_AUTH_ENABLED=true (break-glass only)');
    }
    if (!cfg.SIGNING_PRIVATE_KEY_PEM) {
      throw new Error('Invalid configuration: SIGNING_PRIVATE_KEY_PEM is required in production (policy bundles and evidence packs are signed)');
    }
  }
  return cfg;
}

export function config(): Config {
  if (!cached) cached = loadConfig();
  return cached;
}

export function setConfigForTests(cfg: Config): void {
  cached = cfg;
}
