-- Agent registry (REG): agents, versions, platform links, catalogue and dependency graph.

CREATE TABLE model (
  model_id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id           uuid NOT NULL REFERENCES tenant(tenant_id),
  provider            text NOT NULL,
  name                text NOT NULL,
  version             text,
  input_price_per_1k  numeric(18,8) NOT NULL DEFAULT 0,
  output_price_per_1k numeric(18,8) NOT NULL DEFAULT 0,
  currency            char(3) NOT NULL DEFAULT 'USD',
  tier                text NOT NULL DEFAULT 'standard' CHECK (tier IN ('frontier','standard','small')),
  deprecation_date    date,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider, name)
);

CREATE TABLE tool (
  tool_id      uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenant(tenant_id),
  name         text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('api','mcp','function','rpa')),
  endpoint     text,
  owner_id     uuid REFERENCES person(person_id),
  risk_rating  text NOT NULL DEFAULT 'medium' CHECK (risk_rating IN ('low','medium','high','critical')),
  is_write     boolean NOT NULL DEFAULT false,
  vulnerable   boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE data_source (
  data_source_id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenant(tenant_id),
  system         text NOT NULL,
  name           text NOT NULL,
  classification text NOT NULL DEFAULT 'internal',
  owner_id       uuid REFERENCES person(person_id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, system, name)
);

