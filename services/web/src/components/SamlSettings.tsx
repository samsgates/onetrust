import { useEffect, useState } from 'react';
import { Card, CopyButton, ErrorBox, Field, Loading, MultiSelect, Pill } from './ui';
import { post, put } from '../lib/api';
import { ago, titleCase } from '../lib/format';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';

const ROLES = ['tenant_admin', 'governance_lead', 'security_analyst', 'business_owner', 'agent_owner', 'finops_analyst', 'platform_engineer', 'auditor', 'viewer'];

interface SamlCert { subject: string; not_after: string | null; fingerprint_sha256: string | null }

/** SAML 2.0 single sign-on: the service-provider details to give the IdP, and the IdP details to trust. */
export function SamlSettings({ onSaved }: { onSaved?: () => void }) {
  const saml = useApi<any>('/v1/admin/saml');
  const toast = useToast();
  const [f, setF] = useState<any>(null);
  const [metadataXml, setMetadataXml] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (saml.data) {
      setF({
        enabled: Boolean(saml.data.enabled),
        label: saml.data.label ?? 'SAML single sign-on',
        idp_entity_id: saml.data.idp_entity_id ?? '',
        idp_sso_url: saml.data.idp_sso_url ?? '',
        new_cert: '',
        new_certs: null as string[] | null,
        email_attribute: saml.data.email_attribute ?? '',
        name_attribute: saml.data.name_attribute ?? '',
        want_response_signed: Boolean(saml.data.want_response_signed),
        default_role: saml.data.default_role ?? 'viewer',
        allowed_domains: saml.data.allowed_domains ?? [],
      });
    }
  }, [saml.data]);

  if (saml.error) return <Card title="Single Sign-On (SAML 2.0)"><ErrorBox error={saml.error} onRetry={saml.reload} /></Card>;
  if (!saml.data || !f) return <Card title="Single Sign-On (SAML 2.0)"><Loading /></Card>;

  const importMetadata = async () => {
    try {
      const r = await post<any>('/v1/admin/saml/parse-metadata', { xml: metadataXml });
      setF({ ...f, idp_entity_id: r.idp_entity_id ?? f.idp_entity_id, idp_sso_url: r.idp_sso_url ?? f.idp_sso_url, new_certs: r.idp_certs, new_cert: '' });
      toast(`Metadata read: ${r.idp_certs.length} signing certificate${r.idp_certs.length === 1 ? '' : 's'}`);
      setMetadataXml('');
    } catch (e) {
      toast((e as Error).message, true);
    }
  };

  const save = async () => {
    setSaving(true);
    try {
      const certs = f.new_certs ?? (f.new_cert.trim() ? [f.new_cert.trim()] : undefined);
      await put('/v1/admin/saml', {
        enabled: f.enabled,
        label: f.label.trim() || 'SAML single sign-on',
        idp_entity_id: f.idp_entity_id.trim() || null,
        idp_sso_url: f.idp_sso_url.trim() || null,
        ...(certs ? { idp_certs: certs } : {}),
        email_attribute: f.email_attribute.trim() || null,
        name_attribute: f.name_attribute.trim() || null,
        want_response_signed: f.want_response_signed,
        default_role: f.default_role,
        allowed_domains: f.allowed_domains,
      });
      toast('SAML settings saved');
      saml.reload();
      onSaved?.();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setSaving(false);
    }
  };

  const certs: SamlCert[] = saml.data.idp_certs ?? [];

  return (
    <Card
      title="Single Sign-On (SAML 2.0)"
      actions={
        <div className="row" style={{ gap: 8 }}>
          <Pill tone={saml.data.enabled ? 'pos' : undefined}>{saml.data.enabled ? 'SAML enabled' : 'SAML disabled'}</Pill>
          {saml.data.updated_at && <span className="muted small">Updated {ago(saml.data.updated_at)}</span>}
        </div>
      }
    >
      <div className="stack lg">
        <div className="banner info">
          <div className="stack" style={{ gap: 4, flex: 1 }}>
            <strong>Register these in your identity provider</strong>
            <span className="small">Entity ID / audience: <span className="mono">{saml.data.sp_entity_id}</span></span>
            <span className="small">Assertion consumer service (HTTP-POST): <span className="mono">{saml.data.acs_url}</span></span>
            <span className="muted small">Assertions must be signed. Sign-in is service-provider initiated; responses are checked for audience, destination, time window, the request they answer, and replay.</span>
          </div>
          <div className="stack" style={{ gap: 6 }}>
            <CopyButton text={saml.data.acs_url} label="Copy ACS URL" onCopied={() => toast('ACS URL copied')} />
            <a className="btn sm" href={saml.data.metadata_url} target="_blank" rel="noreferrer">SP metadata</a>
          </div>
        </div>

        <Field label="Import IdP metadata XML (optional)" hint="Paste the federation metadata from Okta, Entra ID, Ping or ADFS to fill in the fields below">
          <textarea className="input mono" rows={3} value={metadataXml} onChange={(e) => setMetadataXml(e.target.value)} placeholder='<EntityDescriptor entityID="…">' />
        </Field>
        <div className="row"><button className="btn sm" disabled={metadataXml.trim().length < 20} onClick={importMetadata}>Read metadata</button></div>

        <div className="grid g2">
          <Field label="SAML status">
            <select className="input" value={String(f.enabled)} onChange={(e) => setF({ ...f, enabled: e.target.value === 'true' })}>
              <option value="false">Disabled</option>
              <option value="true">Enabled</option>
            </select>
          </Field>
          <Field label="Button label" hint="Shown on the sign-in screen">
            <input className="input" value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} />
          </Field>
          <Field label="IdP entity ID (issuer)" hint="Responses from any other issuer are rejected">
            <input className="input mono" value={f.idp_entity_id} onChange={(e) => setF({ ...f, idp_entity_id: e.target.value })} placeholder="http://www.okta.com/exk…" />
          </Field>
          <Field label="IdP single sign-on URL (HTTP-Redirect)">
            <input className="input mono" value={f.idp_sso_url} onChange={(e) => setF({ ...f, idp_sso_url: e.target.value })} placeholder="https://company.okta.com/app/…/sso/saml" />
          </Field>
          <Field
            label="IdP signing certificate"
            hint={f.new_certs ? `${f.new_certs.length} certificate(s) from metadata will replace the saved ones` : certs.length ? 'Leave blank to keep the saved certificate(s); paste a PEM to replace them' : 'Paste the X.509 certificate (PEM)'}
          >
            <textarea className="input mono" rows={3} value={f.new_cert} disabled={Boolean(f.new_certs)} onChange={(e) => setF({ ...f, new_cert: e.target.value })} placeholder="-----BEGIN CERTIFICATE-----" />
          </Field>
          <Field label="Default role for new SAML users" hint="Assigned on first sign-in (JIT provisioning)">
            <select className="input" value={f.default_role} onChange={(e) => setF({ ...f, default_role: e.target.value })}>
              {ROLES.map((r) => <option key={r} value={r}>{titleCase(r)}</option>)}
            </select>
          </Field>
          <Field label="Email attribute (optional)" hint="Defaults to email, mail or the Microsoft emailaddress claim, then an email-format NameID">
            <input className="input mono" value={f.email_attribute} onChange={(e) => setF({ ...f, email_attribute: e.target.value })} />
          </Field>
          <Field label="Display name attribute (optional)" hint="Defaults to displayName, or given name and surname">
            <input className="input mono" value={f.name_attribute} onChange={(e) => setF({ ...f, name_attribute: e.target.value })} />
          </Field>
          <Field label="Allowed email domains (optional)" hint="Leave empty to allow any email from this IdP">
            <MultiSelect values={f.allowed_domains} onChange={(allowed_domains) => setF({ ...f, allowed_domains })} options={[]} allowCustom placeholder="Any domain from IdP" ariaLabel="Allowed SAML email domains" />
          </Field>
          <Field label="Also require the whole response to be signed">
            <select className="input" value={String(f.want_response_signed)} onChange={(e) => setF({ ...f, want_response_signed: e.target.value === 'true' })}>
              <option value="false">No (assertion signature is required either way)</option>
              <option value="true">Yes</option>
            </select>
          </Field>
        </div>

        {certs.length > 0 && (
          <div className="stack" style={{ gap: 4 }}>
            <strong className="small">Trusted IdP certificates</strong>
            {certs.map((c, i) => (
              <span key={i} className="small mono">{c.subject} · expires {c.not_after ? new Date(c.not_after).toLocaleDateString() : 'unknown'} · SHA-256 {c.fingerprint_sha256?.slice(0, 23)}…</span>
            ))}
          </div>
        )}

        <div className="row" style={{ gap: 8 }}>
          <button className="btn primary" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save SAML settings'}</button>
        </div>
      </div>
    </Card>
  );
}
