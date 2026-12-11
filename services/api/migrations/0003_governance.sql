-- Governance and policy (GOV): policies as code, signed bundles, risk, controls, approvals, evidence.

CREATE TABLE policy (
  policy_id      uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenant(tenant_id),
  key            text NOT NULL CHECK (key ~ '^[a-z0-9][a-z0-9._-]{1,80}$'),
  name           text NOT NULL,
  description    text NOT NULL DEFAULT '',
  owner_id       uuid REFERENCES person(person_id),
  -- scope: {"all":true} or any of {"bu_ids":[],"categories":[],"tiers":[],"agent_ids":[],"min_autonomy":n}
  scope          jsonb NOT NULL DEFAULT '{"all":true}'::jsonb,
  phases         text[] NOT NULL DEFAULT '{model_call,tool_call,output}',
  latest_version int NOT NULL DEFAULT 0,
  active_version int,
  mode           text NOT NULL DEFAULT 'off' CHECK (mode IN ('off','monitor','enforce')),
  fail_mode      text NOT NULL DEFAULT 'open' CHECK (fail_mode IN ('open','closed')),
  status         text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','retired')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, key)
);
CREATE TRIGGER policy_touch BEFORE UPDATE ON policy FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE policy_version (
  policy_id      uuid NOT NULL REFERENCES policy(policy_id) ON DELETE CASCADE,
  version        int NOT NULL,
  tenant_id      uuid NOT NULL REFERENCES tenant(tenant_id),
  rego           text NOT NULL,
  tests_rego     text NOT NULL DEFAULT '',
  builder        jsonb,
  status         text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','tested','active','superseded','failed')),
  test_result    jsonb,
  dry_run_result jsonb,
  tested_at      timestamptz,
  dry_run_at     timestamptz,
  created_by     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  activated_at   timestamptz,
  activated_by   text,
  PRIMARY KEY (policy_id, version)
);

-- Named policy sets ("baseline-itsm") that expand into agent.policy_keys when applied.
CREATE TABLE policy_set (
  set_id      uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenant(tenant_id),
  key         text NOT NULL,
  name        text NOT NULL,
  policy_keys text[] NOT NULL,
  description text NOT NULL DEFAULT '',
  UNIQUE (tenant_id, key)
);

-- Signed distribution that gateways load (policy_bundle in section 8.1).
CREATE TABLE policy_bundle (
  bundle_id    uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenant(tenant_id),
  revision     bigint NOT NULL,
  manifest     jsonb NOT NULL,
  sha256       text NOT NULL,
  signature    text NOT NULL,
  key_id       text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, revision)
);

CREATE TABLE risk_assessment (
  assessment_id    uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenant(tenant_id),
  agent_id         uuid NOT NULL REFERENCES agent(agent_id) ON DELETE CASCADE,
  agent_version_id uuid REFERENCES agent_version(agent_version_id),
  answers          jsonb NOT NULL,
  signals          jsonb NOT NULL,
  score            numeric(5,2) NOT NULL,
  computed_tier    smallint NOT NULL CHECK (computed_tier BETWEEN 1 AND 4),
  override_tier    smallint CHECK (override_tier BETWEEN 1 AND 4),
  override_reason  text,
  approver_id      uuid,
  eu_ai_act_class  text,
  created_by       text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (override_tier IS NULL OR (override_reason IS NOT NULL AND length(override_reason) > 0))
);

-- Control library (global, versioned regulatory content) and tenant-editable mappings.
CREATE TABLE control (
  control_id    text PRIMARY KEY,
  framework     text NOT NULL CHECK (framework IN ('EU_AI_ACT','NIST_AI_RMF','ISO_42001','ISO_23894')),
  clause        text NOT NULL,
  title         text NOT NULL,
  description   text NOT NULL,
  content_version text NOT NULL DEFAULT '2026.1'
);

CREATE TABLE control_mapping (
  mapping_id    uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  control_id    text NOT NULL REFERENCES control(control_id),
  evidence_type text NOT NULL CHECK (evidence_type IN ('risk_assessment','owner','telemetry','policy','approval_policy','hitl',
                                                       'evaluation','guardrail','findings','change','contract','profile',
                                                       'disclosure','audit','recertification','model_card')),
  policy_key    text,
  -- applies_when: {"tiers":[1,2]} or {"eu_classes":["high"]}; empty means always
  applies_when  jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (tenant_id, control_id, evidence_type)
);

CREATE TABLE approval_request (
  request_id    uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  subject_type  text NOT NULL CHECK (subject_type IN ('agent_transition','contract','change_action','intake','gateway_hold','policy_activation','elevation','ledger_correction')),
  subject_id    text NOT NULL,
  agent_id      uuid REFERENCES agent(agent_id) ON DELETE SET NULL,
  title         text NOT NULL,
  mode          text NOT NULL DEFAULT 'parallel' CHECK (mode IN ('sequential','parallel')),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired','cancelled')),
  requested_by  text NOT NULL,
  context       jsonb NOT NULL DEFAULT '{}'::jsonb,
  due_at        timestamptz,
  on_timeout    text NOT NULL DEFAULT 'escalate' CHECK (on_timeout IN ('deny','approve','escalate')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  decided_at    timestamptz
);
CREATE INDEX approval_request_pending ON approval_request (tenant_id, status, created_at DESC);

CREATE TABLE approval_step (
  step_id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  request_id       uuid NOT NULL REFERENCES approval_request(request_id) ON DELETE CASCADE,
  tenant_id        uuid NOT NULL REFERENCES tenant(tenant_id),
  step_order       int NOT NULL DEFAULT 1,
  approver_role    text,
  approver_user_id uuid REFERENCES app_user(user_id),
  delegated_to     uuid REFERENCES app_user(user_id),
  decision         text NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending','approved','rejected','skipped')),
  comment          text,
  evidence         jsonb NOT NULL DEFAULT '[]'::jsonb,
  decided_by       uuid,
  decided_at       timestamptz,
  due_at           timestamptz,
  reminded_at      timestamptz,
  escalated_at     timestamptz,
  CHECK (approver_role IS NOT NULL OR approver_user_id IS NOT NULL)
);
CREATE INDEX approval_step_request ON approval_step (request_id, step_order);

CREATE TABLE evidence_pack (
  pack_id       uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  agent_id      uuid NOT NULL REFERENCES agent(agent_id),
  period_from   date NOT NULL,
  period_to     date NOT NULL,
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed')),
  manifest      jsonb,
  signature     text,
  key_id        text,
  storage_refs  jsonb,
  error         text,
  requested_by  text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz
);

-- Mirror of relationship tuples written to OpenFGA (for listing, review and export).
CREATE TABLE access_tuple (
  tenant_id   uuid NOT NULL REFERENCES tenant(tenant_id),
  subject     text NOT NULL,     -- e.g. agent:l1-support-resolver, group:l1#member
  relation    text NOT NULL,
  object      text NOT NULL,     -- e.g. tool:servicenow.incident.update
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  PRIMARY KEY (tenant_id, subject, relation, object)
);
