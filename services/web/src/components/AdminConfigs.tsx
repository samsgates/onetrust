import { useEffect, useState } from 'react';
import { Card, Combobox, Confirm, CopyButton, Empty, ErrorBox, Field, Loading, Modal, MultiSelect, Pill, StatusPill, type SelectOption } from './ui';
import { del, patch, post, put } from '../lib/api';
import { ago, titleCase } from '../lib/format';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

const ROLES = ['tenant_admin', 'governance_lead', 'security_analyst', 'business_owner', 'agent_owner', 'finops_analyst', 'platform_engineer', 'auditor', 'viewer'];

// ---- 1. Single Sign-On (OIDC) ----

const SSO_PROVIDER_PRESETS: Record<string, { label: string; issuerPlaceholder: string; hint: string; showTenantClaim?: boolean }> = {
  okta: { label: 'Okta', issuerPlaceholder: 'https://your-org.okta.com/oauth2/default', hint: 'Use your Okta Authorization Server Issuer URI.' },
  entra_id: { label: 'Microsoft Entra ID (Azure AD)', issuerPlaceholder: 'https://login.microsoftonline.com/<tenant-id>/v2.0', hint: 'Register a Web app in Entra ID and add the Callback URL below. Optionally restrict by Directory (tenant) ID claim.', showTenantClaim: true },
  google: { label: 'Google Workspace', issuerPlaceholder: 'https://accounts.google.com', hint: 'Create an OAuth 2.0 Web Client in Google Cloud Console and add your company domains below.' },
  auth0: { label: 'Auth0', issuerPlaceholder: 'https://your-domain.us.auth0.com', hint: 'Use your Auth0 tenant domain as the Issuer URL.' },
  keycloak: { label: 'Keycloak', issuerPlaceholder: 'https://sso.company.com/realms/main', hint: 'Use the full Keycloak realm URL as the Issuer URL.' },
  custom: { label: 'Custom OIDC provider', issuerPlaceholder: 'https://idp.company.com', hint: 'Any OpenID Connect 1.0 provider supporting /.well-known/openid-configuration and PKCE.' },
};

