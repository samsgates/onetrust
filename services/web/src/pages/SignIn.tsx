import { useEffect, useState } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { Icon } from '../components/icons';
import { Field } from '../components/ui';
import { get, qs } from '../lib/api';
import { brand } from '../lib/brand';
import { readSsoCallback, startSso, type SsoConfig } from '../lib/oidc';
import { useSession } from '../lib/session';
import { useTheme } from '../lib/theme';
import { useDebouncedValue } from '../lib/useApi';

interface AuthConfig { tenant: { slug: string; name: string; region: string } | null; sso: SsoConfig | null; saml?: { label: string; login_url: string } | null; local_auth: boolean }

const PROVIDER_LABELS: Record<string, string> = {
  okta: 'Okta',
  entra_id: 'Microsoft Entra ID',
  google: 'Google Workspace',
  auth0: 'Auth0',
  keycloak: 'Keycloak',
};

function safeNext(raw: string | null | undefined): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/';
  return raw;
}

export function SignIn() {
  const { me, signIn, signInWithOidcCode, signInWithSamlCode } = useSession();
  const { dark, toggle } = useTheme();
  const [params] = useSearchParams();
  const nav = useNavigate();
  const [tenant, setTenant] = useState(params.get('tenant') ?? localStorage.getItem('tenant') ?? '');
  const debouncedTenant = useDebouncedValue(tenant, 300);
  const [cfg, setCfg] = useState<AuthConfig | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const next = safeNext(params.get('next'));

  useEffect(() => {
    const controller = new AbortController();
    get<AuthConfig>(`/v1/auth/config${qs({ tenant: debouncedTenant })}`, controller.signal)
      .then(setCfg)
      .catch(() => { if (!controller.signal.aborted) setCfg({ tenant: null, sso: null, local_auth: false }); });
    return () => controller.abort();
  }, [debouncedTenant]);

  useEffect(() => {
    if (!params.get('code') && !params.get('error')) return;
    let cb;
    try {
      cb = readSsoCallback();
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    if (!cb) return;
    setBusy(true);
    signInWithOidcCode(cb.tenant, {
      code: cb.code,
      code_verifier: cb.codeVerifier,
      redirect_uri: cb.redirectUri,
      nonce: cb.nonce
    })
      .then(() => {
        if (cb.tenant) localStorage.setItem('tenant', cb.tenant);
        nav(safeNext(cb.next), { replace: true });
      })
      .catch((e) => setError((e as Error).message))
      .finally(() => setBusy(false));
  }, [params, signInWithOidcCode, nav]);

  // SAML: the assertion consumer service redirects here with a one-time code (or an error) in the fragment.
  useEffect(() => {
    if (!window.location.hash) return;
    const h = new URLSearchParams(window.location.hash.slice(1));
    const code = h.get('saml_code');
    const err = h.get('saml_error');
    if (!code && !err) return;
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    if (err) { setError(err); return; }
    setBusy(true);
    signInWithSamlCode(code!)
      .then((to) => {
        const slug = params.get('tenant');
        if (slug) localStorage.setItem('tenant', slug);
        nav(safeNext(to), { replace: true });
      })
      .catch((e) => setError((e as Error).message))
      .finally(() => setBusy(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (me) return <Navigate to={next} replace />;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      await signIn(tenant, email, password);
      if (tenant) localStorage.setItem('tenant', tenant);
      nav(next, { replace: true });
    } catch (err) {
      setError((err as Error).message);
    } finally { setBusy(false); }
  };

  const ssoLabel = cfg?.sso?.provider && PROVIDER_LABELS[cfg.sso.provider]
    ? `Continue with ${PROVIDER_LABELS[cfg.sso.provider]}`
    : 'Continue with single sign-on';

  return (
    <div className="signin">
      <section className="signin-hero">
        <div className="row" style={{ gap: 12 }}>
          <div className="brand-mark" style={{ background: 'var(--pt)', color: 'var(--pb)' }}><Icon name="check" /></div>
          <div className="stack" style={{ gap: 0 }}><strong style={{ fontSize: 20 }}>{brand.name}</strong>{brand.workingName && <span style={{ opacity: .7, fontSize: 12 }}>Working name</span>}</div>
        </div>
        <div className="stack lg">
          <h1 style={{ fontSize: 40, lineHeight: '48px', fontWeight: 800 }}>{brand.tagline}</h1>
          <p style={{ opacity: .8, fontSize: 16, lineHeight: '24px', maxWidth: 520 }}>Register, govern, observe and value every agent across Microsoft, ServiceNow, Salesforce, AWS, Google, Databricks, SAP and your own code.</p>
          <div className="chips">{['Governance', 'Observe', 'Feedback', 'Change action'].map((c) => <span key={c} className="pill" style={{ background: 'rgba(127,127,127,.2)', color: 'inherit' }}>{c}</span>)}</div>
        </div>
        <span style={{ opacity: .6, fontSize: 12 }}>{brand.productName}</span>
      </section>
      <section className="signin-form">
        <div className="stack lg" style={{ width: 'min(400px, 100%)' }}>
          <div className="row between"><h2 style={{ fontSize: 24 }}>Sign in</h2><button className="btn sm" onClick={toggle} aria-label="Switch theme"><Icon name={dark ? 'sun' : 'moon'} />{dark ? 'Light' : 'Dark'}</button></div>
          <p className="muted">Use your organisation account.{cfg?.sso || cfg?.saml ? ` ${brand.name} never sees your password.` : ''}</p>
          <Field label="Organisation"><input className="input" value={tenant} onChange={(e) => setTenant(e.target.value.trim())} placeholder="Your tenant (leave blank for the default)" autoComplete="organization" /></Field>
          {cfg?.sso && (
            <button className="btn primary" disabled={busy || !cfg.sso.authorization_endpoint} onClick={() => startSso(cfg.sso!, tenant, next).catch((e) => setError(e.message))}>
              {busy ? 'Redirecting…' : ssoLabel}
            </button>
          )}
          {cfg?.saml && (
            <button
              className={`btn ${cfg.sso ? '' : 'primary'}`}
              disabled={busy}
              onClick={() => { if (tenant) localStorage.setItem('tenant', tenant); window.location.assign(`${cfg.saml!.login_url}?next=${encodeURIComponent(next)}`); }}
            >
              {busy ? 'Redirecting…' : `Continue with ${cfg.saml.label}`}
            </button>
          )}
          {cfg?.sso?.discovery_error && <div className="banner warn small">SSO discovery warning: {cfg.sso.discovery_error}</div>}
          {(cfg?.sso || cfg?.saml) && cfg.local_auth && <div className="row" style={{ justifyContent: 'center' }}><span className="muted small">or break-glass account</span></div>}
          {cfg?.local_auth && (
            <form className="stack lg" onSubmit={submit}>
              <Field label="Work email"><input className="input" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" /></Field>
              <Field label="Password"><input className="input" type="password" required value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" /></Field>
              <button className={`btn ${cfg?.sso || cfg?.saml ? '' : 'primary'}`} type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
            </form>
          )}
          {cfg && !cfg.sso && !cfg.saml && !cfg.local_auth && <div className="banner warn">No sign-in method is enabled for this tenant. Contact a tenant administrator to configure SSO.</div>}
          {error && <div className="banner neg" role="alert">{error}</div>}
          {cfg?.tenant && <span className="muted small">{cfg.tenant.name} · Region {cfg.tenant.region}</span>}
        </div>
      </section>
    </div>
  );
}
