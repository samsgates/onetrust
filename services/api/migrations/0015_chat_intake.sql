-- Intake and approvals from where people already work: Microsoft Teams, Slack and ServiceNow.
-- A "chat app" is one installed Slack app, Teams bot or ServiceNow instance. Inbound calls are
-- verified with the app's signing secret (Slack, ServiceNow) or Bot Framework token (Teams);
-- secrets are stored as references (env://, file://, vault://...), never as values.

ALTER TABLE intake_item ADD COLUMN source_app text NOT NULL DEFAULT 'console'
  CHECK (source_app IN ('console','api','teams','slack','servicenow'));
-- Where to send status updates back: Slack channel and thread, Teams conversation, ServiceNow record.
ALTER TABLE intake_item ADD COLUMN source_meta jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE chat_app (
  app_id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenant(tenant_id),
  kind               text NOT NULL CHECK (kind IN ('teams','slack','servicenow')),
  name               text NOT NULL,
  -- Slack signing secret, ServiceNow shared HMAC secret. Teams uses Bot Framework tokens instead.
  signing_secret_ref text,
  -- Slack bot token (xoxb-), Teams bot app password, ServiceNow "user:password" or bearer token.
  bot_token_ref      text,
  -- Slack workspace (team) id, Teams bot Microsoft App id, ServiceNow instance URL.
  external_id        text,
  -- Slack: approvals_channel. Teams: aad_tenant_id, approvals_conversation. ServiceNow: table.
  settings           jsonb NOT NULL DEFAULT '{}'::jsonb,
  allow_intake       boolean NOT NULL DEFAULT true,
  allow_approvals    boolean NOT NULL DEFAULT true,
  active             boolean NOT NULL DEFAULT true,
  last_event_at      timestamptz,
  created_by         text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_app_tenant ON chat_app (tenant_id, kind) WHERE active;
CREATE TRIGGER chat_app_touch BEFORE UPDATE ON chat_app FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- A Slack or Teams user mapped to a console user. Decisions run with that user's roles.
CREATE TABLE chat_identity (
  tenant_id        uuid NOT NULL REFERENCES tenant(tenant_id),
  app_id           uuid NOT NULL REFERENCES chat_app(app_id) ON DELETE CASCADE,
  external_user_id text NOT NULL,
  user_id          uuid NOT NULL REFERENCES app_user(user_id) ON DELETE CASCADE,
  display_name     text,
  linked_via       text NOT NULL CHECK (linked_via IN ('email','code')),
  linked_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_id, external_user_id)
);
CREATE INDEX chat_identity_user ON chat_identity (tenant_id, user_id);

-- One-time codes a signed-in user types in Slack or Teams ("link 123456") to connect accounts.
CREATE TABLE chat_link_code (
  tenant_id  uuid NOT NULL REFERENCES tenant(tenant_id),
  code_hash  text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES app_user(user_id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);

-- Replay protection: each inbound event is handled once (Slack and Teams retry on timeouts).
CREATE TABLE chat_event (
  tenant_id   uuid NOT NULL REFERENCES tenant(tenant_id),
  app_id      uuid NOT NULL REFERENCES chat_app(app_id) ON DELETE CASCADE,
  event_key   text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_id, event_key)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['chat_app','chat_identity','chat_link_code','chat_event'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
  END LOOP;
END
$$;