export function SsoSettings() {
  const sso = useApi<any>('/v1/admin/sso');
  const samlCfg = useApi<any>('/v1/admin/saml');
  const samlReady = Boolean(samlCfg.data?.enabled && samlCfg.data?.idp_sso_url && samlCfg.data?.idp_certs?.length);
  const toast = useToast();
  const [f, setF] = useState<any>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testRes, setTestRes] = useState<any>(null);

  useEffect(() => {
    if (sso.data) {
      setF({
        enabled: Boolean(sso.data.enabled),
        provider: sso.data.provider ?? 'okta',
        issuer: sso.data.issuer ?? '',
        client_id: sso.data.client_id ?? '',
        client_secret: '',
        clear_client_secret: false,
        audience: sso.data.audience ?? '',
        jwks_uri: sso.data.jwks_uri ?? '',
        scopes: sso.data.scopes ?? 'openid profile email',
        default_role: sso.data.default_role ?? 'viewer',
        allowed_domains: sso.data.allowed_domains ?? [],
        tenant_claim: sso.data.tenant_claim ?? '',
        local_auth_enabled: sso.data.local_auth_enabled ?? true,
      });
    }
  }, [sso.data]);

  if (sso.error) return <Card title="Single Sign-On (OIDC)"><ErrorBox error={sso.error} onRetry={sso.reload} /></Card>;
  if (!sso.data || !f) return <Card title="Single Sign-On (OIDC)"><Loading /></Card>;

  const preset = SSO_PROVIDER_PRESETS[f.provider] ?? SSO_PROVIDER_PRESETS.custom;
  const canDisableLocal = samlReady || (f.enabled && Boolean(f.issuer.trim()) && Boolean(f.client_id.trim()));

  const save = async () => {
    setSaving(true);
    try {
      await put('/v1/admin/sso', {
        enabled: f.enabled,
        provider: f.provider,
        issuer: f.issuer.trim() || null,
        client_id: f.client_id.trim() || null,
        ...(f.client_secret.trim() ? { client_secret: f.client_secret.trim() } : {}),
        ...(f.clear_client_secret ? { clear_client_secret: true } : {}),
        audience: f.audience.trim() || null,
        jwks_uri: f.jwks_uri.trim() || null,
        scopes: f.scopes.trim() || 'openid profile email',
        default_role: f.default_role,
        allowed_domains: f.allowed_domains,
        tenant_claim: f.tenant_claim.trim() || null,
        local_auth_enabled: canDisableLocal ? f.local_auth_enabled : true,
      });
      toast('SSO settings saved');
      setTestRes(null);
      sso.reload();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setSaving(false);
    }
  };

  const runTest = async () => {
    setTesting(true);
    setTestRes(null);
    try {
      const r = await post<any>('/v1/admin/sso/test', { issuer: f.issuer.trim() || undefined });
      setTestRes(r);
      if (r.ok) toast('OIDC discovery succeeded');
      else toast(r.error || 'OIDC discovery failed', true);
    } catch (e) {
      setTestRes({ ok: false, error: (e as Error).message });
      toast((e as Error).message, true);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="stack lg">
      <Card
        title="Single Sign-On (OIDC)"
        actions={
          <div className="row" style={{ gap: 8 }}>
            <Pill tone={sso.data.enabled ? 'pos' : undefined}>{sso.data.enabled ? 'SSO enabled' : 'SSO disabled'}</Pill>
            {sso.data.has_client_secret && <Pill tone="info">Client secret encrypted</Pill>}
            {sso.data.updated_at && <span className="muted small">Updated {ago(sso.data.updated_at)}</span>}
          </div>
        }
      >
        <div className="stack lg">
          <div className="banner info">
            <div className="stack" style={{ gap: 4, flex: 1 }}>
              <strong>Redirect / Callback URI to register in your identity provider</strong>
              <span className="mono small">{sso.data.redirect_uri}</span>
              <span className="muted small">OIDC discovery and authorization code exchange run server-side; client secrets are encrypted at rest with AES-256-GCM.</span>
            </div>
            <CopyButton text={sso.data.redirect_uri} label="Copy URI" onCopied={() => toast('Redirect URI copied')} />
          </div>

          <div className="grid g2">
            <Field label="Single Sign-On status">
              <select
                className="input"
                value={String(f.enabled)}
                onChange={(e) => {
                  const enabled = e.target.value === 'true';
                  setF((p: any) => ({ ...p, enabled, local_auth_enabled: enabled || samlReady ? p.local_auth_enabled : true }));
                }}
              >
                <option value="false">Disabled</option>
                <option value="true">Enabled</option>
              </select>
            </Field>
            <Field label="Identity provider" hint={preset.hint}>
              <select
                className="input"
                value={f.provider}
                onChange={(e) => {
                  const provider = e.target.value;
                  setF((p: any) => ({
                    ...p,
                    provider,
                    issuer: !p.issuer && provider === 'google' ? 'https://accounts.google.com' : p.issuer,
                  }));
                }}
              >
                {Object.entries(SSO_PROVIDER_PRESETS).map(([k, v]) => (
                  <option key={k} value={k}>{v.label}</option>
                ))}
              </select>
            </Field>
            <Field label="OIDC Issuer URL" hint="Must expose /.well-known/openid-configuration">
              <input className="input mono" placeholder={preset.issuerPlaceholder} value={f.issuer} onChange={(e) => setF({ ...f, issuer: e.target.value })} />
            </Field>
            <Field label="Client ID">
              <input className="input mono" placeholder="0oa1234567890abcdef" value={f.client_id} onChange={(e) => setF({ ...f, client_id: e.target.value })} />
            </Field>
            <Field
              label="Client secret (optional for PKCE-only public clients)"
              hint={sso.data.has_client_secret ? 'An encrypted client secret is stored. Leave blank to keep it.' : 'Required by confidential OIDC apps (Google, Entra Web apps, Okta Web apps). Stored encrypted.'}
            >
              <input
                className="input mono"
                type="password"
                autoComplete="new-password"
                placeholder={sso.data.has_client_secret ? '•••••••• (saved — enter new value to rotate)' : 'Paste client secret'}
                value={f.client_secret}
                onChange={(e) => setF({ ...f, client_secret: e.target.value, clear_client_secret: false })}
              />
            </Field>
            <Field label="Audience (optional)" hint="Defaults to Client ID when blank">
              <input className="input mono" placeholder="Defaults to Client ID" value={f.audience} onChange={(e) => setF({ ...f, audience: e.target.value })} />
            </Field>
            <Field label="Default role for new SSO users" hint="Assigned on first sign-in (JIT provisioning)">
              <select className="input" value={f.default_role} onChange={(e) => setF({ ...f, default_role: e.target.value })}>
                {ROLES.map((r) => <option key={r} value={r}>{titleCase(r)}</option>)}
              </select>
            </Field>
            <Field label="OAuth scopes" hint="Space-separated (openid is always included)">
              <input className="input mono" value={f.scopes} onChange={(e) => setF({ ...f, scopes: e.target.value })} />
            </Field>
            <Field label="Allowed email domains (optional)" hint="Leave empty to allow any email from this IdP; type a domain (e.g. company.com) and press Enter">
              <MultiSelect
                values={f.allowed_domains}
                onChange={(allowed_domains) => setF({ ...f, allowed_domains })}
                options={[]}
                allowCustom
                placeholder="Any domain from IdP"
                ariaLabel="Allowed email domains"
              />
            </Field>
            <Field
              label="Local / break-glass password sign-in"
              hint={canDisableLocal ? 'Keep enabled while testing SSO; disable once verified to enforce SSO-only sign-in.' : 'Enable and configure OIDC or SAML single sign-on first before disabling local sign-in.'}
            >
              <select
                className="input"
                disabled={!canDisableLocal}
                value={String(canDisableLocal ? f.local_auth_enabled : true)}
                onChange={(e) => setF({ ...f, local_auth_enabled: e.target.value === 'true' })}
              >
                <option value="true">Allowed (recommended for break-glass admin)</option>
                <option value="false">Disabled (SSO only)</option>
              </select>
            </Field>
            {(preset.showTenantClaim || f.tenant_claim) && (
              <Field label="Directory tenant ID claim (tid)" hint="Optional Microsoft Entra ID directory GUID check">
                <input className="input mono" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" value={f.tenant_claim} onChange={(e) => setF({ ...f, tenant_claim: e.target.value })} />
              </Field>
            )}
            <Field label="Custom JWKS URI (optional)" hint="Leave blank to auto-discover from Issuer URL">
              <input className="input mono" placeholder="Auto-discovered from /.well-known/openid-configuration" value={f.jwks_uri} onChange={(e) => setF({ ...f, jwks_uri: e.target.value })} />
            </Field>
          </div>

          {sso.data.has_client_secret && (
            <label className="check small">
              <input
                type="checkbox"
                checked={f.clear_client_secret}
                onChange={(e) => setF({ ...f, clear_client_secret: e.target.checked, client_secret: e.target.checked ? '' : f.client_secret })}
              />
              Remove saved client secret (switch to public PKCE client)
            </label>
          )}

          {testRes && (
            <div className={`banner ${testRes.ok ? 'pos' : 'neg'}`}>
              <div className="stack" style={{ gap: 4 }}>
                <strong>{testRes.ok ? 'OIDC discovery verified' : 'OIDC discovery failed'}</strong>
                {testRes.ok ? (
                  <>
                    <span className="small mono">Authorization: {testRes.authorization_endpoint}</span>
                    <span className="small mono">Token: {testRes.token_endpoint}</span>
                    <span className="small mono">JWKS: {testRes.jwks_uri}</span>
                  </>
                ) : (
                  <span className="small">{testRes.error}</span>
                )}
              </div>
            </div>
          )}

          <div className="row" style={{ gap: 8 }}>
            <button className="btn primary" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save SSO settings'}</button>
            <button className="btn" disabled={testing || !f.issuer.trim()} onClick={runTest}>{testing ? 'Testing…' : 'Test OIDC discovery'}</button>
          </div>
        </div>
      </Card>
    </div>
  );
}

