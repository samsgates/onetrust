-- Outcome ledger (LED) and the evidence it is built from: contracts, KPIs, ledger entries,
-- value snapshots, cost lines, business events and human-in-the-loop records.

CREATE TABLE kpi_template (
  template_id      text PRIMARY KEY,
  use_case         text NOT NULL,
  name             text NOT NULL,
  primary_kpi      text NOT NULL,
  unit             text NOT NULL,
  direction        text NOT NULL CHECK (direction IN ('increase','decrease')),
  evidence_system  text NOT NULL,
  evidence_object  text NOT NULL,
  default_filter   jsonb NOT NULL DEFAULT '{}'::jsonb,
  unit_value_basis text NOT NULL,
  guard_kpis       jsonb NOT NULL DEFAULT '[]'::jsonb,
  default_method   text NOT NULL CHECK (default_method IN ('direct','baseline','holdout','modelled')),
  categories       text[] NOT NULL DEFAULT '{}',
  formula_sql      text NOT NULL,
  pitfalls         text NOT NULL DEFAULT '',
  baseline_days    int NOT NULL DEFAULT 90
);

CREATE TABLE evidence_source (
  evidence_source_id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenant(tenant_id),
  name               text NOT NULL,
  connector_id       uuid,
  system             text NOT NULL,
  object             text NOT NULL,
  -- filter on business_event.fields, e.g. {"event_type":"resolved","fields":{"reassignment_count":0}}
  filter             jsonb NOT NULL DEFAULT '{}'::jsonb,
  join_key           text NOT NULL DEFAULT 'outcome_ref',
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE labour_rate (
  tenant_id    uuid NOT NULL REFERENCES tenant(tenant_id),
  key          text NOT NULL,
  hourly_rate  numeric(18,4) NOT NULL CHECK (hourly_rate >= 0),
  currency     char(3) NOT NULL,
  description  text,
  approved_by  uuid,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

CREATE TABLE fx_rate (
  tenant_id          uuid NOT NULL REFERENCES tenant(tenant_id),
  period             char(7) NOT NULL CHECK (period ~ '^\d{4}-\d{2}$'),
  currency           char(3) NOT NULL,
  rate_to_reporting  numeric(18,8) NOT NULL CHECK (rate_to_reporting > 0),
  approved_by        uuid,
  PRIMARY KEY (tenant_id, period, currency)
);

CREATE TABLE intent_contract (
  contract_id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id                uuid NOT NULL REFERENCES tenant(tenant_id),
  agent_id                 uuid NOT NULL REFERENCES agent(agent_id),
  version                  int NOT NULL,
  status                   text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','in_review','approved','superseded','closed','rejected')),
  outcome_statement        text NOT NULL,
  primary_kpi_id           uuid,
  baseline_value           numeric(18,4) NOT NULL DEFAULT 0,
  baseline_period          daterange NOT NULL,
  target_value             numeric(18,4) NOT NULL,
  target_net_value_monthly numeric(18,2) NOT NULL,
  target_date              date NOT NULL,
  cost_cap_monthly         numeric(18,2),
  currency                 char(3) NOT NULL,
  cost_components          text[] NOT NULL DEFAULT '{model,cloud,licence,hitl,platform,build}',
  attribution_method       text NOT NULL CHECK (attribution_method IN ('direct','baseline','holdout','modelled')),
  hitl                     jsonb NOT NULL DEFAULT '{}'::jsonb,  -- {"source":"time_records"|"declared","declared_fte":2,"monthly_cost_per_fte":6500,"rate_key":"l1_analyst"}
  build_cost               numeric(18,2) NOT NULL DEFAULT 0,
  build_life_months        int NOT NULL DEFAULT 24 CHECK (build_life_months > 0),
  review_cadence           interval NOT NULL DEFAULT '30 days',
  owner_id                 uuid NOT NULL REFERENCES person(person_id),
  finance_approver_id      uuid REFERENCES person(person_id),
  approved_at              timestamptz,
  submitted_at             timestamptz,
  closed_at                timestamptz,
  final_net_value          numeric(18,2),
  rejection_reason         text,
  created_by               text NOT NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, agent_id, version)
);
CREATE UNIQUE INDEX intent_contract_one_approved ON intent_contract (tenant_id, agent_id) WHERE status = 'approved';
CREATE TRIGGER intent_contract_touch BEFORE UPDATE ON intent_contract FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE kpi_definition (
  kpi_id                   uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id                uuid NOT NULL REFERENCES tenant(tenant_id),
  contract_id              uuid NOT NULL REFERENCES intent_contract(contract_id) ON DELETE CASCADE,
  template_id              text REFERENCES kpi_template(template_id),
  role                     text NOT NULL CHECK (role IN ('primary','secondary','guard')),
  name                     text NOT NULL,
  unit                     text NOT NULL,
  direction                text NOT NULL CHECK (direction IN ('increase','decrease')),
  formula                  text,
  evidence_source_id       uuid REFERENCES evidence_source(evidence_source_id),
  unit_value               numeric(18,4),
  unit_value_currency      char(3),
  unit_value_approver_id   uuid,
  attribution_coefficient  numeric(4,3),      -- override; otherwise derived from method
  baseline_quantity        numeric(18,4),     -- per day, for baseline comparison
  guard_min                numeric(18,4),
  guard_max                numeric(18,4),
  modelled_factor          numeric(18,4)
);
CREATE INDEX kpi_definition_contract ON kpi_definition (contract_id);
ALTER TABLE intent_contract ADD CONSTRAINT intent_contract_primary_kpi_fk
  FOREIGN KEY (primary_kpi_id) REFERENCES kpi_definition(kpi_id) DEFERRABLE INITIALLY DEFERRED;

-- Append-only ledger. Corrections are reversing entries (FR-LED-04, section 8.4).
CREATE TABLE ledger_entry (
  entry_id          uuid NOT NULL DEFAULT uuid_generate_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenant(tenant_id),
  contract_id       uuid NOT NULL,
  agent_id          uuid NOT NULL,
  agent_version_id  uuid,
  kpi_id            uuid,
  period_date       date NOT NULL,
  entry_type        text NOT NULL CHECK (entry_type IN ('benefit','cost')),
  component         text NOT NULL,
  amount            numeric(18,4) NOT NULL,
  currency          char(3) NOT NULL,
  amount_reporting  numeric(18,4) NOT NULL,
  quantity          numeric(18,4),
  unit              text,
  method            text NOT NULL,
  confidence        numeric(3,2) NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  source_refs       jsonb NOT NULL CHECK (jsonb_typeof(source_refs) = 'array' AND jsonb_array_length(source_refs) > 0),
  reverses_entry_id uuid,
  reason            text,
  is_correction     boolean NOT NULL DEFAULT false,
  approved_by       text,
  created_by        text NOT NULL DEFAULT 'value-engine',
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, period_date, entry_id)
) PARTITION BY RANGE (period_date);
CREATE TABLE ledger_entry_default PARTITION OF ledger_entry DEFAULT;
CREATE INDEX ledger_entry_contract ON ledger_entry (tenant_id, contract_id, period_date);
CREATE INDEX ledger_entry_agent ON ledger_entry (tenant_id, agent_id, period_date);
CREATE TRIGGER ledger_entry_immutable BEFORE UPDATE OR DELETE ON ledger_entry
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Creates monthly partitions; called by migrations and by the worker ahead of each month.
CREATE OR REPLACE FUNCTION ensure_ledger_partition(p_month date) RETURNS void AS $$
DECLARE
  start_d date := date_trunc('month', p_month)::date;
  end_d   date := (date_trunc('month', p_month) + interval '1 month')::date;
  part    text := 'ledger_entry_' || to_char(start_d, 'YYYYMM');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = part) THEN
    EXECUTE format('CREATE TABLE %I (LIKE ledger_entry INCLUDING DEFAULTS INCLUDING CONSTRAINTS)', part);
    -- Move any rows already in the default partition for this range, then attach.
    EXECUTE format('ALTER TABLE ledger_entry_default DISABLE TRIGGER USER');
    EXECUTE format('WITH moved AS (DELETE FROM ledger_entry_default WHERE period_date >= %L AND period_date < %L RETURNING *) INSERT INTO %I SELECT * FROM moved', start_d, end_d, part);
    EXECUTE format('ALTER TABLE ledger_entry_default ENABLE TRIGGER USER');
    EXECUTE format('ALTER TABLE ledger_entry ATTACH PARTITION %I FOR VALUES FROM (%L) TO (%L)', part, start_d, end_d);
  END IF;
