-- Vendor coverage: when an agent is already governed by a vendor's native guardrails
-- (Microsoft Purview DLP, Microsoft Defender for Cloud AI threat protection, ServiceNow
-- Now Assist Guardian, ...), record it so the console shows the coverage and the gateway can
-- skip the checks the vendor already enforces.
--
-- Three sources combine into an agent's coverage (see src/domain/coverage/service.ts):
--   agent.governed_by          what the owner declares ("this agent is governed by Purview")
--   vendor_guardrail           native policies imported from the vendor, with the controls they
--                              enforce, how (block, detect, audit) and which agents they apply to
--   vendor_guardrail_event     results the vendor recorded (blocked or flagged prompts), as proof
--                              the guardrail is working

ALTER TABLE agent ADD COLUMN governed_by text[] NOT NULL DEFAULT '{}';
CREATE INDEX agent_governed_by ON agent USING gin (governed_by);

CREATE TABLE vendor_guardrail (
  guardrail_id  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  connector_id  uuid REFERENCES connector(connector_id) ON DELETE SET NULL,
  provider      text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_]{1,59}$'),
  external_id   text NOT NULL,
  name          text NOT NULL,
  -- Controls the guardrail enforces: pii, secrets, prompt_injection, content_safety, sensitive_topics, audit_logging.
  controls      text[] NOT NULL DEFAULT '{}',
  enforcement   text NOT NULL CHECK (enforcement IN ('block','detect','audit')),
  -- Which agents it covers: {"all": true} | {"platforms": [...]} | {"platform_agent_ids": [...]} | {"agent_ids": [...]}
  applies_to    jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled       boolean NOT NULL DEFAULT true,
  raw           jsonb NOT NULL DEFAULT '{}'::jsonb,
  observed_at   timestamptz NOT NULL DEFAULT now(),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider, external_id)
);
CREATE INDEX vendor_guardrail_fresh ON vendor_guardrail (tenant_id, observed_at DESC) WHERE enabled;

CREATE TABLE vendor_guardrail_event (
  event_id      uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  connector_id  uuid REFERENCES connector(connector_id) ON DELETE SET NULL,
  provider      text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_]{1,59}$'),
  external_id   text NOT NULL,
  agent_id      uuid REFERENCES agent(agent_id) ON DELETE SET NULL,
  agent_hint    text,
  control       text,
  action        text NOT NULL CHECK (action IN ('blocked','flagged','allowed')),
  severity      text,
  title         text NOT NULL DEFAULT '',
  ts            timestamptz NOT NULL,
  raw           jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (tenant_id, provider, external_id)
);
CREATE INDEX vendor_guardrail_event_agent ON vendor_guardrail_event (tenant_id, agent_id, ts DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['vendor_guardrail','vendor_guardrail_event'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
  END LOOP;
END $$;

-- Connectors can import vendor guardrails and their results.
ALTER TABLE connector_run DROP CONSTRAINT IF EXISTS connector_run_function_check;
ALTER TABLE connector_run ADD CONSTRAINT connector_run_function_check
  CHECK (function IN ('discover','telemetry','cost','evidence','act','test','evaluations','guardrails'));
