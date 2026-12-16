import { z } from 'zod';
import type { Router } from '../../http/app.js';
import { many, one } from '../../db/pool.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { FieldCipher, maskSecret } from '../../lib/crypto.js';
import { assertSafeOutboundUrl, assertSafeOutboundUrlSync } from '../../lib/outbound.js';
import { isUuid } from '../../lib/uuid.js';
import { ROLES } from '../../auth/rbac.js';
import { loadTenantSso, type TenantSsoRow } from '../../auth/routes.js';
import { loadTenantSaml, samlReady } from '../../auth/saml.js';
import { clearOidcCache, discoverOidc } from '../../auth/tokens.js';
import { config } from '../../config.js';
import { invalidateTenantStore, loadTenantStorage, testS3Connection, type TenantStorageRow } from '../../services/storage.js';
import { refreshGatewayCredentials } from '../../services/policy-engine.js';

export const SSO_PROVIDERS = ['okta', 'entra_id', 'google', 'auth0', 'keycloak', 'custom'] as const;
export const STORAGE_PROVIDERS = ['aws_s3', 'cloudflare_r2', 'minio', 'gcs_s3', 'custom'] as const;
export const MODEL_PROVIDERS = ['openai', 'anthropic', 'azure_openai', 'bedrock', 'vertex', 'gemini', 'mistral', 'cohere', 'groq', 'together', 'custom'] as const;
export const PROVIDER_STYLES = ['openai', 'anthropic', 'bedrock', 'vertex'] as const;
export const AUTH_HEADERS = ['authorization', 'api-key', 'x-api-key'] as const;

const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const UPSTREAM_RE = /^[a-z0-9][a-z0-9_-]{0,60}$/;
const BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,62}$/;

export const DEFAULT_PROVIDER_BASE_URLS: Partial<Record<(typeof MODEL_PROVIDERS)[number], string>> = {
  openai: 'https://api.openai.com',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  mistral: 'https://api.mistral.ai',
  cohere: 'https://api.cohere.com/compatibility',
  groq: 'https://api.groq.com/openai',
  together: 'https://api.together.xyz'
};

export const ssoUpdateSchema = z.object({
  enabled: z.boolean(),
  provider: z.enum(SSO_PROVIDERS).default('custom'),
  issuer: z.string().trim().max(500).nullable().optional(),
  client_id: z.string().trim().max(300).nullable().optional(),
  client_secret: z.string().max(4000).optional(),
  clear_client_secret: z.boolean().optional(),
  audience: z.string().trim().max(300).nullable().optional(),
  jwks_uri: z.string().trim().max(500).nullable().optional(),
  scopes: z.string().trim().min(1).max(300).default('openid profile email'),
  default_role: z.enum(ROLES).default('viewer'),
  allowed_domains: z.array(z.string().trim().max(255)).max(100).default([]),
  tenant_claim: z.string().trim().max(200).nullable().optional(),
  local_auth_enabled: z.boolean().default(true)
});

export const storageUpdateSchema = z.object({
  driver: z.enum(['local', 's3']),
  provider: z.enum(STORAGE_PROVIDERS).default('aws_s3'),
  bucket: z.string().trim().max(128).nullable().optional(),
  region: z.string().trim().max(64).default('us-east-1'),
  endpoint: z.string().trim().max(500).nullable().optional(),
  force_path_style: z.boolean().default(false),
  key_prefix: z.string().trim().max(200).nullable().optional(),
  object_lock_enabled: z.boolean().default(false),
  access_key_id: z.string().trim().max(500).optional(),
  secret_access_key: z.string().trim().max(2000).optional(),
  clear_credentials: z.boolean().optional()
});

export const modelKeyCreateSchema = z.object({
  provider: z.enum(MODEL_PROVIDERS),
  upstream_name: z.string().trim().toLowerCase().regex(UPSTREAM_RE, 'Upstream name must use lowercase letters, digits, hyphens or underscores'),
  display_name: z.string().trim().min(2).max(120),
  api_key: z.string().trim().min(4, 'API key is required').max(16000),
  style: z.enum(PROVIDER_STYLES).default('openai'),
  base_url: z.string().trim().max(500).nullable().optional(),
  region: z.string().trim().max(64).nullable().optional(),
  auth_header: z.enum(AUTH_HEADERS).default('authorization'),
  enabled: z.boolean().default(true)
});