END
$$ LANGUAGE plpgsql;

SELECT ensure_ledger_partition((date_trunc('month', now()) + make_interval(months => m))::date)
FROM generate_series(-12, 3) AS m;

CREATE TABLE ledger_period (
  tenant_id   uuid NOT NULL REFERENCES tenant(tenant_id),
  period      char(7) NOT NULL CHECK (period ~ '^\d{4}-\d{2}$'),
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  closed_at   timestamptz,
  closed_by   text,
  reopened_at timestamptz,
  reopened_by text,
  totals      jsonb,
  PRIMARY KEY (tenant_id, period)
);

CREATE TABLE value_snapshot (
  tenant_id         uuid NOT NULL REFERENCES tenant(tenant_id),
  agent_id          uuid NOT NULL REFERENCES agent(agent_id) ON DELETE CASCADE,
  contract_id       uuid NOT NULL,
  period_date       date NOT NULL,
  benefit           numeric(18,4) NOT NULL,
  benefit_by_kpi    jsonb NOT NULL DEFAULT '{}'::jsonb,
  cost_by_component jsonb NOT NULL,
  cost_total        numeric(18,4) NOT NULL,
  net_value         numeric(18,4) NOT NULL,
  target_daily      numeric(18,4) NOT NULL,
  pct_target        numeric(9,4),
  confidence        numeric(3,2) NOT NULL,
  volume            numeric(18,4) NOT NULL DEFAULT 0,
  estimated         boolean NOT NULL DEFAULT false,
  computed_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, agent_id, period_date)
);
CREATE INDEX value_snapshot_period ON value_snapshot (tenant_id, period_date);

