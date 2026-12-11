-- Core: tenancy, identity, audit, jobs, outbox, notifications.
-- Every tenant-owned table carries tenant_id and is protected by row-level security
-- keyed on the transaction setting app.tenant_id (set by the API for each request).

CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- UUIDv7 (time ordered) generator, used as a default where rows are created in SQL.
CREATE OR REPLACE FUNCTION uuid_generate_v7() RETURNS uuid AS $$
DECLARE
  unix_ts_ms bytea;
  uuid_bytes bytea;
BEGIN
  unix_ts_ms := substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3);
  uuid_bytes := unix_ts_ms || gen_random_bytes(10);
  uuid_bytes := set_byte(uuid_bytes, 6, (b'0111' || get_byte(uuid_bytes, 6)::bit(4))::bit(8)::int);
  uuid_bytes := set_byte(uuid_bytes, 8, (b'10' || get_byte(uuid_bytes, 8)::bit(6))::bit(8)::int);
  RETURN encode(uuid_bytes, 'hex')::uuid;
END
$$ LANGUAGE plpgsql VOLATILE;

-- Current tenant from the transaction setting; NULL when unset so policies return no rows.
CREATE OR REPLACE FUNCTION app_tenant() RETURNS uuid AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION forbid_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$ LANGUAGE plpgsql;

-- Tenants are looked up before a tenant context exists (sign-in), so no RLS here.
CREATE TABLE tenant (
  tenant_id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  slug               text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name               text NOT NULL,
  region             text NOT NULL DEFAULT 'eu-west',
  deployment_mode    text NOT NULL DEFAULT 'single_tenant'
                     CHECK (deployment_mode IN ('saas','hybrid','single_tenant','air_gapped')),
  kms_key_ref        text,
  reporting_currency char(3) NOT NULL DEFAULT 'USD',
  oidc_issuer        text,
  oidc_tenant_claim  text,
  settings           jsonb NOT NULL DEFAULT '{}'::jsonb,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER tenant_touch BEFORE UPDATE ON tenant FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE business_unit (
  bu_id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenant(tenant_id),
  parent_bu_id   uuid REFERENCES business_unit(bu_id),
  key            text NOT NULL,
  name           text NOT NULL,
  cost_centre    text,
  budget_monthly numeric(18,2),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, key)
);

-- Directory people (owners, approvers, HITL staff). Synced from SCIM and HR feeds.
CREATE TABLE person (
  person_id     uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  directory_id  text,
  email         text,
  email_hash    text,
  display_name  text NOT NULL,
  manager_id    uuid REFERENCES person(person_id),
  bu_id         uuid REFERENCES business_unit(bu_id),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','left')),
  left_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, directory_id)
);
CREATE UNIQUE INDEX person_email_uq ON person (tenant_id, lower(email)) WHERE email IS NOT NULL;
CREATE TRIGGER person_touch BEFORE UPDATE ON person FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Console users.
CREATE TABLE app_user (
  user_id        uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenant(tenant_id),
  person_id      uuid REFERENCES person(person_id),
  email          text NOT NULL,
  display_name   text NOT NULL,
  auth_provider  text NOT NULL CHECK (auth_provider IN ('local','oidc','scim')),
  external_id    text,
  password_hash  text,
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  theme          text NOT NULL DEFAULT 'system' CHECK (theme IN ('light','dark','system')),
  locale         text NOT NULL DEFAULT 'en',
  is_break_glass boolean NOT NULL DEFAULT false,
  failed_logins  int NOT NULL DEFAULT 0,
  locked_until   timestamptz,
  last_login_at  timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX app_user_email_uq ON app_user (tenant_id, lower(email));
CREATE UNIQUE INDEX app_user_ext_uq ON app_user (tenant_id, external_id) WHERE external_id IS NOT NULL;
CREATE TRIGGER app_user_touch BEFORE UPDATE ON app_user FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE user_role (
  tenant_id  uuid NOT NULL REFERENCES tenant(tenant_id),
  user_id    uuid NOT NULL REFERENCES app_user(user_id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('tenant_admin','governance_lead','security_analyst','business_owner',
                                           'agent_owner','finops_analyst','platform_engineer','auditor','viewer')),
  bu_ids     uuid[],          -- NULL means every business unit
  granted_by uuid,
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, role)
);

