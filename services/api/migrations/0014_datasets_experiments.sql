-- Datasets and experiments, and the quality gate on promotion.
--
-- A dataset is a versioned set of examples (input, optional expected output, metadata), often
-- built from production traces. An experiment runs one agent version over one dataset version:
-- the agent's own harness (SDK run_experiment, CI) produces the outputs, the platform scores them
-- with the chosen evaluators and records whether the experiment passed.
--
-- Quality gate: when an agent has a regression dataset, or its risk tier is listed in the tenant's
-- quality_gate setting, it cannot be approved for production (Registered -> Approved) or go live
-- (Approved -> Active) until an experiment of its current version on that dataset has passed.

CREATE TABLE dataset (
  dataset_id      uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenant(tenant_id),
  name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description     text NOT NULL DEFAULT '',
  agent_id        uuid REFERENCES agent(agent_id) ON DELETE SET NULL,  -- the agent it was built for, if any
  version         integer NOT NULL DEFAULT 1,    -- bumped on every change to the examples
  created_by      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);
CREATE TRIGGER dataset_touch BEFORE UPDATE ON dataset FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE dataset_example (
  example_id       uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenant(tenant_id),
  dataset_id       uuid NOT NULL REFERENCES dataset(dataset_id) ON DELETE CASCADE,
  input            text NOT NULL CHECK (length(input) BETWEEN 1 AND 100000),
  expected_output  text CHECK (expected_output IS NULL OR length(expected_output) <= 100000),
  metadata         jsonb NOT NULL DEFAULT '{}'::jsonb,
  source_trace_id  text CHECK (source_trace_id IS NULL OR source_trace_id ~ '^[0-9a-f]{32}$'),
  source_span_id   text CHECK (source_span_id IS NULL OR source_span_id ~ '^[0-9a-f]{16}$'),
  -- Versioning: an example belongs to dataset versions [added_version, removed_version).
  added_version    integer NOT NULL,
  removed_version  integer,
  created_by       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (removed_version IS NULL OR removed_version > added_version)
);
CREATE INDEX dataset_example_live ON dataset_example (dataset_id, added_version, removed_version);

CREATE TABLE dataset_experiment (
  experiment_id    uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenant(tenant_id),
  dataset_id       uuid NOT NULL REFERENCES dataset(dataset_id) ON DELETE CASCADE,
  dataset_version  integer NOT NULL,
  agent_id         uuid REFERENCES agent(agent_id) ON DELETE CASCADE,
  agent_version_id uuid REFERENCES agent_version(agent_version_id) ON DELETE SET NULL,
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description      text NOT NULL DEFAULT '',
  -- Evaluators used to score each output: [{kind, template, params, rubric, judge_key_id, judge_model, pass_threshold, name}]
  evaluators       jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Share of examples that must pass every evaluator for the experiment to pass.
  required_pass_rate double precision NOT NULL DEFAULT 0.8 CHECK (required_pass_rate BETWEEN 0 AND 1),
  baseline_experiment_id uuid REFERENCES dataset_experiment(experiment_id) ON DELETE SET NULL,
  status           text NOT NULL DEFAULT 'running' CHECK (status IN ('running','completed','failed')),
  passed           boolean,
  summary          jsonb NOT NULL DEFAULT '{}'::jsonb,
  source           text NOT NULL DEFAULT 'api' CHECK (source IN ('api','sdk','ci','console')),
  metadata         jsonb NOT NULL DEFAULT '{}'::jsonb,   -- e.g. git commit, CI run URL
  created_by       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz
);
CREATE INDEX dataset_experiment_agent ON dataset_experiment (tenant_id, agent_id, created_at DESC);
CREATE INDEX dataset_experiment_dataset ON dataset_experiment (dataset_id, created_at DESC);

CREATE TABLE experiment_result (
  result_id        uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenant(tenant_id),
  experiment_id    uuid NOT NULL REFERENCES dataset_experiment(experiment_id) ON DELETE CASCADE,
  example_id       uuid NOT NULL REFERENCES dataset_example(example_id) ON DELETE CASCADE,
  output           text CHECK (output IS NULL OR length(output) <= 100000),
  error            text CHECK (error IS NULL OR length(error) <= 4000),
  latency_ms       integer,
  trace_id         text CHECK (trace_id IS NULL OR trace_id ~ '^[0-9a-f]{32}$'),
  scores           jsonb NOT NULL DEFAULT '[]'::jsonb,  -- [{evaluator, label, score, explanation, passed}]
  passed           boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (experiment_id, example_id)
);

ALTER TABLE agent ADD COLUMN IF NOT EXISTS regression_dataset_id uuid REFERENCES dataset(dataset_id) ON DELETE SET NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['dataset','dataset_example','dataset_experiment','experiment_result'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
  END LOOP;
END $$;