CREATE TABLE agent (
  agent_id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenant(tenant_id),
  slug               text NOT NULL,
  name               text NOT NULL,
  description        text NOT NULL DEFAULT '',
  purpose            text NOT NULL DEFAULT '',
  category           text NOT NULL CHECK (category IN ('CONV','TASK','AUTO','MAS','RPA','CODE','DATA','GOVA','GRDA','OBSA','VALA','CHGA')),
  platform           text NOT NULL,
  bu_id              uuid REFERENCES business_unit(bu_id),
  cost_centre        text,
  owner_id           uuid REFERENCES person(person_id),
  tech_owner_id      uuid REFERENCES person(person_id),
  autonomy_level     smallint NOT NULL DEFAULT 0 CHECK (autonomy_level BETWEEN 0 AND 4),
  risk_tier          smallint NOT NULL DEFAULT 3 CHECK (risk_tier BETWEEN 1 AND 4),
  risk_score         numeric(5,2) NOT NULL DEFAULT 0,
  lifecycle_state    text NOT NULL DEFAULT 'Discovered'
                     CHECK (lifecycle_state IN ('Discovered','Intake','Registered','Approved','Active','Restricted','Paused','Retiring','Retired')),
  integration_depth  text NOT NULL DEFAULT 'D0' CHECK (integration_depth IN ('D0','D1','D2','D3','D4')),
  data_classes       text[] NOT NULL DEFAULT '{}',
  user_population    text,
  external_actions   boolean NOT NULL DEFAULT false,
  regulated_use      boolean NOT NULL DEFAULT false,
  environments       text[] NOT NULL DEFAULT '{}',
  tools              text[] NOT NULL DEFAULT '{}',
  models             text[] NOT NULL DEFAULT '{}',
  policy_keys        text[] NOT NULL DEFAULT '{}',
  custom_attributes  jsonb NOT NULL DEFAULT '{}'::jsonb,
  regulatory         jsonb NOT NULL DEFAULT '{}'::jsonb,
  current_version_id uuid,
  recertify_due      date,
  last_recertified_at timestamptz,
  last_run_at        timestamptz,
  first_run_at       timestamptz,
  timezone           text NOT NULL DEFAULT 'UTC',
  approval_channel   text,
  fallback_model     text,
  content_capture    boolean NOT NULL DEFAULT false,
  content_retention_days int NOT NULL DEFAULT 30 CHECK (content_retention_days BETWEEN 1 AND 30),
  sampling_rate      numeric(4,3) NOT NULL DEFAULT 1.0 CHECK (sampling_rate > 0 AND sampling_rate <= 1),
  manifest_source    text,
  orphaned_at        timestamptz,
  search             tsvector GENERATED ALWAYS AS (
                       setweight(to_tsvector('simple', coalesce(name,'')), 'A') ||
                       setweight(to_tsvector('english', coalesce(purpose,'')), 'B') ||
                       setweight(to_tsvector('english', coalesce(description,'')), 'C')) STORED,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  retired_at         timestamptz,
  UNIQUE (tenant_id, slug)
);
CREATE INDEX agent_state ON agent (tenant_id, lifecycle_state);
CREATE INDEX agent_filters ON agent (tenant_id, platform, category, risk_tier);
CREATE INDEX agent_bu ON agent (tenant_id, bu_id);
CREATE INDEX agent_owner ON agent (tenant_id, owner_id);
CREATE INDEX agent_search ON agent USING gin (search);
CREATE INDEX agent_name_trgm ON agent USING gin (name gin_trgm_ops);
CREATE INDEX agent_purpose_trgm ON agent USING gin (purpose gin_trgm_ops);
CREATE TRIGGER agent_touch BEFORE UPDATE ON agent FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE agent_version (
  agent_version_id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenant(tenant_id),
  agent_id         uuid NOT NULL REFERENCES agent(agent_id) ON DELETE CASCADE,
  version_no       int NOT NULL,
  model_refs       text[] NOT NULL DEFAULT '{}',
  prompt_hash      text,
  toolset_hash     text,
  tools            text[] NOT NULL DEFAULT '{}',
  permissions      jsonb NOT NULL DEFAULT '{}'::jsonb,
  policy_hash      text,
  change_reason    text,
  created_by       text,
  valid_from       timestamptz NOT NULL DEFAULT now(),
  valid_to         timestamptz,
  UNIQUE (agent_id, version_no)
);
CREATE INDEX agent_version_validity ON agent_version (agent_id, valid_from DESC);
ALTER TABLE agent ADD CONSTRAINT agent_current_version_fk
  FOREIGN KEY (current_version_id) REFERENCES agent_version(agent_version_id) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE agent_state_transition (
  transition_id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  agent_id      uuid NOT NULL REFERENCES agent(agent_id) ON DELETE CASCADE,
  from_state    text,
  to_state      text NOT NULL,
  event         text NOT NULL,
  actor         text NOT NULL,
  reason        text,
  at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_state_transition_agent ON agent_state_transition (agent_id, at DESC);

CREATE TABLE platform_link (
  link_id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id            uuid NOT NULL REFERENCES tenant(tenant_id),
  agent_id             uuid NOT NULL REFERENCES agent(agent_id) ON DELETE CASCADE,
  platform             text NOT NULL,
  platform_agent_id    text NOT NULL,
  identity_id          text,
  endpoint_fingerprint text,
  match_method         text NOT NULL CHECK (match_method IN ('explicit','platform_id','identity','fingerprint','similarity','manual')),
  match_confidence     numeric(3,2) NOT NULL DEFAULT 1,
  connector_id         uuid,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, platform, platform_agent_id)
);
CREATE INDEX platform_link_identity ON platform_link (tenant_id, identity_id) WHERE identity_id IS NOT NULL;
CREATE INDEX platform_link_fingerprint ON platform_link (tenant_id, endpoint_fingerprint) WHERE endpoint_fingerprint IS NOT NULL;

CREATE TABLE dependency (
  dependency_id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  from_type     text NOT NULL CHECK (from_type IN ('agent','model','tool','data_source','process')),
  from_id       text NOT NULL,
  to_type       text NOT NULL CHECK (to_type IN ('agent','model','tool','data_source','process')),
  to_id         text NOT NULL,
  relation      text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, from_type, from_id, to_type, to_id, relation)
);
CREATE INDEX dependency_to ON dependency (tenant_id, to_type, to_id);

-- Agent credentials for the gateway and SDKs. Only a SHA-256 hash of the secret is kept.
CREATE TABLE agent_key (
  key_id      uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenant(tenant_id),
  agent_id    uuid NOT NULL REFERENCES agent(agent_id) ON DELETE CASCADE,
  prefix      text NOT NULL UNIQUE,
  key_hash    text NOT NULL,
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz
);
