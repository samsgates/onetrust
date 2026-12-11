import { readFile } from 'node:fs/promises';
import { config } from '../../config.js';
import { badRequest, unavailable } from '../../lib/errors.js';

/**
 * Resolve a credential reference (FR-INT-02). Connectors store only references, never secrets:
 *   env://NAME                    environment variable (for example injected from a Kubernetes Secret)
 *   file:///path/to/secret        file mounted by the Secrets Store CSI driver (Azure Key Vault, AWS Secrets Manager, GCP Secret Manager)
 *   vault://kv/data/path#field    HashiCorp Vault KV v2 over HTTP (VAULT_ADDR, VAULT_TOKEN or Kubernetes auth role)
 * azurekv://, awssm:// and gcpsm:// references are accepted when mounted through the CSI driver at
 * /var/run/secrets/platform/<scheme>/<name>, which keeps workload identity federation in the platform.
 */
const cache = new Map<string, { value: string; at: number }>();

export async function resolveCredential(ref: string | null | undefined): Promise<string> {
  if (!ref) throw badRequest('Connector has no credential reference');
  const hit = cache.get(ref);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.value;
  const m = /^(env|file|vault|azurekv|awssm|gcpsm):\/\/(.+)$/.exec(ref);
  if (!m) throw badRequest('Unsupported credential reference');
  const [, scheme, rest] = m;
  let value: string;
  switch (scheme) {
    case 'env': {
      value = process.env[rest] ?? '';
      if (!value) throw unavailable(`Environment variable ${rest} is not set`);
      break;
    }
    case 'file': value = (await readFile(rest.startsWith('/') ? rest : `/${rest}`, 'utf8')).trim(); break;
    case 'vault': {
      const cfg = config();
      if (!cfg.VAULT_ADDR) throw unavailable('VAULT_ADDR is not configured');
      const [path, field = 'value'] = rest.split('#');
      let token = cfg.VAULT_TOKEN;
      if (!token && process.env.VAULT_K8S_ROLE) {
        const jwt = await readFile('/var/run/secrets/kubernetes.io/serviceaccount/token', 'utf8');
        const login = await fetch(`${cfg.VAULT_ADDR}/v1/auth/kubernetes/login`, { method: 'POST', body: JSON.stringify({ role: process.env.VAULT_K8S_ROLE, jwt }) });
        token = (await login.json() as any)?.auth?.client_token;
      }
      if (!token) throw unavailable('No Vault token available');
      const res = await fetch(`${cfg.VAULT_ADDR}/v1/${path}`, { headers: { 'X-Vault-Token': token }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw unavailable(`Vault returned ${res.status}`);
      const body = await res.json() as any;
      value = body?.data?.data?.[field] ?? body?.data?.[field];
      if (!value) throw unavailable(`Vault secret has no field ${field}`);
      break;
    }
    default:
      value = (await readFile(`/var/run/secrets/platform/${scheme}/${rest.replace(/[^A-Za-z0-9._/-]/g, '_')}`, 'utf8').catch(() => {
        throw unavailable(`${scheme}:// secrets must be mounted by the Secrets Store CSI driver at /var/run/secrets/platform/${scheme}/`);
      })).trim();
  }
  cache.set(ref, { value, at: Date.now() });
  return value;
}

/** Credentials are often JSON ({"client_id":..,"client_secret":..}); plain strings are returned as {token}. */
export async function resolveCredentialObject(ref: string | null | undefined): Promise<Record<string, string>> {
  const v = await resolveCredential(ref);
  try { const o = JSON.parse(v); if (o && typeof o === 'object') return o; } catch { /* plain */ }
  return { token: v };
}