export const modelKeyPatchSchema = z.object({
  provider: z.enum(MODEL_PROVIDERS).optional(),
  display_name: z.string().trim().min(2).max(120).optional(),
  api_key: z.string().trim().min(4).max(16000).optional(),
  style: z.enum(PROVIDER_STYLES).optional(),
  base_url: z.string().trim().max(500).nullable().optional(),
  region: z.string().trim().max(64).nullable().optional(),
  auth_header: z.enum(AUTH_HEADERS).optional(),
  enabled: z.boolean().optional()
});

export function normalizeAllowedDomains(domains: string[]): string[] {
  const out = new Set<string>();
  for (const raw of domains) {
    const clean = raw.trim().toLowerCase().replace(/^@/, '');
    if (!clean) continue;
    if (!DOMAIN_RE.test(clean)) throw badRequest(`Invalid email domain: '${raw}'`);
    out.add(clean);
  }
  return [...out];
}

export function validateSsoInput(b: z.infer<typeof ssoUpdateSchema>, otherSsoReady = false) {
  const issuer = b.issuer?.trim().replace(/\/+$/, '') || null;
  const clientId = b.client_id?.trim() || null;
  const audience = b.audience?.trim() || null;
  const jwksUri = b.jwks_uri?.trim() || null;
  const tenantClaim = b.tenant_claim?.trim() || null;
  const requireHttps = process.env.ALLOW_PRIVATE_OUTBOUND_URLS !== 'true';

  if (b.enabled) {
    if (!issuer) throw badRequest('OIDC Issuer URL is required when SSO is enabled');
    if (!clientId) throw badRequest('OIDC Client ID is required when SSO is enabled');
  }
  if (!b.local_auth_enabled && !otherSsoReady && (!b.enabled || !issuer || !clientId)) {
    throw badRequest('Enable and configure SSO (OIDC Issuer URL and Client ID, or SAML) before disabling local password sign-in so admins are not locked out');
  }
  if (issuer) assertSafeOutboundUrlSync(issuer, { requireHttps });
  if (jwksUri) assertSafeOutboundUrlSync(jwksUri, { requireHttps });
  const allowedDomains = normalizeAllowedDomains(b.allowed_domains);
  const scopes = b.scopes.trim().split(/\s+/).filter(Boolean);
  if (!scopes.includes('openid')) scopes.unshift('openid');
  return { issuer, clientId, audience, jwksUri, tenantClaim, allowedDomains, scopes: scopes.join(' ') };
}

export function validateStorageInput(b: z.infer<typeof storageUpdateSchema>) {
  const bucket = b.bucket?.trim() || null;
  const region = (b.region?.trim() || 'us-east-1');
  const endpoint = b.endpoint?.trim().replace(/\/+$/, '') || null;
  const keyPrefix = b.key_prefix?.trim().replace(/^\/+|\/+$/g, '') || null;
  if (keyPrefix && (keyPrefix.includes('..') || keyPrefix.includes('\0'))) {
    throw badRequest('Key prefix must not contain path traversal segments');
  }
  if (b.driver === 's3') {
    if (!bucket) throw badRequest('Bucket name is required when S3 storage is selected');
    if (!BUCKET_RE.test(bucket)) throw badRequest('Bucket name must be 2–63 lowercase alphanumeric characters, dots, hyphens, or underscores');
    if (endpoint) assertSafeOutboundUrlSync(endpoint, { requireHttps: false, allowInternalDomains: true });
  } else if (endpoint) {
    assertSafeOutboundUrlSync(endpoint, { requireHttps: false, allowInternalDomains: true });
  }
  return { bucket, region, endpoint, keyPrefix };
}

export function resolveModelBaseUrl(provider: (typeof MODEL_PROVIDERS)[number], style: (typeof PROVIDER_STYLES)[number], baseUrl?: string | null, region?: string | null): string | null {
  const trimmed = baseUrl?.trim().replace(/\/+$/, '') || null;
  if (trimmed) {
    assertSafeOutboundUrlSync(trimmed, { requireHttps: false, allowInternalDomains: true });
    return trimmed;
  }
  if (style === 'bedrock') {
    const r = region?.trim();
    if (!r) throw badRequest('AWS region is required for AWS Bedrock upstreams (e.g. us-east-1, eu-west-1)');
    return `https://bedrock-runtime.${r}.amazonaws.com`;
  }
  if (style === 'vertex') {
    const r = region?.trim();
    if (!r) throw badRequest('Google Cloud region is required for Vertex AI upstreams (e.g. us-central1, europe-west4)');
    return r === 'global' ? 'https://aiplatform.googleapis.com' : `https://${r}-aiplatform.googleapis.com`;
  }
  if (provider === 'azure_openai' || provider === 'custom') {
    throw badRequest(`Base URL is required for ${provider === 'azure_openai' ? 'Azure OpenAI' : 'custom'} providers`);
  }
  return DEFAULT_PROVIDER_BASE_URLS[provider] ?? null;
}

