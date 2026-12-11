-- Intake and onboarding (INTK) and portfolio waves (PRT).

CREATE TABLE wave (
  wave_id        uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenant(tenant_id),
  name           text NOT NULL,
  description    text NOT NULL DEFAULT '',
  grouping       jsonb NOT NULL DEFAULT '{}'::jsonb,   -- {"bu_ids":[],"platforms":[],"tiers":[]}
  planned_start  date,
  intake_due     date,
  monitor_start  date,
  review_date    date,
  status         text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','intake','live','done','cancelled')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);
CREATE TRIGGER wave_touch BEFORE UPDATE ON wave FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE wave_member (
  wave_id   uuid NOT NULL REFERENCES wave(wave_id) ON DELETE CASCADE,
  agent_id  uuid NOT NULL REFERENCES agent(agent_id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenant(tenant_id),
  added_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (wave_id, agent_id)
);

-- Tenant-configurable questionnaires with branching (FR-INTK-02).
CREATE TABLE questionnaire (
  questionnaire_id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenant(tenant_id),
  key              text NOT NULL,
  version          int NOT NULL DEFAULT 1,
  category         text,
  title            text NOT NULL,
  schema           jsonb NOT NULL,
  active           boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, key, version)
);

CREATE SEQUENCE intake_ref_seq;

CREATE TABLE intake_item (
  item_id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id               uuid NOT NULL REFERENCES tenant(tenant_id),
  ref_no                  bigint NOT NULL DEFAULT nextval('intake_ref_seq'),
  channel                 text NOT NULL CHECK (channel IN ('use_case_request','developer_registration','platform_sync','discovery','vendor','bulk_import')),
  kind                    text NOT NULL DEFAULT 'existing' CHECK (kind IN ('new_build','existing')),
  lane                    text NOT NULL DEFAULT 'standard' CHECK (lane IN ('fast','standard','full')),
  stage                   text NOT NULL DEFAULT 'Submitted' CHECK (stage IN ('Submitted','Triage','Assessment','Design review','Approval','Onboarded')),
  status                  text NOT NULL DEFAULT 'open' CHECK (status IN ('open','approved','rejected','withdrawn','onboarded','returned')),
  title                   text NOT NULL,
  description             text NOT NULL DEFAULT '',
  category                text NOT NULL DEFAULT 'TASK',
  use_case_type           text,
  platform                text,
  requester_id            uuid REFERENCES app_user(user_id),
  owner_id                uuid REFERENCES person(person_id),
  bu_id                   uuid REFERENCES business_unit(bu_id),
  agent_id                uuid REFERENCES agent(agent_id) ON DELETE SET NULL,
  questionnaire_key       text,
  answers                 jsonb NOT NULL DEFAULT '{}'::jsonb,
  signals                 jsonb NOT NULL DEFAULT '{}'::jsonb,
  triage_score            numeric(5,2),
  proposed_tier           smallint,
  suggested_classification jsonb,
  confirmed_classification jsonb,
  completeness            numeric(5,2) NOT NULL DEFAULT 0,
  missing                 jsonb NOT NULL DEFAULT '[]'::jsonb,
  documents               jsonb NOT NULL DEFAULT '[]'::jsonb,
  reuse_candidates        jsonb NOT NULL DEFAULT '[]'::jsonb,
  reuse_decision          text CHECK (reuse_decision IN ('reuse','not_same')),
  monitor_checklist       jsonb NOT NULL DEFAULT '{}'::jsonb,
  cohort_id               uuid REFERENCES wave(wave_id) ON DELETE SET NULL,
  source_ref              text,
  manifest                jsonb,
  sla_due_at              timestamptz,
  stage_entered_at        timestamptz NOT NULL DEFAULT now(),
  decision_reason         text,
  decided_by              text,
  decided_at              timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, ref_no)
);
CREATE INDEX intake_queue ON intake_item (tenant_id, status, stage, lane);
CREATE UNIQUE INDEX intake_source_uq ON intake_item (tenant_id, channel, source_ref) WHERE source_ref IS NOT NULL AND status = 'open';
CREATE TRIGGER intake_touch BEFORE UPDATE ON intake_item FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE intake_stage_history (
  history_id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id  uuid NOT NULL REFERENCES tenant(tenant_id),
  item_id    uuid NOT NULL REFERENCES intake_item(item_id) ON DELETE CASCADE,
  from_stage text,
  to_stage   text NOT NULL,
  actor      text NOT NULL,
  note       text,
  at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE intake_review_task (
  task_id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenant(tenant_id),
  item_id          uuid NOT NULL REFERENCES intake_item(item_id) ON DELETE CASCADE,
  review_kind      text NOT NULL CHECK (review_kind IN ('governance','security','privacy','legal','model_risk','owner','finance')),
  assignee_user_id uuid REFERENCES app_user(user_id),
  delegated_to     uuid REFERENCES app_user(user_id),
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open','approved','rejected','cancelled')),
  comment          text,
  due_at           timestamptz NOT NULL,
  reminded_at      timestamptz,
  escalated_at     timestamptz,
  completed_by     uuid,
  completed_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (item_id, review_kind)
);