// ---- 2. S3-Compatible Object Storage ----

const STORAGE_PROVIDER_PRESETS: Record<string, { label: string; endpointPlaceholder: string; defaultRegion: string; defaultPathStyle: boolean; hint: string }> = {
  aws_s3: { label: 'Amazon S3', endpointPlaceholder: 'Leave blank for standard AWS S3', defaultRegion: 'us-east-1', defaultPathStyle: false, hint: 'Uses standard AWS S3 endpoints with AES-256 server-side encryption.' },
  cloudflare_r2: { label: 'Cloudflare R2', endpointPlaceholder: 'https://<account-id>.r2.cloudflarestorage.com', defaultRegion: 'auto', defaultPathStyle: true, hint: 'Set Region to "auto" and paste your R2 S3 API endpoint.' },
  minio: { label: 'MinIO / Self-hosted S3', endpointPlaceholder: 'https://minio.company.com', defaultRegion: 'us-east-1', defaultPathStyle: true, hint: 'Enable path-style addressing for MinIO and self-hosted S3 gateways.' },
  gcs_s3: { label: 'Google Cloud Storage (S3 interop)', endpointPlaceholder: 'https://storage.googleapis.com', defaultRegion: 'auto', defaultPathStyle: true, hint: 'Use HMAC access keys from GCS Interoperability settings.' },
  custom: { label: 'Custom S3-compatible', endpointPlaceholder: 'https://s3.provider.example.com', defaultRegion: 'us-east-1', defaultPathStyle: true, hint: 'Works with DigitalOcean Spaces, Wasabi, Backblaze B2, Ceph RGW, or any S3-compatible store.' },
};

const S3_REGION_OPTIONS: SelectOption[] = [
  { value: 'us-east-1', label: 'us-east-1 (N. Virginia)' },
  { value: 'us-east-2', label: 'us-east-2 (Ohio)' },
  { value: 'us-west-2', label: 'us-west-2 (Oregon)' },
  { value: 'eu-west-1', label: 'eu-west-1 (Ireland)' },
  { value: 'eu-west-2', label: 'eu-west-2 (London)' },
  { value: 'eu-central-1', label: 'eu-central-1 (Frankfurt)' },
  { value: 'ap-south-1', label: 'ap-south-1 (Mumbai)' },
  { value: 'ap-southeast-1', label: 'ap-southeast-1 (Singapore)' },
  { value: 'ap-northeast-1', label: 'ap-northeast-1 (Tokyo)' },
  { value: 'auto', label: 'auto (Cloudflare R2 / GCS)' },
];

