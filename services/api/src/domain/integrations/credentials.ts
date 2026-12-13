import { lstat, readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { config } from '../../config.js';
import { sha256 } from '../../lib/crypto.js';
import { badRequest, unavailable } from '../../lib/errors.js';

/**
 * Resolve a credential reference (FR-INT-02). Connectors store only references, never secrets:
 *   env://NAME                    environment variable (for example injected from a Kubernetes Secret)
 *   file:///path/to/secret        file mounted under SECRETS_MOUNT_DIR (default /var/run/secrets/platform)
 *   vault://kv/data/path#field    HashiCorp Vault KV v2 over HTTP (VAULT_ADDR, VAULT_TOKEN or Kubernetes auth role)
 * azurekv://, awssm:// and gcpsm:// references are accepted when mounted through the CSI driver at
 * /var/run/secrets/platform/<scheme>/<name>, which keeps workload identity federation in the platform.
 */
const cache = new Map<string, { value: string; at: number }>();

// Core platform runtime secrets that must never be readable via connector env:// references.
const RESERVED_ENV_VARS = new Set([
  'DATABASE_URL', 'MIGRATE_DATABASE_URL', 'AUTH_TOKEN_SECRET', 'DATA_ENCRYPTION_KEY',
  'SIGNING_PRIVATE_KEY_PEM', 'INTERNAL_SERVICE_TOKEN', 'CLICKHOUSE_PASSWORD',
  'OPENFGA_API_TOKEN', 'VAULT_TOKEN', 'EMAIL_RELAY_TOKEN', 'BOOTSTRAP_ADMIN_PASSWORD',
  'REDIS_URL', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'GOOGLE_APPLICATION_CREDENTIALS'
]);

const SECRETS_ROOT = () => resolve(process.env.SECRETS_MOUNT_DIR || '/var/run/secrets/platform');

async function readConfinedFile(root: string, relPath: string, hint: string): Promise<string> {
  if (!relPath || relPath.includes('\0')) throw badRequest('Invalid secret file path');
  const cleaned = relPath.replace(/^\/+/, '');
  if (cleaned.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw badRequest('Secret file path must not contain traversal segments');
  }
  const full = resolve(root, cleaned);
  if (!full.startsWith(root + sep)) throw badRequest('Secret file path escapes the configured secrets mount');
  const st = await lstat(full).catch(() => { throw unavailable(hint); });
  if (st.isSymbolicLink() || !st.isFile()) throw badRequest('Secret reference must point to a regular file');
  return (await readFile(full, 'utf8')).trim();
}

export async function resolveCredential(ref: string | null | undefined, tenantId = 'global'): Promise<string> {
  if (!ref) throw badRequest('Connector has no credential reference');
  const cacheKey = `${tenantId}:${sha256(ref)}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.value;
  const m = /^(env|file|vault|azurekv|awssm|gcpsm):\/\/(.+)$/.exec(ref);
  if (!m) throw badRequest('Unsupported credential reference');
  const [, scheme, rest] = m;
  let value: string;
  switch (scheme) {
    case 'env': {
      if (!/^[A-Z][A-Z0-9_]{1,127}$/.test(rest)) throw badRequest('Invalid environment variable name');
      if (RESERVED_ENV_VARS.has(rest) || rest.endsWith('_FILE')) {
        throw badRequest(`Environment variable ${rest} is reserved and cannot be used as a connector credential`);
      }
      value = process.env[rest] ?? '';
      if (!value) throw unavailable(`Environment variable ${rest} is not set`);
      break;
    }
    case 'file': {
      const root = SECRETS_ROOT();
      // Accept either file:///var/run/secrets/platform/<name> or file://<name> relative to the secrets mount.
      const rel = rest.startsWith(root + '/') ? rest.slice(root.length + 1) : rest;
      value = await readConfinedFile(root, rel, `file:// secrets must be mounted under ${root}`);
      break;
    }
    case 'vault': {
      const cfg = config();
      if (!cfg.VAULT_ADDR) throw unavailable('VAULT_ADDR is not configured');
      const [rawPath, field = 'value'] = rest.split('#');
      if (!rawPath || rawPath.includes('..') || rawPath.includes('?') || rawPath.startsWith('/') || rawPath.includes('//') || !/^[A-Za-z0-9._/-]+$/.test(rawPath)) {
        throw badRequest('Invalid Vault secret path');
      }
      if (!/^[A-Za-z0-9._-]+$/.test(field)) throw badRequest('Invalid Vault field name');
      let token = cfg.VAULT_TOKEN;
      if (!token && process.env.VAULT_K8S_ROLE) {
        const jwt = (await readFile('/var/run/secrets/kubernetes.io/serviceaccount/token', 'utf8')).trim();
        const login = await fetch(`${cfg.VAULT_ADDR.replace(/\/+$/, '')}/v1/auth/kubernetes/login`, {
          method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ role: process.env.VAULT_K8S_ROLE, jwt }),
          signal: AbortSignal.timeout(10_000)
        });
        if (!login.ok) throw unavailable(`Vault Kubernetes login failed (${login.status})`);
        token = (await login.json() as any)?.auth?.client_token;
      }
      if (!token) throw unavailable('No Vault token available');
      const res = await fetch(`${cfg.VAULT_ADDR.replace(/\/+$/, '')}/v1/${rawPath}`, {
        headers: { 'X-Vault-Token': token }, redirect: 'manual', signal: AbortSignal.timeout(10_000)
      });
      if (!res.ok) throw unavailable(`Vault returned ${res.status}`);
      const body = await res.json() as any;
      value = body?.data?.data?.[field] ?? body?.data?.[field];
      if (!value) throw unavailable(`Vault secret has no field ${field}`);
      break;
    }
    default: {
      const base = resolve(SECRETS_ROOT(), scheme);
      if (rest.includes('..')) throw badRequest('Secret path must not contain traversal segments');
      value = await readConfinedFile(
        base,
        rest.replace(/[^A-Za-z0-9._/-]/g, '_'),
        `${scheme}:// secrets must be mounted by the Secrets Store CSI driver at ${base}/`
      );
    }
  }
  if (cache.size > 5000) cache.clear();
  cache.set(cacheKey, { value, at: Date.now() });
  return value;
}

/** Credentials are often JSON ({"client_id":..,"client_secret":..}); plain strings are returned as {token}. */
export async function resolveCredentialObject(ref: string | null | undefined, tenantId = 'global'): Promise<Record<string, string>> {
  const v = await resolveCredential(ref, tenantId);
  try { const o = JSON.parse(v); if (o && typeof o === 'object') return o; } catch { /* plain */ }
  return { token: v };
}