CREATE TABLE refresh_token (
  token_id    uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenant(tenant_id),
  user_id     uuid NOT NULL REFERENCES app_user(user_id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  family_id   uuid NOT NULL,
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- OAuth 2.0 client-credentials clients for automation, SCIM and CI.
CREATE TABLE api_client (
  client_id     text PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  name          text NOT NULL,
  secret_hash   text NOT NULL,
  roles         text[] NOT NULL,
  scopes        text[] NOT NULL DEFAULT '{}',
  bu_ids        uuid[],
  created_by    uuid,
  last_used_at  timestamptz,
  expires_at    timestamptz,
  revoked_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Just-in-time elevation for privileged actions (section 11.2).
CREATE TABLE elevation (
  elevation_id  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  user_id       uuid NOT NULL REFERENCES app_user(user_id),
  privilege     text NOT NULL,
  reason        text NOT NULL,
  approved_by   uuid,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','rejected','expired')),
  expires_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE idempotency_key (
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  key           text NOT NULL,
  method        text NOT NULL,
  path          text NOT NULL,
  request_hash  text NOT NULL,
  status_code   int,
  response_body jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

-- Tamper-evident, hash-chained audit log (FR-ADM-03, section 11.6).
CREATE TABLE audit_event (
  event_id     uuid NOT NULL DEFAULT uuid_generate_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenant(tenant_id),
  seq          bigint NOT NULL,
  actor_type   text NOT NULL CHECK (actor_type IN ('user','client','system','agent')),
  actor_id     text NOT NULL,
  actor_name   text,
  action       text NOT NULL,
  subject_type text,
  subject_id   text,
  before_hash  text,
  after_hash   text,
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip           text,
  trace_id     text,
  at           timestamptz NOT NULL DEFAULT now(),
  prev_hash    text NOT NULL,
  hash         text NOT NULL,
  PRIMARY KEY (tenant_id, seq)
);
CREATE INDEX audit_event_subject ON audit_event (tenant_id, subject_type, subject_id);
CREATE INDEX audit_event_at ON audit_event (tenant_id, at DESC);
CREATE TRIGGER audit_event_immutable BEFORE UPDATE OR DELETE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE audit_anchor (
  tenant_id   uuid NOT NULL REFERENCES tenant(tenant_id),
  seq         bigint NOT NULL,
  hash        text NOT NULL,
  location    text,
  anchored_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, seq)
);

-- Transactional outbox for CloudEvents (webhooks, notifications, internal consumers).
CREATE TABLE outbox_event (
  event_id      uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  type          text NOT NULL,
  subject       text,
  data          jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz
);
CREATE INDEX outbox_pending ON outbox_event (created_at) WHERE dispatched_at IS NULL;

CREATE TABLE webhook_subscription (
  sub_id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenant(tenant_id),
  name              text NOT NULL,
  url               text NOT NULL CHECK (url ~ '^https://'),
  secret_encrypted  text NOT NULL,
  event_types       text[] NOT NULL,
  active            boolean NOT NULL DEFAULT true,
  created_by        uuid,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE webhook_delivery (
  delivery_id     uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenant(tenant_id),
  sub_id          uuid NOT NULL REFERENCES webhook_subscription(sub_id) ON DELETE CASCADE,
  event_id        uuid NOT NULL,
  event_type      text NOT NULL,
  attempt         int NOT NULL DEFAULT 0,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed','abandoned')),
  response_code   int,
  last_error      text,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  delivered_at    timestamptz,
  UNIQUE (sub_id, event_id)
);
CREATE INDEX webhook_delivery_due ON webhook_delivery (next_attempt_at) WHERE status = 'pending';

-- Durable background jobs (cross-tenant; only the worker reads this table).
CREATE TABLE job (
  job_id        uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid REFERENCES tenant(tenant_id),
  kind          text NOT NULL,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','dead')),
  run_at        timestamptz NOT NULL DEFAULT now(),
  attempts      int NOT NULL DEFAULT 0,
  max_attempts  int NOT NULL DEFAULT 5,
  locked_by     text,
  locked_at     timestamptz,
  last_error    text,
  result        jsonb,
  dedupe_key    text,
  created_by    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);
CREATE INDEX job_ready ON job (run_at) WHERE status = 'queued';
CREATE UNIQUE INDEX job_dedupe ON job (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued','running');

CREATE TABLE schedule_state (
  name         text PRIMARY KEY,
  last_run_at  timestamptz
);

CREATE TABLE notification (
  notification_id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenant(tenant_id),
  user_id         uuid REFERENCES app_user(user_id) ON DELETE CASCADE,
  role            text,
  kind            text NOT NULL CHECK (kind IN ('approval','breach','finding','policy','recertify','connector','change','system')),
  severity        text NOT NULL DEFAULT 'info' CHECK (severity IN ('info','low','medium','high','critical')),
  title           text NOT NULL,
  body            text,
  link            text,
  subject_type    text,
  subject_id      text,
  read_at         timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notification_inbox ON notification (tenant_id, created_at DESC);

CREATE TABLE notification_channel (
  channel_id   uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenant(tenant_id),
  kind         text NOT NULL CHECK (kind IN ('teams','slack','email')),
  name         text NOT NULL,
  target_ref   text NOT NULL,       -- secret reference (env://, file://, vault://) or address
  event_kinds  text[] NOT NULL DEFAULT '{approval,breach,finding}',
  active       boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE custom_attribute_def (
  tenant_id    uuid NOT NULL REFERENCES tenant(tenant_id),
  key          text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{0,62}$'),
  label        text NOT NULL,
  type         text NOT NULL CHECK (type IN ('string','number','enum','date','user','url')),
  enum_values  text[],
  required     boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, key)
);