export function StorageSettings() {
  const st = useApi<any>('/v1/admin/storage');
  const toast = useToast();
  const [f, setF] = useState<any>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testRes, setTestRes] = useState<any>(null);

  useEffect(() => {
    if (st.data) {
      setF({
        driver: st.data.driver ?? 'local',
        provider: st.data.provider ?? 'aws_s3',
        bucket: st.data.bucket ?? '',
        region: st.data.region ?? 'us-east-1',
        endpoint: st.data.endpoint ?? '',
        force_path_style: Boolean(st.data.force_path_style),
        key_prefix: st.data.key_prefix ?? '',
        object_lock_enabled: Boolean(st.data.object_lock_enabled),
        access_key_id: '',
        secret_access_key: '',
        clear_credentials: false,
      });
    }
  }, [st.data]);

  if (st.error) return <Card title="Object storage (S3)"><ErrorBox error={st.error} onRetry={st.reload} /></Card>;
  if (!st.data || !f) return <Card title="Object storage (S3)"><Loading /></Card>;

  const preset = STORAGE_PROVIDER_PRESETS[f.provider] ?? STORAGE_PROVIDER_PRESETS.custom;

  const save = async () => {
    setSaving(true);
    try {
      await put('/v1/admin/storage', {
        driver: f.driver,
        provider: f.provider,
        bucket: f.bucket.trim() || null,
        region: f.region.trim() || 'us-east-1',
        endpoint: f.endpoint.trim() || null,
        force_path_style: f.force_path_style,
        key_prefix: f.key_prefix.trim() || null,
        object_lock_enabled: f.object_lock_enabled,
        ...(f.access_key_id.trim() ? { access_key_id: f.access_key_id.trim() } : {}),
        ...(f.secret_access_key.trim() ? { secret_access_key: f.secret_access_key.trim() } : {}),
        ...(f.clear_credentials ? { clear_credentials: true } : {}),
      });
      toast('Object storage settings saved');
      setTestRes(null);
      st.reload();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setSaving(false);
    }
  };

  const runTest = async () => {
    setTesting(true);
    setTestRes(null);
    try {
      const r = await post<any>('/v1/admin/storage/test', {
        bucket: f.bucket.trim() || undefined,
        region: f.region.trim() || undefined,
        endpoint: f.endpoint.trim() || null,
        force_path_style: f.force_path_style,
        ...(f.access_key_id.trim() ? { access_key_id: f.access_key_id.trim() } : {}),
        ...(f.secret_access_key.trim() ? { secret_access_key: f.secret_access_key.trim() } : {}),
      });
      setTestRes(r);
      if (r.ok) toast(`Connected to S3 bucket ${r.bucket}`);
      else toast(r.error || 'S3 connection failed', true);
    } catch (e) {
      setTestRes({ ok: false, error: (e as Error).message });
      toast((e as Error).message, true);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="stack lg">
      <Card
        title="Object storage (evidence packs, imports & audit anchors)"
        actions={
          <div className="row" style={{ gap: 8 }}>
            <Pill tone={st.data.driver === 's3' ? 'pos' : undefined}>{st.data.driver === 's3' ? `S3: ${st.data.bucket}` : 'Local volume'}</Pill>
            {st.data.has_credentials && <Pill tone="info">Key {st.data.access_key_hint}</Pill>}
            {st.data.updated_at && <span className="muted small">Updated {ago(st.data.updated_at)}</span>}
          </div>
        }
      >
        <div className="stack lg">
          <div className="grid g2">
            <Field label="Storage backend" hint="Existing local files remain readable even after switching to S3.">
              <select className="input" value={f.driver} onChange={(e) => setF({ ...f, driver: e.target.value })}>
                <option value="local">Local filesystem volume</option>
                <option value="s3">S3-compatible object storage</option>
              </select>
            </Field>
            {f.driver === 's3' && (
              <Field label="S3 provider preset" hint={preset.hint}>
                <select
                  className="input"
                  value={f.provider}
                  onChange={(e) => {
                    const provider = e.target.value;
                    const p = STORAGE_PROVIDER_PRESETS[provider] ?? STORAGE_PROVIDER_PRESETS.custom;
                    setF((cur: any) => ({
                      ...cur,
                      provider,
                      region: p.defaultRegion,
                      force_path_style: p.defaultPathStyle,
                      endpoint: provider === 'aws_s3' ? '' : provider === 'gcs_s3' ? 'https://storage.googleapis.com' : cur.endpoint,
                    }));
                  }}
                >
                  {Object.entries(STORAGE_PROVIDER_PRESETS).map(([k, v]) => (
                    <option key={k} value={k}>{v.label}</option>
                  ))}
                </select>
              </Field>
            )}
          </div>

          {f.driver === 's3' && (
            <>
              <div className="grid g2">
                <Field label="Bucket name">
                  <input className="input mono" placeholder="my-control-tower-evidence" value={f.bucket} onChange={(e) => setF({ ...f, bucket: e.target.value })} />
                </Field>
                <Field label="Region">
                  <Combobox value={f.region} onChange={(region) => setF({ ...f, region })} options={S3_REGION_OPTIONS} allowCustom clearable={false} placeholder="us-east-1" ariaLabel="S3 region" />
                </Field>
                <Field label="Custom endpoint URL (optional for AWS S3)" hint={preset.endpointPlaceholder}>
                  <input className="input mono" placeholder={preset.endpointPlaceholder} value={f.endpoint} onChange={(e) => setF({ ...f, endpoint: e.target.value })} />
                </Field>
                <Field label="Object key prefix (optional)" hint="Prefix prepended to every object key, e.g. prod/evidence">
                  <input className="input mono" placeholder="Leave blank for bucket root" value={f.key_prefix} onChange={(e) => setF({ ...f, key_prefix: e.target.value })} />
                </Field>
                <Field label="Addressing style">
                  <select className="input" value={String(f.force_path_style)} onChange={(e) => setF({ ...f, force_path_style: e.target.value === 'true' })}>
                    <option value="false">Virtual-hosted style (AWS S3 default)</option>
                    <option value="true">Path-style (MinIO / R2 / self-hosted)</option>
                  </select>
                </Field>
                <Field label="S3 Object Lock (WORM retention)" hint="Enable only if your bucket has S3 Object Lock turned on">
                  <select className="input" value={String(f.object_lock_enabled)} onChange={(e) => setF({ ...f, object_lock_enabled: e.target.value === 'true' })}>
                    <option value="false">Off (standard bucket)</option>
                    <option value="true">COMPLIANCE lock for evidence & audit anchors</option>
                  </select>
                </Field>
              </div>

              <div className="banner info">
                <div className="stack" style={{ gap: 2 }}>
                  <strong>Encrypted S3 credentials</strong>
                  <span className="small muted">Credentials are encrypted at rest with AES-256-GCM and never shown again. Leave blank to use the host IAM role / instance profile (IRSA).</span>
                </div>
              </div>

              <div className="grid g2">
                <Field label="Access Key ID" hint={st.data.access_key_hint ? `Stored: ${st.data.access_key_hint}` : undefined}>
                  <input
                    className="input mono"
                    autoComplete="off"
                    placeholder={st.data.has_credentials ? `${st.data.access_key_hint} (saved — leave blank to keep)` : 'AKIA...'}
                    value={f.access_key_id}
                    onChange={(e) => setF({ ...f, access_key_id: e.target.value, clear_credentials: false })}
                  />
                </Field>
                <Field label="Secret Access Key">
                  <input
                    className="input mono"
                    type="password"
                    autoComplete="new-password"
                    placeholder={st.data.has_credentials ? '•••••••• (saved — leave blank to keep)' : 'Paste secret access key'}
                    value={f.secret_access_key}
                    onChange={(e) => setF({ ...f, secret_access_key: e.target.value, clear_credentials: false })}
                  />
                </Field>
              </div>

              {st.data.has_credentials && (
                <label className="check small">
                  <input
                    type="checkbox"
                    checked={f.clear_credentials}
                    onChange={(e) => setF({ ...f, clear_credentials: e.target.checked, access_key_id: '', secret_access_key: '' })}
                  />
                  Remove saved S3 credentials (fall back to IAM role)
                </label>
              )}
            </>
          )}

          {testRes && (
            <div className={`banner ${testRes.ok ? 'pos' : 'neg'}`}>
              <div className="stack" style={{ gap: 4 }}>
                <strong>{testRes.ok ? `Connected to bucket "${testRes.bucket}"` : 'S3 connection test failed'}</strong>
                <span className="small">{testRes.ok ? `Region: ${testRes.region}${testRes.endpoint ? ` · Endpoint: ${testRes.endpoint}` : ''}` : testRes.error}</span>
              </div>
            </div>
          )}

          <div className="row" style={{ gap: 8 }}>
            <button className="btn primary" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save storage settings'}</button>
            {f.driver === 's3' && (
              <button className="btn" disabled={testing || !f.bucket.trim()} onClick={runTest}>{testing ? 'Testing…' : 'Test S3 connection'}</button>
            )}
          </div>
        </div>
      </Card>
    </div>
  );
}

