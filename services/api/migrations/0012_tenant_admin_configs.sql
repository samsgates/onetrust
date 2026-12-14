-- Tenant-scoped SSO (OIDC), S3 object storage, and encrypted Model API Key Manager.
-- Moves SSO, object storage, and model provider credentials out of global .env variables
-- into per-tenant, RLS-isolated, AES-256-GCM encrypted configuration managed in Admin.

-- 1. Single Sign-On (OIDC) configuration per tenant.
CREATE TABLE IF NOT EXISTS tenant_sso_config (
  tenant_id           uuid PRIMARY KEY REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  enabled             boolean NOT NULL DEFAULT false,
  provider            text NOT NULL DEFAULT 'custom'
                      CHECK (provider IN ('okta','entra_id','google','auth0','keycloak','custom')),
  issuer              text,
  client_id           text,
  client_secret_enc   text,
  audience            text,
  jwks_uri            text,
  scopes              text NOT NULL DEFAULT 'openid profile email',
  default_role        text NOT NULL DEFAULT 'viewer'
                      CHECK (default_role IN (
                        'tenant_admin','governance_lead','security_analyst','business_owner',
                        'agent_owner','finops_analyst','platform_engineer','auditor','viewer'
                      )),
  allowed_domains     text[] NOT NULL DEFAULT '{}',
  tenant_claim        text,
  local_auth_enabled  boolean NOT NULL DEFAULT true,
  updated_by          text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS tenant_sso_config_touch ON tenant_sso_config;
CREATE TRIGGER tenant_sso_config_touch
  BEFORE UPDATE ON tenant_sso_config
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

ALTER TABLE tenant_sso_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_sso_config FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON tenant_sso_config;
CREATE POLICY tenant_isolation ON tenant_sso_config
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());

-- 2. Object storage (Local or S3-compatible) configuration per tenant.
CREATE TABLE IF NOT EXISTS tenant_storage_config (
  tenant_id              uuid PRIMARY KEY REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  driver                 text NOT NULL DEFAULT 'local' CHECK (driver IN ('local','s3')),
  provider               text NOT NULL DEFAULT 'aws_s3'
                         CHECK (provider IN ('aws_s3','cloudflare_r2','minio','gcs_s3','custom')),
  bucket                 text,
  region                 text NOT NULL DEFAULT 'us-east-1',
  endpoint               text,
  force_path_style       boolean NOT NULL DEFAULT false,
  key_prefix             text,
  object_lock_enabled    boolean NOT NULL DEFAULT false,
  access_key_id_enc      text,
  secret_access_key_enc  text,
  access_key_hint        text,
  updated_by             text,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS tenant_storage_config_touch ON tenant_storage_config;
CREATE TRIGGER tenant_storage_config_touch
  BEFORE UPDATE ON tenant_storage_config
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

ALTER TABLE tenant_storage_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_storage_config FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON tenant_storage_config;
CREATE POLICY tenant_isolation ON tenant_storage_config
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());

-- 3. Encrypted Model API Key Manager per tenant (consumed by the runtime gateway).
CREATE TABLE IF NOT EXISTS tenant_provider_key (
  key_id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenant(tenant_id) ON DELETE CASCADE,
  provider          text NOT NULL
                    CHECK (provider IN (
                      'openai','anthropic','azure_openai','bedrock','vertex',
                      'gemini','mistral','cohere','groq','together','custom'
                    )),
  upstream_name     text NOT NULL CHECK (upstream_name ~ '^[a-z0-9][a-z0-9_-]{0,60}$'),
  display_name      text NOT NULL,
  api_key_enc       text NOT NULL,
  key_hint          text NOT NULL,
  style             text NOT NULL DEFAULT 'openai'
                    CHECK (style IN ('openai','anthropic','bedrock','vertex')),
  base_url          text,
  region            text,
  auth_header       text NOT NULL DEFAULT 'authorization'
                    CHECK (auth_header IN ('authorization','api-key','x-api-key')),
  enabled           boolean NOT NULL DEFAULT true,
  last_rotated_at   timestamptz NOT NULL DEFAULT now(),
  created_by        text,
  updated_by        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, upstream_name)
);

CREATE INDEX IF NOT EXISTS idx_tenant_provider_key_tenant_enabled
  ON tenant_provider_key (tenant_id, enabled);

DROP TRIGGER IF EXISTS tenant_provider_key_touch ON tenant_provider_key;
CREATE TRIGGER tenant_provider_key_touch
  BEFORE UPDATE ON tenant_provider_key
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

ALTER TABLE tenant_provider_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_provider_key FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON tenant_provider_key;
CREATE POLICY tenant_isolation ON tenant_provider_key
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