CREATE TABLE cost_import (
  import_id   uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenant(tenant_id),
  source      text NOT NULL,
  format      text NOT NULL,
  file_name   text,
  rows_read   int NOT NULL DEFAULT 0,
  rows_loaded int NOT NULL DEFAULT 0,
  rows_unallocated int NOT NULL DEFAULT 0,
  status      text NOT NULL DEFAULT 'completed',
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cost_allocation_rule (
  rule_id    uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id  uuid NOT NULL REFERENCES tenant(tenant_id),
  priority   int NOT NULL DEFAULT 100,
  -- {"tag_key":"onetrust-agent-id"} uses the tag value as agent id/slug;
  -- {"resource_prefix":"/subscriptions/x/rg/y"} or {"service":"Azure OpenAI","account":"..."}
  match      jsonb NOT NULL,
  agent_id   uuid REFERENCES agent(agent_id) ON DELETE CASCADE,
  bu_id      uuid REFERENCES business_unit(bu_id),
  component  text CHECK (component IN ('model','cloud','licence')),
  method     text NOT NULL DEFAULT 'rule',
  version    int NOT NULL DEFAULT 1,
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cost_line (
  cost_line_id         uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id            uuid NOT NULL REFERENCES tenant(tenant_id),
  import_id            uuid REFERENCES cost_import(import_id),
  source               text NOT NULL,
  account              text,
  resource_id          text,
  service              text,
  usage_type           text,
  model                text,
  quantity             numeric(20,6),
  billed_cost          numeric(18,6) NOT NULL,
  effective_cost       numeric(18,6) NOT NULL,
  currency             char(3) NOT NULL,
  charge_period_start  timestamptz NOT NULL,
  charge_period_end    timestamptz NOT NULL,
  tags                 jsonb NOT NULL DEFAULT '{}'::jsonb,
  component            text NOT NULL CHECK (component IN ('model','cloud','licence')),
  allocated_agent_id   uuid REFERENCES agent(agent_id) ON DELETE SET NULL,
  allocated_bu_id      uuid REFERENCES business_unit(bu_id),
  allocation_method    text NOT NULL DEFAULT 'unallocated',
  allocation_rule_id   uuid,
  is_invoice           boolean NOT NULL DEFAULT false,
  line_hash            text NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, line_hash)
);
CREATE INDEX cost_line_agent ON cost_line (tenant_id, allocated_agent_id, charge_period_start);
CREATE INDEX cost_line_period ON cost_line (tenant_id, charge_period_start);

CREATE TABLE business_event (
  event_id        uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenant(tenant_id),
  system          text NOT NULL,
  object          text NOT NULL,
  record_id       text NOT NULL,
  event_type      text NOT NULL,
  ts              timestamptz NOT NULL,
  fields          jsonb NOT NULL DEFAULT '{}'::jsonb,
  outcome_ref     text,
  linked_agent_id uuid REFERENCES agent(agent_id) ON DELETE SET NULL,
  link_method     text,
  connector_run_id uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, system, object, record_id, event_type, ts)
);
CREATE INDEX business_event_lookup ON business_event (tenant_id, system, object, event_type, ts);
CREATE INDEX business_event_agent ON business_event (tenant_id, linked_agent_id, ts);
CREATE INDEX business_event_record ON business_event (tenant_id, record_id);

CREATE TABLE hitl_record (
  record_id      uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenant(tenant_id),
  person_id_hash text NOT NULL,
  agent_id       uuid NOT NULL REFERENCES agent(agent_id) ON DELETE CASCADE,
  run_id         text,
  kind           text NOT NULL CHECK (kind IN ('approval','correction','takeover','review')),
  minutes        numeric(10,2) NOT NULL CHECK (minutes >= 0),
  rate_key       text,
  source         text NOT NULL CHECK (source IN ('timesheet','approval_task','itsm_worknotes','declared','api')),
  occurred_at    timestamptz NOT NULL,
  external_id    text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, source, external_id)
);
CREATE INDEX hitl_record_agent ON hitl_record (tenant_id, agent_id, occurred_at);