// ---- 3. Model API Key Manager (Encrypted in DB, Live Gateway Sync) ----

interface ModelProviderPreset {
  label: string;
  upstream: string;
  style: 'openai' | 'anthropic' | 'bedrock' | 'vertex';
  authHeader: 'authorization' | 'api-key' | 'x-api-key';
  baseUrl: string;
  needsBaseUrl?: boolean;
  needsRegion?: boolean;
  keyLabel: string;
  keyPlaceholder: string;
  keyHint: string;
  multilineKey?: boolean;
}

const MODEL_PROVIDER_PRESETS: Record<string, ModelProviderPreset> = {
  openai: {
    label: 'OpenAI',
    upstream: 'openai',
    style: 'openai',
    authHeader: 'authorization',
    baseUrl: 'https://api.openai.com',
    keyLabel: 'OpenAI API key',
    keyPlaceholder: 'sk-proj-...',
    keyHint: 'Used automatically for /v1/chat/completions, /v1/responses, and /v1/embeddings.',
  },
  anthropic: {
    label: 'Anthropic (Claude)',
    upstream: 'anthropic',
    style: 'anthropic',
    authHeader: 'x-api-key',
    baseUrl: 'https://api.anthropic.com',
    keyLabel: 'Anthropic API key',
    keyPlaceholder: 'sk-ant-...',
    keyHint: 'Used automatically for /v1/messages.',
  },
  azure_openai: {
    label: 'Azure OpenAI',
    upstream: 'azure_openai',
    style: 'openai',
    authHeader: 'api-key',
    baseUrl: '',
    needsBaseUrl: true,
    keyLabel: 'Azure OpenAI API key',
    keyPlaceholder: '32-char Azure API key',
    keyHint: 'Agents call /openai/deployments/{deployment}/chat/completions with header x-upstream: azure_openai.',
  },
  bedrock: {
    label: 'AWS Bedrock',
    upstream: 'bedrock',
    style: 'bedrock',
    authHeader: 'authorization',
    baseUrl: '',
    needsRegion: true,
    keyLabel: 'AWS credentials or Bedrock API key',
    keyPlaceholder: 'AKIA...:secret_access_key  (or JSON {"access_key_id":"...","secret_access_key":"..."})',
    keyHint: 'Supports AWS SigV4 (AKIA:secret or JSON) or a Bedrock bearer API key.',
    multilineKey: true,
  },
  vertex: {
    label: 'Google Vertex AI',
    upstream: 'vertex',
    style: 'vertex',
    authHeader: 'authorization',
    baseUrl: '',
    needsRegion: true,
    keyLabel: 'Google Service Account JSON (or OAuth token)',
    keyPlaceholder: '{"type":"service_account","client_email":"...","private_key":"-----BEGIN PRIVATE KEY-----..."}',
    keyHint: 'Paste the full GCP service account JSON key; the gateway mints short-lived OAuth tokens automatically.',
    multilineKey: true,
  },
  gemini: {
    label: 'Google Gemini API',
    upstream: 'gemini',
    style: 'openai',
    authHeader: 'authorization',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keyLabel: 'Gemini API key',
    keyPlaceholder: 'AIza...',
    keyHint: 'Uses Gemini OpenAI-compatible endpoint. Agents set header x-upstream: gemini.',
  },
  mistral: {
    label: 'Mistral AI',
    upstream: 'mistral',
    style: 'openai',
    authHeader: 'authorization',
    baseUrl: 'https://api.mistral.ai',
    keyLabel: 'Mistral API key',
    keyPlaceholder: 'Mistral API key',
    keyHint: 'Agents set header x-upstream: mistral.',
  },
  cohere: {
    label: 'Cohere',
    upstream: 'cohere',
    style: 'openai',
    authHeader: 'authorization',
    baseUrl: 'https://api.cohere.com/compatibility',
    keyLabel: 'Cohere API key',
    keyPlaceholder: 'Cohere API key',
    keyHint: 'Uses Cohere OpenAI-compatible endpoint. Agents set header x-upstream: cohere.',
  },
  groq: {
    label: 'Groq',
    upstream: 'groq',
    style: 'openai',
    authHeader: 'authorization',
    baseUrl: 'https://api.groq.com/openai',
    keyLabel: 'Groq API key',
    keyPlaceholder: 'gsk_...',
    keyHint: 'Agents set header x-upstream: groq.',
  },
  together: {
    label: 'Together AI',
    upstream: 'together',
    style: 'openai',
    authHeader: 'authorization',
    baseUrl: 'https://api.together.xyz',
    keyLabel: 'Together API key',
    keyPlaceholder: 'Together API key',
    keyHint: 'Agents set header x-upstream: together.',
  },
  custom: {
    label: 'Custom OpenAI / Anthropic / LiteLLM endpoint',
    upstream: 'custom-llm',
    style: 'openai',
    authHeader: 'authorization',
    baseUrl: '',
    needsBaseUrl: true,
    keyLabel: 'Provider API key',
    keyPlaceholder: 'sk-...',
    keyHint: 'Route any self-hosted vLLM, LiteLLM, or private gateway by setting x-upstream to this upstream name.',
  },
};

