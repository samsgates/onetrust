-- Shadow AI discovery (FR-DSC-06): AI keys found in code repositories and cloud settings.
-- Only a fingerprint (first 16 hex characters of SHA-256) and the last four characters are kept;
-- the key itself is never stored.
CREATE TABLE shadow_secret (
  secret_id         uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenant(tenant_id),
  fingerprint       text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{16}$'),
  provider          text NOT NULL,
  label             text NOT NULL,
  last4             text NOT NULL CHECK (length(last4) <= 4),
  platform          text NOT NULL,
  platform_agent_id text NOT NULL,
  resource_name     text,
  location          text NOT NULL,
  line              integer,
  url               text,
  connector_id      uuid REFERENCES connector(connector_id) ON DELETE SET NULL,
  status            text NOT NULL DEFAULT 'open' CHECK (status IN ('open','revoked','false_positive','accepted_risk')),
  note              text,
  first_seen_at     timestamptz NOT NULL DEFAULT now(),
  last_seen_at      timestamptz NOT NULL DEFAULT now(),
  resolved_by       text,
  resolved_at       timestamptz,
  UNIQUE (tenant_id, fingerprint, platform, platform_agent_id, location)
);
CREATE INDEX shadow_secret_open ON shadow_secret (tenant_id, status, last_seen_at DESC);

ALTER TABLE shadow_secret ENABLE ROW LEVEL SECURITY;
ALTER TABLE shadow_secret FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON shadow_secret USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());

-- Review queue lookups by source (shadow scanners write payload.source = 'code' | 'cloud').
CREATE INDEX discovery_match_source ON discovery_match (tenant_id, status, (payload->>'source'));
