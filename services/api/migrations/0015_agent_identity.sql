-- Agent identity and context-based access rules.
--
-- Every agent gets one first-class, non-human identity: a stable subject (a SPIFFE-style URI),
-- a status that can be disabled and re-enabled, or revoked for good, and a sponsor (the person
-- accountable for it). Gateway keys are the identity's credentials. Identities from source
-- platforms (for example a Microsoft Entra Agent ID) stay on platform_link.identity_id and are
-- shown next to it as linked identities.
--
-- Access rules are evaluated by every gateway on every call, after the key is checked: if a rule's
-- assignments include the agent and all of its conditions match the call (network, time, environment,
-- phase, operation, request risk, delegation, credential age), its control applies (block or
-- require approval). Rules in report_only state are evaluated and recorded but never enforced.

CREATE TABLE agent_identity (
  identity_id        uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenant(tenant_id),
  agent_id           uuid NOT NULL UNIQUE REFERENCES agent(agent_id) ON DELETE CASCADE,
  subject            text NOT NULL,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled','revoked')),
  status_reason      text,
  status_changed_at  timestamptz,
  status_changed_by  text,
  sponsor_id         uuid REFERENCES person(person_id) ON DELETE SET NULL,  -- NULL: the agent's owner
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, subject)
);
CREATE INDEX agent_identity_status ON agent_identity (tenant_id, status);
CREATE TRIGGER agent_identity_touch BEFORE UPDATE ON agent_identity FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Issue the identity when the agent is registered, whatever path registered it.
CREATE OR REPLACE FUNCTION agent_identity_issue() RETURNS trigger AS $$
BEGIN
  INSERT INTO agent_identity (tenant_id, agent_id, subject)
  SELECT NEW.tenant_id, NEW.agent_id, 'spiffe://' || t.slug || '/agent/' || NEW.agent_id::text
  FROM tenant t WHERE t.tenant_id = NEW.tenant_id
  ON CONFLICT (agent_id) DO NOTHING;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;
CREATE TRIGGER agent_identity_issue AFTER INSERT ON agent FOR EACH ROW EXECUTE FUNCTION agent_identity_issue();

CREATE TABLE access_rule (
  rule_id        uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenant(tenant_id),
  name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description    text NOT NULL DEFAULT '',
  state          text NOT NULL DEFAULT 'report_only' CHECK (state IN ('on','report_only','off')),
  priority       integer NOT NULL DEFAULT 100 CHECK (priority BETWEEN 0 AND 10000),
  -- {include: {all, agent_ids, risk_tiers, platforms, bu_ids, categories}, exclude: {...}}
  assignments    jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- {networks, schedule, environments, phases, operations, risk, delegated, credential_age_days}
  conditions     jsonb NOT NULL DEFAULT '{}'::jsonb,
  grant_control  text NOT NULL CHECK (grant_control IN ('block','require_approval')),
  created_by     text,
  updated_by     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);
CREATE TRIGGER access_rule_touch BEFORE UPDATE ON access_rule FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_identity','access_rule'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
  END LOOP;
END
$$;

-- Backfill: one identity for every agent that exists already. Retired agents start revoked.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT tenant_id, slug FROM tenant LOOP
    PERFORM set_config('app.tenant_id', r.tenant_id::text, true);
    INSERT INTO agent_identity (tenant_id, agent_id, subject, status, status_reason, status_changed_at, status_changed_by)
    SELECT a.tenant_id, a.agent_id, 'spiffe://' || r.slug || '/agent/' || a.agent_id::text,
      CASE WHEN a.lifecycle_state = 'Retired' THEN 'revoked' ELSE 'active' END,
      CASE WHEN a.lifecycle_state = 'Retired' THEN 'agent retired' END,
      CASE WHEN a.lifecycle_state = 'Retired' THEN now() END,
      CASE WHEN a.lifecycle_state = 'Retired' THEN 'migration' END
    FROM agent a WHERE a.tenant_id = r.tenant_id
    ON CONFLICT (agent_id) DO NOTHING;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END
$$;
