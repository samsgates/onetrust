// OpenID Connect sign-in for a single-page app: authorization code flow with PKCE
// (RFC 7636). Discovery and token exchange happen server-side on the API so tenant admins
// can configure any OIDC provider in Admin -> SSO without browser CORS/CSP overrides or .env changes.

export interface SsoConfig {
  provider?: string;
  issuer: string;
  client_id: string;
  audience?: string;
  scopes?: string;
  authorization_endpoint?: string | null;
  discovery_error?: string;
}

export interface SsoCallbackPayload {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  nonce?: string;
  tenant: string;
  next: string;
}

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function startSso(cfg: SsoConfig, tenant: string, next: string) {
  if (!cfg.authorization_endpoint) {
    throw new Error(cfg.discovery_error || 'Identity provider discovery failed. Verify the Issuer URL in Admin -> SSO.');
  }
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const redirectUri = `${location.origin}/signin`;
  sessionStorage.setItem('oidc', JSON.stringify({ verifier, state, nonce, tenant, next, redirectUri }));
  const u = new URL(cfg.authorization_endpoint);
  u.search = new URLSearchParams({
    client_id: cfg.client_id,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: cfg.scopes || 'openid profile email',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    nonce
  }).toString();
  location.assign(u.toString());
}

/** Reads and validates the OIDC redirect callback so the API can exchange the code server-side. */
export function readSsoCallback(): SsoCallbackPayload | null {
  const p = new URLSearchParams(location.search);
  const err = p.get('error');
  if (err) {
    sessionStorage.removeItem('oidc');
    throw new Error(p.get('error_description') || `Identity provider returned error: ${err}`);
  }
  const code = p.get('code');
  if (!code) return null;
  let saved: any = null;
  try { saved = JSON.parse(sessionStorage.getItem('oidc') ?? 'null'); } catch { saved = null; }
  sessionStorage.removeItem('oidc');
  if (!saved || saved.state !== p.get('state') || !saved.verifier) {
    throw new Error('Sign-in response did not match the request; try again');
  }
  return {
    code,
    codeVerifier: saved.verifier,
    redirectUri: saved.redirectUri || `${location.origin}/signin`,
    nonce: saved.nonce,
    tenant: saved.tenant ?? '',
    next: saved.next ?? '/'
  };
}