const CLOUD_REGIONS: SelectOption[] = [
  { value: 'us-east-1', label: 'us-east-1 (AWS N. Virginia)' },
  { value: 'us-west-2', label: 'us-west-2 (AWS Oregon)' },
  { value: 'eu-west-1', label: 'eu-west-1 (AWS Ireland)' },
  { value: 'eu-central-1', label: 'eu-central-1 (AWS Frankfurt)' },
  { value: 'ap-southeast-1', label: 'ap-southeast-1 (AWS Singapore)' },
  { value: 'us-central1', label: 'us-central1 (GCP Iowa)' },
  { value: 'europe-west4', label: 'europe-west4 (GCP Netherlands)' },
  { value: 'asia-southeast1', label: 'asia-southeast1 (GCP Singapore)' },
  { value: 'global', label: 'global (GCP Vertex Global)' },
];

export function ModelKeysManager() {
  const list = useApi<any>('/v1/admin/model-keys');
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<any>(null);
  const [deleting, setDeleting] = useState<any>(null);

  const items: any[] = list.data?.items ?? [];

  return (
    <div className="stack lg">
      <div className="banner info">
        <div className="stack" style={{ gap: 2 }}>
          <strong>Encrypted Model API Key Manager</strong>
          <span className="small muted">
            Store provider keys here instead of in <code className="mono">.env</code>. Keys are encrypted at rest with AES-256-GCM, never shown again in plaintext, and synced to the runtime gateway immediately on save or rotation.
          </span>
        </div>
      </div>

      <Card
        flush
        title="Model provider API keys"
        actions={<button className="btn sm primary" onClick={() => setAdding(true)}>Add model API key</button>}
      >
        <ErrorBox error={list.error} onRetry={list.reload} />
        {!list.data ? (
          <div style={{ padding: 20 }}><Loading /></div>
        ) : items.length === 0 ? (
          <Empty>No model API keys configured yet. Click &ldquo;Add model API key&rdquo; to add OpenAI, Anthropic, Azure OpenAI, Bedrock, Vertex, or custom provider keys.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="t">
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>Upstream name</th>
                  <th>Encrypted key</th>
                  <th>Endpoint / Region</th>
                  <th>Status</th>
                  <th>Last rotated</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {items.map((k: any) => (
                  <tr key={k.key_id}>
                    <td>
                      <strong>{k.display_name}</strong>
                      <div className="muted small">{MODEL_PROVIDER_PRESETS[k.provider]?.label ?? titleCase(k.provider)} · {k.style}</div>
                    </td>
                    <td>
                      <div className="row" style={{ gap: 6 }}>
                        <code className="mono small">{k.upstream_name}</code>
                        <CopyButton text={k.upstream_name} label="Copy" onCopied={() => toast(`Copied upstream "${k.upstream_name}"`)} />
                      </div>
                    </td>
                    <td>
                      <span className="mono small">{k.key_hint}</span>
                      <div className="muted small">AES-256-GCM · {k.auth_header}</div>
                    </td>
                    <td className="small mono" style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {k.base_url || 'Default'}
                      {k.region && <div className="muted">{k.region}</div>}
                    </td>
                    <td><StatusPill status={k.enabled ? 'active' : 'disabled'} /></td>
                    <td className="small">{k.last_rotated_at ? ago(k.last_rotated_at) : '—'}</td>
                    <td className="right">
                      <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                        <button className="btn sm" onClick={() => setEditing(k)}>Edit / Rotate</button>
                        <button
                          className="btn sm ghost"
                          onClick={async () => {
                            try {
                              await patch(`/v1/admin/model-keys/${k.key_id}`, { enabled: !k.enabled });
                              toast(k.enabled ? `${k.display_name} disabled` : `${k.display_name} enabled`);
                              list.reload();
                            } catch (e) { toast((e as Error).message, true); }
                          }}
                        >
                          {k.enabled ? 'Disable' : 'Enable'}
                        </button>
                        <button className="btn sm ghost" onClick={() => setDeleting(k)}>Delete</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {adding && (
        <ModelKeyModal
          onClose={() => setAdding(false)}
          onDone={() => { setAdding(false); list.reload(); }}
        />
      )}
      {editing && (
        <ModelKeyModal
          existing={editing}
          onClose={() => setEditing(null)}
          onDone={() => { setEditing(null); list.reload(); }}
        />
      )}
      {deleting && (
        <Confirm
          danger
          title={`Delete model API key "${deleting.display_name}"`}
          confirmLabel="Delete key"
          body={<p>Remove the encrypted key for upstream <code className="mono">{deleting.upstream_name}</code>? The gateway will immediately stop authorizing calls to this upstream.</p>}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            try {
              await del(`/v1/admin/model-keys/${deleting.key_id}`);
              toast('Model API key deleted');
              list.reload();
            } catch (e) { toast((e as Error).message, true); }
          }}
        />
      )}
    </div>
  );
}

function ModelKeyModal({ existing, onClose, onDone }: { existing?: any; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const isEdit = Boolean(existing);
  const initialProvider = existing?.provider ?? 'openai';
  const initPreset = MODEL_PROVIDER_PRESETS[initialProvider] ?? MODEL_PROVIDER_PRESETS.openai;
  const [f, setF] = useState({
    provider: initialProvider,
    upstream_name: existing?.upstream_name ?? initPreset.upstream,
    display_name: existing?.display_name ?? initPreset.label,
    style: (existing?.style ?? initPreset.style) as ModelProviderPreset['style'],
    auth_header: (existing?.auth_header ?? initPreset.authHeader) as ModelProviderPreset['authHeader'],
    base_url: existing?.base_url ?? initPreset.baseUrl,
    region: existing?.region ?? '',
    api_key: '',
    enabled: existing ? Boolean(existing.enabled) : true,
  });
  const [busy, setBusy] = useState(false);

  const preset = MODEL_PROVIDER_PRESETS[f.provider] ?? MODEL_PROVIDER_PRESETS.custom;

  const onProviderChange = (provider: string) => {
    const p = MODEL_PROVIDER_PRESETS[provider] ?? MODEL_PROVIDER_PRESETS.custom;
    setF((cur) => ({
      ...cur,
      provider,
      upstream_name: isEdit ? cur.upstream_name : p.upstream,
      display_name: isEdit ? cur.display_name : p.label,
      style: p.style,
      auth_header: p.authHeader,
      base_url: p.baseUrl,
      region: p.needsRegion ? (cur.region || (provider === 'vertex' ? 'us-central1' : 'us-east-1')) : '',
    }));
  };

  const valid =
    f.display_name.trim().length >= 2 &&
    /^[a-z0-9][a-z0-9_-]{0,60}$/.test(f.upstream_name.trim()) &&
    (isEdit || f.api_key.trim().length >= 4) &&
    (!preset.needsBaseUrl || f.base_url.trim().startsWith('http')) &&
    ((f.style !== 'bedrock' && f.style !== 'vertex') || Boolean(f.region.trim()) || Boolean(f.base_url.trim()));

  const submit = async () => {
    setBusy(true);
    try {
      if (isEdit) {
        await patch(`/v1/admin/model-keys/${existing.key_id}`, {
          provider: f.provider,
          display_name: f.display_name.trim(),
          style: f.style,
          auth_header: f.auth_header,
          base_url: f.base_url.trim() || null,
          region: f.region.trim() || null,
          enabled: f.enabled,
          ...(f.api_key.trim() ? { api_key: f.api_key.trim() } : {}),
        });
        toast(f.api_key.trim() ? 'Model API key rotated and synced to gateway' : 'Model API key updated');
      } else {
        await post('/v1/admin/model-keys', {
          provider: f.provider,
          upstream_name: f.upstream_name.trim().toLowerCase(),
          display_name: f.display_name.trim(),
          api_key: f.api_key.trim(),
          style: f.style,
          auth_header: f.auth_header,
          base_url: f.base_url.trim() || null,
          region: f.region.trim() || null,
          enabled: f.enabled,
        });
        toast('Model API key encrypted and synced to gateway');
      }
      onDone();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      wide
      title={isEdit ? `Edit / Rotate: ${existing.display_name}` : 'Add model API key'}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy || !valid} onClick={submit}>
            {busy ? 'Saving…' : isEdit ? (f.api_key.trim() ? 'Rotate & save' : 'Save changes') : 'Encrypt & save key'}
          </button>
        </>
      }
    >
      <div className="stack">
        <div className="grid g2">
          <Field label="Model provider" hint={preset.keyHint}>
            <select className="input" value={f.provider} onChange={(e) => onProviderChange(e.target.value)}>
              {Object.entries(MODEL_PROVIDER_PRESETS).map(([k, v]) => (
                <option key={k} value={k}>{v.label}</option>
              ))}
            </select>
          </Field>
          <Field label="Display name">
            <input className="input" value={f.display_name} onChange={(e) => setF({ ...f, display_name: e.target.value })} placeholder="e.g. OpenAI Production" />
          </Field>
          <Field label="Upstream name (x-upstream)" hint={isEdit ? 'Upstream identifier cannot be renamed' : 'Lowercase letters, digits, hyphens or underscores (e.g. openai, anthropic, azure_openai)'}>
            <input className="input mono" disabled={isEdit} value={f.upstream_name} onChange={(e) => setF({ ...f, upstream_name: e.target.value.toLowerCase() })} />
          </Field>
          <Field label="Wire protocol style">
            <select className="input" value={f.style} onChange={(e) => setF({ ...f, style: e.target.value as any })}>
              <option value="openai">OpenAI-compatible (/v1/chat/completions, /v1/responses)</option>
              <option value="anthropic">Anthropic Messages (/v1/messages)</option>
              <option value="bedrock">AWS Bedrock native (SigV4 / Converse)</option>
              <option value="vertex">Google Vertex AI native (OAuth / generateContent)</option>
            </select>
          </Field>
          <Field label="Base URL" hint={preset.needsBaseUrl ? 'Required (e.g. https://my-res.openai.azure.com)' : 'Leave blank to use provider default'}>
            <input className="input mono" placeholder={preset.baseUrl || 'https://...'} value={f.base_url} onChange={(e) => setF({ ...f, base_url: e.target.value })} />
          </Field>
          {(f.style === 'bedrock' || f.style === 'vertex' || preset.needsRegion) ? (
            <Field label="Cloud region" hint="Required for AWS Bedrock SigV4 signing or Vertex AI regional endpoints">
              <Combobox value={f.region} onChange={(region) => setF({ ...f, region })} options={CLOUD_REGIONS} allowCustom placeholder="us-east-1" ariaLabel="Cloud region" />
            </Field>
          ) : (
            <Field label="Auth header">
              <select className="input" value={f.auth_header} onChange={(e) => setF({ ...f, auth_header: e.target.value as any })}>
                <option value="authorization">Authorization: Bearer &lt;key&gt;</option>
                <option value="x-api-key">x-api-key: &lt;key&gt; (Anthropic)</option>
                <option value="api-key">api-key: &lt;key&gt; (Azure OpenAI)</option>
              </select>
            </Field>
          )}
        </div>

        <Field
          label={isEdit ? `New ${preset.keyLabel} (leave blank to keep ${existing.key_hint})` : preset.keyLabel}
          hint="Encrypted with AES-256-GCM before saving to PostgreSQL; never returned in API responses."
        >
          {preset.multilineKey ? (
            <textarea
              className="input mono"
              rows={4}
              placeholder={isEdit ? `Leave blank to keep ${existing.key_hint}, or paste new credential to rotate` : preset.keyPlaceholder}
              value={f.api_key}
              onChange={(e) => setF({ ...f, api_key: e.target.value })}
            />
          ) : (
            <input
              className="input mono"
              type="password"
              autoComplete="new-password"
              placeholder={isEdit ? `•••••••• (${existing.key_hint} — leave blank to keep)` : preset.keyPlaceholder}
              value={f.api_key}
              onChange={(e) => setF({ ...f, api_key: e.target.value })}
            />
          )}
        </Field>

        <label className="check small">
          <input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} />
          Enabled for gateway traffic
        </label>
      </div>
    </Modal>
  );
}
