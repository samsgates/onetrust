import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FieldCipher, maskSecret } from '../src/lib/crypto.js';
import { loadConfig } from '../src/config.js';
import {
  normalizeAllowedDomains,
  resolveModelBaseUrl,
  ssoUpdateSchema,
  storageUpdateSchema,
  validateSsoInput,
  validateStorageInput
} from '../src/domain/admin/tenant-config.js';

describe('FieldCipher & secret masking for tenant admin configs', () => {
  it('encrypts and decrypts secrets with AAD binding and rejects mismatched AAD', () => {
    const cipher = new FieldCipher(randomBytes(32).toString('base64'));
    const secret = 'sk-proj-example-secret-value-99887766';
    const aad = 'provider_key:tenant-1:openai';
    const enc = cipher.encrypt(secret, aad);
    expect(enc).not.toContain(secret);
    expect(enc.startsWith('v1.')).toBe(true);
    expect(cipher.decrypt(enc, aad)).toBe(secret);
    expect(() => cipher.decrypt(enc, 'provider_key:tenant-2:openai')).toThrow();
  });

  it('masks API keys, AWS key pairs, and GCP service accounts safely', () => {
    const openai = 'sk-proj-abc1234567890xyz9a4c';
    const maskedOpenai = maskSecret(openai);
    expect(maskedOpenai).toBe('sk-p…9a4c');
    expect(maskedOpenai).not.toContain('abc1234567890');

    expect(maskSecret('AKIAIOSFODNN7EXAMPLE:wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')).toBe('AKIA…MPLE');
    expect(maskSecret(JSON.stringify({ type: 'service_account', client_email: 'gateway-bot@my-prod-project.iam.gserviceaccount.com', private_key: 'SECRET' }))).toBe('sa:gatewa…@my-prod-projec');
    expect(maskSecret('short')).toBe('sh••••');
  });
});

describe('SSO tenant config validation', () => {
  it('enforces anti-lockout when disabling local sign-in', () => {
    const parsed = ssoUpdateSchema.parse({
      enabled: false,
      provider: 'okta',
      local_auth_enabled: false
    });
    expect(() => validateSsoInput(parsed)).toThrow(/locked out/i);
  });

  it('requires issuer and client_id when SSO is enabled and blocks SSRF issuer URLs', () => {
    expect(() => validateSsoInput(ssoUpdateSchema.parse({ enabled: true, provider: 'okta' }))).toThrow(/Issuer URL/i);
    expect(() => validateSsoInput(ssoUpdateSchema.parse({ enabled: true, provider: 'okta', issuer: 'https://login.example.com' }))).toThrow(/Client ID/i);
    expect(() => validateSsoInput(ssoUpdateSchema.parse({ enabled: true, provider: 'custom', issuer: 'http://169.254.169.254', client_id: 'cid' }))).toThrow(/https/i);
    expect(() => validateSsoInput(ssoUpdateSchema.parse({ enabled: true, provider: 'custom', issuer: 'https://localhost:8443', client_id: 'cid' }))).toThrow(/local or private/i);
  });

  it('normalizes scopes and allowed domains and accepts valid SSO configs', () => {
    const out = validateSsoInput(ssoUpdateSchema.parse({
      enabled: true,
      provider: 'entra_id',
      issuer: 'https://login.microsoftonline.com/tenant-123/v2.0/',
      client_id: 'app-client-id',
      scopes: 'profile email',
      allowed_domains: ['@Example.COM', 'sub.example.com', 'example.com'],
      local_auth_enabled: false
    }));
    expect(out.issuer).toBe('https://login.microsoftonline.com/tenant-123/v2.0');
    expect(out.scopes).toBe('openid profile email');
    expect(out.allowedDomains).toEqual(['example.com', 'sub.example.com']);
    expect(() => normalizeAllowedDomains(['not a domain'])).toThrow(/Invalid email domain/);
  });
});