function presentSso(row: TenantSsoRow) {
  return {
    enabled: row.enabled,
    provider: row.provider,
    issuer: row.issuer,
    client_id: row.client_id,
    has_client_secret: Boolean(row.client_secret_enc),
    audience: row.audience,
    jwks_uri: row.jwks_uri,
    scopes: row.scopes || 'openid profile email',
    default_role: row.default_role,
    allowed_domains: row.allowed_domains ?? [],
    tenant_claim: row.tenant_claim,
    local_auth_enabled: row.local_auth_enabled,
    redirect_uri: `${config().PUBLIC_BASE_URL.replace(/\/+$/, '')}/signin`,
    updated_by: row.updated_by,
    updated_at: row.updated_at
  };
}

function presentStorage(row: TenantStorageRow) {
  return {
    driver: row.driver,
    provider: row.provider,
    bucket: row.bucket,
    region: row.region || 'us-east-1',
    endpoint: row.endpoint,
    force_path_style: row.force_path_style,
    key_prefix: row.key_prefix,
    object_lock_enabled: row.object_lock_enabled,
    has_credentials: Boolean(row.access_key_id_enc && row.secret_access_key_enc),
    access_key_hint: row.access_key_hint,
    updated_by: row.updated_by,
    updated_at: row.updated_at
  };
}

const MODEL_KEY_SELECT = `key_id, provider, upstream_name, display_name, key_hint, style, base_url, region, auth_header, enabled, last_rotated_at, created_by, updated_by, created_at, updated_at`;

