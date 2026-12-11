-- Change actions (CHG), findings, incidents, experiments; Integrations hub (INT) and discovery (DSC).

CREATE TABLE finding (
  finding_id    uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  agent_id      uuid REFERENCES agent(agent_id) ON DELETE CASCADE,
  type          text NOT NULL CHECK (type IN ('below_target','over_cap_80','over_cap_100','quality_drift','policy_violation',
                                              'idle','excess_permissions','orphaned','anomaly','depth_gap','recertification_due',
                                              'hitl_heavy','prompt_bloat','runaway_loop','guardrail_friction','duplicate',
                                              'low_value_confidence','incident','connector')),
  severity      text NOT NULL CHECK (severity IN ('low','medium','high','critical')),
  title         text NOT NULL,
  detail        text NOT NULL DEFAULT '',
  evidence_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  metrics       jsonb NOT NULL DEFAULT '{}'::jsonb,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','resolved','dismissed')),
  dedupe_key    text NOT NULL,
  detected_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz,
  dismissed_reason text
);
CREATE UNIQUE INDEX finding_open_dedupe ON finding (tenant_id, dedupe_key) WHERE status IN ('open','acknowledged');
CREATE INDEX finding_agent ON finding (tenant_id, agent_id, status);

CREATE TABLE recommendation (
  rec_id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id            uuid NOT NULL REFERENCES tenant(tenant_id),
  agent_id             uuid REFERENCES agent(agent_id) ON DELETE CASCADE,
  agent_ids            uuid[] NOT NULL DEFAULT '{}',
  finding_ids          uuid[] NOT NULL DEFAULT '{}',
  playbook             text NOT NULL,
  title                text NOT NULL,
  rationale            text NOT NULL,
  action_type          text NOT NULL,
  proposed_action      jsonb NOT NULL DEFAULT '{}'::jsonb,
  expected_delta_value numeric(18,2) NOT NULL DEFAULT 0,
  expected_risk_delta  numeric(8,2) NOT NULL DEFAULT 0,
  confidence           numeric(3,2) NOT NULL,
  effort               text NOT NULL CHECK (effort IN ('low','medium','high')),
  owner_id             uuid REFERENCES person(person_id),
  evidence             jsonb NOT NULL DEFAULT '{}'::jsonb,
  rank_score           numeric(18,4) NOT NULL DEFAULT 0,
  status               text NOT NULL DEFAULT 'open' CHECK (status IN ('open','accepted','dismissed','in_progress','done')),
  dedupe_key           text NOT NULL,
  decided_by           text,
  decided_at           timestamptz,
  dismiss_reason       text,
  created_at           timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX recommendation_open_dedupe ON recommendation (tenant_id, dedupe_key) WHERE status IN ('open','accepted','in_progress');
CREATE INDEX recommendation_rank ON recommendation (tenant_id, status, rank_score DESC);

CREATE TABLE change_action (
  action_id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id           uuid NOT NULL REFERENCES tenant(tenant_id),
  rec_id              uuid REFERENCES recommendation(rec_id),
  agent_id            uuid REFERENCES agent(agent_id) ON DELETE SET NULL,
  title               text NOT NULL,
  action_type         text NOT NULL CHECK (action_type IN ('pause','resume','restrict','revoke_identity','retire','kill',
                                                           'policy_change','model_route','remove_permissions','itsm_ticket','manual','experiment')),
  executor            text NOT NULL CHECK (executor IN ('itsm','platform','policy','manual','gateway')),
  params              jsonb NOT NULL DEFAULT '{}'::jsonb,
  destructive         boolean NOT NULL DEFAULT false,
  state               text NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed','pending_approval','approved','executing','executed','failed','verified','cancelled','rejected')),
  approval_request_id uuid REFERENCES approval_request(request_id),
  external_ref        text,
  external_status     text,
  requested_by        text NOT NULL,
  approver_id         text,
  executed_at         timestamptz,
  baseline_snapshot   jsonb,
  result              jsonb,
  error               text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX change_action_state ON change_action (tenant_id, state);
CREATE TRIGGER change_action_touch BEFORE UPDATE ON change_action FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE verification (
  verification_id  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenant(tenant_id),
  action_id        uuid NOT NULL REFERENCES change_action(action_id) ON DELETE CASCADE,
  window_days      int NOT NULL,
  due_at           timestamptz NOT NULL,
  before_value     numeric(18,4),
  after_value      numeric(18,4),
  before_volume    numeric(18,4),
  after_volume     numeric(18,4),
  before_quality   jsonb,
  after_quality    jsonb,
  normalised_delta numeric(18,4),
  verdict          text CHECK (verdict IN ('confirmed','no_effect','regressed','insufficient_data')),
  computed_at      timestamptz,
  UNIQUE (action_id, window_days)
);

CREATE TABLE experiment (
  experiment_id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  agent_id      uuid NOT NULL REFERENCES agent(agent_id) ON DELETE CASCADE,
  name          text NOT NULL,
  -- [{"key":"control","model":"gpt-4.1"},{"key":"candidate","model":"gpt-4.1-mini","weight":0.1}]
  variants      jsonb NOT NULL,
  guard         jsonb NOT NULL DEFAULT '{}'::jsonb,   -- {"max_error_rate":0.05,"min_quality":4.0}
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','running','stopped','completed')),
  stop_reason   text,
  started_at    timestamptz,
  ended_at      timestamptz,
  result        jsonb,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE incident (
  incident_id  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenant(tenant_id),
  agent_id     uuid REFERENCES agent(agent_id) ON DELETE SET NULL,
  kind         text NOT NULL,
  severity     text NOT NULL CHECK (severity IN ('low','medium','high','critical')),
  summary      text NOT NULL,
  steps        jsonb NOT NULL DEFAULT '[]'::jsonb,
  opened_by    text NOT NULL,
  opened_at    timestamptz NOT NULL DEFAULT now(),
  contained_at timestamptz,
  closed_at    timestamptz,
  root_cause   text
);

CREATE TABLE connector (
  connector_id     uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenant(tenant_id),
  kind             text NOT NULL,
  name             text NOT NULL,
  version          text NOT NULL DEFAULT '1.0.0',
  pinned_version   text,
  config           jsonb NOT NULL DEFAULT '{}'::jsonb,
  credential_ref   text,
  scopes           text[] NOT NULL DEFAULT '{}',
  act_enabled      boolean NOT NULL DEFAULT false,
  act_approved_by  text,
  enabled          boolean NOT NULL DEFAULT true,
  status           text NOT NULL DEFAULT 'not_connected' CHECK (status IN ('healthy','lagging','error','disabled','not_connected')),
  schedule_seconds int NOT NULL DEFAULT 21600,
  high_water_mark  jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_success_at  timestamptz,
  last_run_at      timestamptz,
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name),
  CHECK (credential_ref IS NULL OR credential_ref ~ '^(env|file|vault|azurekv|awssm|gcpsm)://')
);
CREATE TRIGGER connector_touch BEFORE UPDATE ON connector FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE connector_run (
  run_id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenant(tenant_id),
  connector_id    uuid NOT NULL REFERENCES connector(connector_id) ON DELETE CASCADE,
  function        text NOT NULL CHECK (function IN ('discover','telemetry','cost','evidence','act','test')),
  status          text NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed')),
  started_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  records_read    int NOT NULL DEFAULT 0,
  records_written int NOT NULL DEFAULT 0,
  errors          int NOT NULL DEFAULT 0,
  error_detail    text,
  high_water_mark jsonb
);
CREATE INDEX connector_run_recent ON connector_run (connector_id, started_at DESC);

CREATE TABLE field_mapping (
  mapping_id   uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenant(tenant_id),
  connector_id uuid NOT NULL REFERENCES connector(connector_id) ON DELETE CASCADE,
  object       text NOT NULL,
  -- {"record_id":"number","event_type":{"const":"resolved"},"ts":"resolved_at","fields.reassignment_count":"reassignment_count"}
  mappings     jsonb NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (connector_id, object)
);

CREATE TABLE discovery_run (
  run_id        uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  connector_ids uuid[] NOT NULL,
  trigger       text NOT NULL CHECK (trigger IN ('schedule','manual')),
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','partial')),
  stats         jsonb NOT NULL DEFAULT '{}'::jsonb,
  requested_by  text,
  started_at    timestamptz,
  finished_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE discovery_match (
  match_id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenant(tenant_id),
  run_id             uuid NOT NULL REFERENCES discovery_run(run_id) ON DELETE CASCADE,
  connector_id       uuid REFERENCES connector(connector_id) ON DELETE SET NULL,
  platform           text NOT NULL,
  platform_agent_id  text NOT NULL,
  payload            jsonb NOT NULL,
  candidate_agent_id uuid REFERENCES agent(agent_id) ON DELETE SET NULL,
  method             text,
  confidence         numeric(3,2),
  status             text NOT NULL CHECK (status IN ('review','auto_linked','new','accepted','rejected','linked','unchanged')),
  resolved_by        text,
  resolved_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX discovery_match_status ON discovery_match (tenant_id, status);