describe('S3 storage tenant config validation', () => {
  it('validates bucket, prefix, and endpoint for S3 driver', () => {
    expect(() => validateStorageInput(storageUpdateSchema.parse({ driver: 's3', provider: 'aws_s3' }))).toThrow(/Bucket name is required/);
    expect(() => validateStorageInput(storageUpdateSchema.parse({ driver: 's3', provider: 'aws_s3', bucket: 'my-bucket', key_prefix: '../escape' }))).toThrow(/traversal/i);
    expect(() => validateStorageInput(storageUpdateSchema.parse({ driver: 's3', provider: 'minio', bucket: 'my-bucket', endpoint: 'http://169.254.169.254' }))).toThrow(/private/i);

    const ok = validateStorageInput(storageUpdateSchema.parse({
      driver: 's3',
      provider: 'cloudflare_r2',
      bucket: 'evidence-prod',
      region: 'auto',
      endpoint: 'https://abc123.r2.cloudflarestorage.com/',
      force_path_style: true,
      key_prefix: '/prod/evidence/'
    }));
    expect(ok.bucket).toBe('evidence-prod');
    expect(ok.endpoint).toBe('https://abc123.r2.cloudflarestorage.com');
    expect(ok.keyPrefix).toBe('prod/evidence');
  });

  it('allows local driver without S3 fields', () => {
    const ok = validateStorageInput(storageUpdateSchema.parse({ driver: 'local' }));
    expect(ok.bucket).toBeNull();
  });
});

describe('Model API key base URL resolution', () => {
  it('resolves provider defaults and enforces required custom/regional settings', () => {
    expect(resolveModelBaseUrl('openai', 'openai', null, null)).toBe('https://api.openai.com');
    expect(resolveModelBaseUrl('anthropic', 'anthropic', null, null)).toBe('https://api.anthropic.com');
    expect(resolveModelBaseUrl('gemini', 'openai', null, null)).toBe('https://generativelanguage.googleapis.com/v1beta/openai');
    expect(resolveModelBaseUrl('bedrock', 'bedrock', null, 'eu-west-1')).toBe('https://bedrock-runtime.eu-west-1.amazonaws.com');
    expect(resolveModelBaseUrl('vertex', 'vertex', null, 'us-central1')).toBe('https://us-central1-aiplatform.googleapis.com');
    expect(resolveModelBaseUrl('vertex', 'vertex', null, 'global')).toBe('https://aiplatform.googleapis.com');

    expect(() => resolveModelBaseUrl('bedrock', 'bedrock', null, null)).toThrow(/AWS region/i);
    expect(() => resolveModelBaseUrl('vertex', 'vertex', null, null)).toThrow(/Google Cloud region/i);
    expect(() => resolveModelBaseUrl('azure_openai', 'openai', null, null)).toThrow(/Base URL is required/i);
    expect(() => resolveModelBaseUrl('custom', 'openai', 'http://127.0.0.1:8000', null)).toThrow(/private/i);
    expect(resolveModelBaseUrl('azure_openai', 'openai', 'https://my-res.openai.azure.com/', null)).toBe('https://my-res.openai.azure.com');
  });
});

describe('Environment config cleanup', () => {
  it('loads production config cleanly without OIDC, S3, or model API key env vars', () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const cfg = loadConfig({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://platform:secret@postgres:5432/platform',
      AUTH_TOKEN_SECRET: 'a'.repeat(40),
      DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      INTERNAL_SERVICE_TOKEN: 'b'.repeat(40),
      SIGNING_PRIVATE_KEY_PEM: pem
    });
    expect(cfg.NODE_ENV).toBe('production');
    expect(cfg.STORAGE_LOCAL_DIR).toBe('/var/lib/platform/objects');
    expect((cfg as any).OIDC_ISSUER).toBeUndefined();
    expect((cfg as any).STORAGE_DRIVER).toBeUndefined();
    expect((cfg as any).S3_BUCKET).toBeUndefined();
  });
});
