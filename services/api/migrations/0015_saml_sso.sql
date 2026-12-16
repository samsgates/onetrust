-- SAML 2.0 single sign-on (service-provider side), per tenant.
-- OIDC stays in tenant_sso_config; SAML has its own table so a tenant can run either, or both
-- while migrating between identity providers.

ALTER TABLE app_user DROP CONSTRAINT IF EXISTS app_user_auth_provider_check;
ALTER TABLE app_user ADD CONSTRAINT app_user_auth_provider_check
  CHECK (auth_provider IN ('local','oidc','scim','saml'));

CREATE TABLE IF NOT EXISTS tenant_saml_config (
  tenant_id             uuid PRIMARY KEY REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  enabled               boolean NOT NULL DEFAULT false,
  label                 text NOT NULL DEFAULT 'SAML single sign-on',
  idp_entity_id         text,
  idp_sso_url           text,
  -- One or more PEM certificates (several during a signing-key rollover).
  idp_certs             text[] NOT NULL DEFAULT '{}',
  email_attribute       text,
  name_attribute        text,
  want_response_signed  boolean NOT NULL DEFAULT false,
  default_role          text NOT NULL DEFAULT 'viewer'
                        CHECK (default_role IN (
                          'tenant_admin','governance_lead','security_analyst','business_owner',
                          'agent_owner','finops_analyst','platform_engineer','auditor','viewer'
                        )),
  allowed_domains       text[] NOT NULL DEFAULT '{}',
  updated_by            text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS tenant_saml_config_touch ON tenant_saml_config;
CREATE TRIGGER tenant_saml_config_touch
  BEFORE UPDATE ON tenant_saml_config
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Outstanding AuthnRequests (InResponseTo validation) bound to the browser that started them.
CREATE TABLE IF NOT EXISTS saml_request (
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  request_id    text NOT NULL,
  binding_hash  text NOT NULL,
  next_path     text NOT NULL DEFAULT '/',
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, request_id)
);
CREATE INDEX IF NOT EXISTS saml_request_expiry ON saml_request (expires_at);

-- Assertion IDs already accepted, kept until the assertion would expire (replay protection).
CREATE TABLE IF NOT EXISTS saml_assertion_seen (
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  assertion_id  text NOT NULL,
  expires_at    timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, assertion_id)
);
CREATE INDEX IF NOT EXISTS saml_assertion_seen_expiry ON saml_assertion_seen (expires_at);

-- One-time codes the console swaps for a session after the assertion consumer service accepts a response.
CREATE TABLE IF NOT EXISTS saml_login_code (
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  code_hash     text PRIMARY KEY,
  user_id       uuid NOT NULL REFERENCES app_user(user_id) ON DELETE CASCADE,
  binding_hash  text NOT NULL,
  next_path     text NOT NULL DEFAULT '/',
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_saml_config','saml_request','saml_assertion_seen','saml_login_code'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
  END LOOP;
END $$;