export function tenantConfigRoutes(r: Router) {
  // ---- 1. Single Sign-On (OIDC) ----
  r.route('GET', '/v1/admin/sso', 'admin:tenant', async (ctx) =>
    ctx.tx(async (db) => presentSso(await loadTenantSso(db, ctx.tenantId)))
  );

  r.route('PUT', '/v1/admin/sso', 'admin:tenant', async (ctx) => {
    const b = ctx.body(ssoUpdateSchema);
    const samlOn = await ctx.tx(async (db) => samlReady(await loadTenantSaml(db, ctx.tenantId)));
    const v = validateSsoInput(b, samlOn);
    const result = await ctx.tx(async (db) => {
      const prev = await loadTenantSso(db, ctx.tenantId);
      let secretEnc = prev.client_secret_enc;
      if (b.clear_client_secret) {
        secretEnc = null;
      } else if (b.client_secret && b.client_secret.trim()) {
        secretEnc = FieldCipher.fromConfig().encrypt(b.client_secret.trim(), `sso:${ctx.tenantId}:client_secret`);
      }
      const saved = await one(db, `
        INSERT INTO tenant_sso_config (
          tenant_id, enabled, provider, issuer, client_id, client_secret_enc, audience, jwks_uri,
          scopes, default_role, allowed_domains, tenant_claim, local_auth_enabled, updated_by
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        ON CONFLICT (tenant_id) DO UPDATE SET
          enabled = EXCLUDED.enabled,
          provider = EXCLUDED.provider,
          issuer = EXCLUDED.issuer,
          client_id = EXCLUDED.client_id,
          client_secret_enc = EXCLUDED.client_secret_enc,
          audience = EXCLUDED.audience,
          jwks_uri = EXCLUDED.jwks_uri,
          scopes = EXCLUDED.scopes,
          default_role = EXCLUDED.default_role,
          allowed_domains = EXCLUDED.allowed_domains,
          tenant_claim = EXCLUDED.tenant_claim,
          local_auth_enabled = EXCLUDED.local_auth_enabled,
          updated_by = EXCLUDED.updated_by
        RETURNING *`,
      [
        ctx.tenantId, b.enabled, b.provider, v.issuer, v.clientId, secretEnc, v.audience, v.jwksUri,
        v.scopes, b.default_role, v.allowedDomains, v.tenantClaim, b.local_auth_enabled, ctx.p.name || ctx.p.id
      ]);
      // Keep legacy tenant columns synchronized for visibility.
      await db.query(`UPDATE tenant SET oidc_issuer = $2, oidc_tenant_claim = $3 WHERE tenant_id = $1`,
        [ctx.tenantId, b.enabled ? v.issuer : null, b.enabled ? v.tenantClaim : null]);
      await ctx.audit(db, {
        action: 'sso.updated',
        subjectType: 'tenant',
        subjectId: ctx.tenantId,
        payload: {
          enabled: b.enabled,
          provider: b.provider,
          issuer: v.issuer,
          client_id: v.clientId,
          has_client_secret: Boolean(secretEnc),
          default_role: b.default_role,
          allowed_domains: v.allowedDomains,
          local_auth_enabled: b.local_auth_enabled
        }
      });
      return { saved: saved as TenantSsoRow, prevIssuer: prev.issuer };
    });
    if (result.prevIssuer) clearOidcCache(result.prevIssuer);
    if (result.saved.issuer) clearOidcCache(result.saved.issuer);
    return presentSso(result.saved);
  });

  r.route('POST', '/v1/admin/sso/test', 'admin:tenant', async (ctx) => {
    const b = ctx.body(z.object({ issuer: z.string().trim().max(500).optional() }));
    const saved = await ctx.tx((db) => loadTenantSso(db, ctx.tenantId));
    const issuer = (b.issuer?.trim() || saved.issuer || '').replace(/\/+$/, '');
    if (!issuer) throw badRequest('Enter an OIDC Issuer URL to test discovery');
    try {
      const doc = await discoverOidc(issuer, true);
      return {
        ok: true,
        issuer: doc.issuer,
        authorization_endpoint: doc.authorization_endpoint,
        token_endpoint: doc.token_endpoint,
        jwks_uri: doc.jwks_uri
      };
    } catch (e) {
      return { ok: false, issuer, error: (e as Error).message };
    }
  });

  // ---- 2. Object Storage (Local / S3-compatible) ----
  r.route('GET', '/v1/admin/storage', 'admin:tenant', async (ctx) =>
    ctx.tx(async (db) => presentStorage(await loadTenantStorage(db, ctx.tenantId)))
  );

  r.route('PUT', '/v1/admin/storage', 'admin:tenant', async (ctx) => {
    const b = ctx.body(storageUpdateSchema);
    const v = validateStorageInput(b);
    const saved = await ctx.tx(async (db) => {
      const prev = await loadTenantStorage(db, ctx.tenantId);
      const cipher = FieldCipher.fromConfig();
      let accessEnc = prev.access_key_id_enc;
      let secretEnc = prev.secret_access_key_enc;
      let hint = prev.access_key_hint;

      const hasNewAccess = Boolean(b.access_key_id && b.access_key_id.trim());
      const hasNewSecret = Boolean(b.secret_access_key && b.secret_access_key.trim());
      if (b.clear_credentials) {
        accessEnc = null;
        secretEnc = null;
        hint = null;
      } else if (hasNewAccess || hasNewSecret) {
        if (hasNewAccess && !hasNewSecret && !prev.secret_access_key_enc) {
          throw badRequest('Provide both Access Key ID and Secret Access Key');
        }
        if (hasNewSecret && !hasNewAccess && !prev.access_key_id_enc) {
          throw badRequest('Provide both Access Key ID and Secret Access Key');
        }
        if (hasNewAccess) {
          const cleanId = b.access_key_id!.trim();
          accessEnc = cipher.encrypt(cleanId, `storage:${ctx.tenantId}:access_key_id`);
          hint = maskSecret(cleanId);
        }
        if (hasNewSecret) {
          secretEnc = cipher.encrypt(b.secret_access_key!.trim(), `storage:${ctx.tenantId}:secret_access_key`);
        }
      }

      const row = await one(db, `
        INSERT INTO tenant_storage_config (
          tenant_id, driver, provider, bucket, region, endpoint, force_path_style, key_prefix,
          object_lock_enabled, access_key_id_enc, secret_access_key_enc, access_key_hint, updated_by
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        ON CONFLICT (tenant_id) DO UPDATE SET
          driver = EXCLUDED.driver,
          provider = EXCLUDED.provider,
          bucket = EXCLUDED.bucket,
          region = EXCLUDED.region,
          endpoint = EXCLUDED.endpoint,
          force_path_style = EXCLUDED.force_path_style,
          key_prefix = EXCLUDED.key_prefix,
          object_lock_enabled = EXCLUDED.object_lock_enabled,
          access_key_id_enc = EXCLUDED.access_key_id_enc,
          secret_access_key_enc = EXCLUDED.secret_access_key_enc,
          access_key_hint = EXCLUDED.access_key_hint,
          updated_by = EXCLUDED.updated_by
        RETURNING *`,
      [
        ctx.tenantId, b.driver, b.provider, v.bucket, v.region, v.endpoint, b.force_path_style, v.keyPrefix,
        b.object_lock_enabled, accessEnc, secretEnc, hint, ctx.p.name || ctx.p.id
      ]);
      await ctx.audit(db, {
        action: 'storage.updated',
        subjectType: 'tenant',
        subjectId: ctx.tenantId,
        payload: {
          driver: b.driver,
          provider: b.provider,
          bucket: v.bucket,
          region: v.region,
          endpoint: v.endpoint,
          force_path_style: b.force_path_style,
          key_prefix: v.keyPrefix,
          object_lock_enabled: b.object_lock_enabled,
          has_credentials: Boolean(accessEnc && secretEnc)
        }
      });
      return row as TenantStorageRow;
    });
    invalidateTenantStore(ctx.tenantId);
    return presentStorage(saved);
  });

  r.route('POST', '/v1/admin/storage/test', 'admin:tenant', async (ctx) => {
    const b = ctx.body(z.object({
      bucket: z.string().trim().max(128).nullable().optional(),
      region: z.string().trim().max(64).optional(),
      endpoint: z.string().trim().max(500).nullable().optional(),
      force_path_style: z.boolean().optional(),
      access_key_id: z.string().trim().max(500).optional(),
      secret_access_key: z.string().trim().max(2000).optional()
    }));
    const saved = await ctx.tx((db) => loadTenantStorage(db, ctx.tenantId));
    const bucket = b.bucket?.trim() || saved.bucket;
    if (!bucket) throw badRequest('Enter a bucket name to test S3 connectivity');
    if (!BUCKET_RE.test(bucket)) throw badRequest('Invalid S3 bucket name');
    const region = b.region?.trim() || saved.region || 'us-east-1';
    const endpoint = b.endpoint !== undefined ? (b.endpoint?.trim().replace(/\/+$/, '') || null) : saved.endpoint;
    const forcePathStyle = b.force_path_style ?? saved.force_path_style;
    if (endpoint) {
      await assertSafeOutboundUrl(endpoint, { requireHttps: false, allowInternalDomains: true, resolveDns: true });
    }
    const cipher = FieldCipher.fromConfig();
    const accessKeyId = b.access_key_id?.trim()
      || (saved.access_key_id_enc ? cipher.decrypt(saved.access_key_id_enc, `storage:${ctx.tenantId}:access_key_id`) : null);
    const secretAccessKey = b.secret_access_key?.trim()
      || (saved.secret_access_key_enc ? cipher.decrypt(saved.secret_access_key_enc, `storage:${ctx.tenantId}:secret_access_key`) : null);
    return testS3Connection({ bucket, region, endpoint, forcePathStyle, accessKeyId, secretAccessKey });
  });

  // ---- 3. Model API Key Manager (Encrypted at rest, synced to runtime gateway) ----
  r.route('GET', '/v1/admin/model-keys', 'admin:tenant', async (ctx) =>
    ctx.tx(async (db) => ({
      items: await many(db, `SELECT ${MODEL_KEY_SELECT} FROM tenant_provider_key ORDER BY provider, upstream_name`)
    }))
  );

  r.route('POST', '/v1/admin/model-keys', 'admin:tenant', async (ctx) => {
    const b = ctx.body(modelKeyCreateSchema);
    const baseUrl = resolveModelBaseUrl(b.provider, b.style, b.base_url, b.region);
    const region = b.region?.trim() || null;
    const cipher = FieldCipher.fromConfig();
    const enc = cipher.encrypt(b.api_key, `provider_key:${ctx.tenantId}:${b.upstream_name}`);
    const hint = maskSecret(b.api_key);
    const actorName = ctx.p.name || ctx.p.id;
    let created: any;
    try {
      created = await ctx.tx(async (db) => {
        const row = await one(db, `
          INSERT INTO tenant_provider_key (
            tenant_id, provider, upstream_name, display_name, api_key_enc, key_hint,
            style, base_url, region, auth_header, enabled, created_by, updated_by
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12)
          RETURNING ${MODEL_KEY_SELECT}`,
        [
          ctx.tenantId, b.provider, b.upstream_name, b.display_name, enc, hint,
          b.style, baseUrl, region, b.auth_header, b.enabled, actorName
        ]);
        await ctx.audit(db, {
          action: 'model_key.created',
          subjectType: 'model_key',
          subjectId: row.key_id,
          payload: { provider: b.provider, upstream_name: b.upstream_name, style: b.style, base_url: baseUrl, region, auth_header: b.auth_header, enabled: b.enabled, key_hint: hint }
        });
        return row;
      });
    } catch (e: any) {
      if (e?.code === '23505') {
        throw conflict(`A model API key for upstream '${b.upstream_name}' already exists. Edit or rotate it instead.`);
      }
      throw e;
    }
    void refreshGatewayCredentials();
    return created;
  }, { status: 201 });

  r.route('PATCH', '/v1/admin/model-keys/:id', 'admin:tenant', async (ctx) => {
    if (!isUuid(ctx.params.id)) throw badRequest('Invalid model key id');
    const b = ctx.body(modelKeyPatchSchema);
    const updated = await ctx.tx(async (db) => {
      const cur = await one(db, `SELECT * FROM tenant_provider_key WHERE key_id = $1`, [ctx.params.id]);
      if (!cur) throw notFound('Model API key');
      const nextProvider = (b.provider ?? cur.provider) as (typeof MODEL_PROVIDERS)[number];
      const nextStyle = (b.style ?? cur.style) as (typeof PROVIDER_STYLES)[number];
      const nextRegion = b.region !== undefined ? (b.region?.trim() || null) : cur.region;
      const rawBaseUrl = b.base_url !== undefined ? b.base_url : cur.base_url;
      const nextBaseUrl = resolveModelBaseUrl(nextProvider, nextStyle, rawBaseUrl, nextRegion);
      const nextAuthHeader = b.auth_header ?? cur.auth_header;
      const nextDisplay = b.display_name ?? cur.display_name;
      const nextEnabled = b.enabled ?? cur.enabled;
      const rotated = Boolean(b.api_key);
      const enc = rotated
        ? FieldCipher.fromConfig().encrypt(b.api_key!, `provider_key:${ctx.tenantId}:${cur.upstream_name}`)
        : cur.api_key_enc;
      const hint = rotated ? maskSecret(b.api_key!) : cur.key_hint;

      const row = await one(db, `
        UPDATE tenant_provider_key
           SET provider = $2,
               display_name = $3,
               api_key_enc = $4,
               key_hint = $5,
               style = $6,
               base_url = $7,
               region = $8,
               auth_header = $9,
               enabled = $10,
               last_rotated_at = CASE WHEN $11 THEN now() ELSE last_rotated_at END,
               updated_by = $12
         WHERE key_id = $1
         RETURNING ${MODEL_KEY_SELECT}`,
      [
        ctx.params.id, nextProvider, nextDisplay, enc, hint, nextStyle,
        nextBaseUrl, nextRegion, nextAuthHeader, nextEnabled, rotated, ctx.p.name || ctx.p.id
      ]);
      await ctx.audit(db, {
        action: rotated ? 'model_key.rotated' : 'model_key.updated',
        subjectType: 'model_key',
        subjectId: row.key_id,
        payload: { provider: nextProvider, upstream_name: cur.upstream_name, style: nextStyle, base_url: nextBaseUrl, region: nextRegion, enabled: nextEnabled, key_hint: hint, rotated }
      });
      return row;
    });
    void refreshGatewayCredentials();
    return updated;
  });

  r.route('DELETE', '/v1/admin/model-keys/:id', 'admin:tenant', async (ctx) => {
    if (!isUuid(ctx.params.id)) throw badRequest('Invalid model key id');
    await ctx.tx(async (db) => {
      const deleted = await one(db, `DELETE FROM tenant_provider_key WHERE key_id = $1 RETURNING key_id, provider, upstream_name`, [ctx.params.id]);
      if (!deleted) throw notFound('Model API key');
      await ctx.audit(db, {
        action: 'model_key.deleted',
        subjectType: 'model_key',
        subjectId: deleted.key_id,
        payload: { provider: deleted.provider, upstream_name: deleted.upstream_name }
      });
    });
    void refreshGatewayCredentials();
  });
}
