// OpenID Connect sign-in for a single-page app: authorization code flow with PKCE
// (RFC 7636). The identity provider's id_token is exchanged for a platform session by
// POST /v1/auth/oidc/exchange, which verifies it against the configured issuer.

export interface SsoConfig { issuer: string; client_id: string; audience?: string }

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function discovery(issuer: string) {
  const r = await fetch(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
  if (!r.ok) throw new Error('Could not reach the identity provider');
  return r.json() as Promise<{ authorization_endpoint: string; token_endpoint: string }>;
}

export async function startSso(cfg: SsoConfig, tenant: string, next: string) {
  const d = await discovery(cfg.issuer);
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  sessionStorage.setItem('oidc', JSON.stringify({ verifier, state, nonce, tenant, next }));
  const u = new URL(d.authorization_endpoint);
  u.search = new URLSearchParams({
    client_id: cfg.client_id, response_type: 'code', redirect_uri: `${location.origin}/signin`, scope: 'openid profile email',
    code_challenge: challenge, code_challenge_method: 'S256', state, nonce
  }).toString();
  location.assign(u.toString());
}

/** Completes the redirect. Returns the id_token and where to go next, or null if this is not a callback. */
export async function finishSso(cfg: SsoConfig): Promise<{ idToken: string; tenant: string; next: string } | null> {
  const p = new URLSearchParams(location.search);
  const code = p.get('code');
  if (!code) return null;
  let saved: any = null;
  try { saved = JSON.parse(sessionStorage.getItem('oidc') ?? 'null'); } catch { saved = null; }
  sessionStorage.removeItem('oidc');
  if (!saved || saved.state !== p.get('state')) throw new Error('Sign-in response did not match the request; try again');
  const d = await discovery(cfg.issuer);
  const r = await fetch(d.token_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: `${location.origin}/signin`, client_id: cfg.client_id, code_verifier: saved.verifier })
  });
  const tok = await r.json();
  if (!r.ok || !tok.id_token) throw new Error(tok.error_description ?? 'The identity provider refused the sign-in');
  const parts = String(tok.id_token).split('.');
  if (parts.length < 2) throw new Error('Invalid identity token received');
  const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const payload = JSON.parse(atob(padded));
  if (payload.nonce !== saved.nonce) throw new Error('Sign-in response did not match the request; try again');
  return { idToken: tok.id_token, tenant: saved.tenant, next: saved.next };
}
