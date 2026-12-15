-- Quality: annotations (human review, end-user feedback, evaluator results, imported evaluations)
-- and evaluators that score live traffic.
--
-- An annotation is a label, a score or both on a span, a trace or a session. Its source says who
-- made it: a reviewer in the console (human), an end user through the SDK (end_user), one of the
-- tenant's evaluators (evaluator) or an external tool such as Arize Phoenix (import). The pair
-- (name, target, source, identifier) is unique, so re-scoring or re-importing updates in place.

CREATE TABLE annotation_config (
  config_id       uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenant(tenant_id),
  name            text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9_.-]{0,62}$'),
  description     text NOT NULL DEFAULT '',
  kind            text NOT NULL CHECK (kind IN ('categorical','continuous','freeform')),
  labels          text[] NOT NULL DEFAULT '{}',
  -- For categorical configs: the score each label maps to (e.g. {"correct":1,"incorrect":0}).
  label_scores    jsonb NOT NULL DEFAULT '{}'::jsonb,
  min_score       double precision,
  max_score       double precision,
  direction       text NOT NULL DEFAULT 'maximize' CHECK (direction IN ('maximize','minimize','none')),
  created_by      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name),
  CHECK (kind <> 'categorical' OR cardinality(labels) > 0),
  CHECK (min_score IS NULL OR max_score IS NULL OR min_score < max_score)
);
CREATE TRIGGER annotation_config_touch BEFORE UPDATE ON annotation_config FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE evaluator (
  evaluator_id    uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenant(tenant_id),
  name            text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9_.-]{0,62}$'),
  description     text NOT NULL DEFAULT '',
  -- builtin: deterministic code from the library (no model call); llm_judge: a model grades the output.
  kind            text NOT NULL CHECK (kind IN ('builtin','llm_judge')),
  template        text NOT NULL,              -- library key, e.g. error_free, pii_leak, correctness
  target          text NOT NULL DEFAULT 'trace' CHECK (target IN ('trace','session')),
  agent_ids       uuid[] NOT NULL DEFAULT '{}', -- empty: every agent the evaluator can see
  min_risk_tier   smallint CHECK (min_risk_tier BETWEEN 1 AND 4), -- only agents at this tier or more critical
  only_errors     boolean NOT NULL DEFAULT false,
  sample_rate     double precision NOT NULL DEFAULT 0.1 CHECK (sample_rate > 0 AND sample_rate <= 1),
  delay_seconds   integer NOT NULL DEFAULT 300 CHECK (delay_seconds BETWEEN 0 AND 86400),
  params          jsonb NOT NULL DEFAULT '{}'::jsonb,  -- template parameters (threshold, pattern, ...)
  rubric          text,                        -- llm_judge: extra grading instructions
  judge_key_id    uuid REFERENCES tenant_provider_key(key_id) ON DELETE SET NULL,
  judge_model     text,
  pass_threshold  double precision NOT NULL DEFAULT 0.5,
  enabled         boolean NOT NULL DEFAULT true,
  watermark       timestamptz,                 -- live scoring has processed runs that ended before this
  last_run_at     timestamptz,
  last_error      text,
  evaluated       bigint NOT NULL DEFAULT 0,
  failed          bigint NOT NULL DEFAULT 0,
  judge_tokens    bigint NOT NULL DEFAULT 0,
  created_by      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name),
  CHECK (kind <> 'llm_judge' OR judge_model IS NOT NULL)
);
CREATE TRIGGER evaluator_touch BEFORE UPDATE ON evaluator FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE annotation (
  annotation_id   uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenant(tenant_id),
  agent_id        uuid REFERENCES agent(agent_id) ON DELETE CASCADE,
  target_type     text NOT NULL CHECK (target_type IN ('span','trace','session')),
  trace_id        text CHECK (trace_id IS NULL OR trace_id ~ '^[0-9a-f]{32}$'),
  span_id         text CHECK (span_id IS NULL OR span_id ~ '^[0-9a-f]{16}$'),
  session_id      text CHECK (session_id IS NULL OR length(session_id) BETWEEN 1 AND 256),
  -- Stable key of the target, part of the uniqueness rule below.
  target_key      text GENERATED ALWAYS AS (target_type || ':' || coalesce(trace_id, '') || ':' || coalesce(span_id, '') || ':' || coalesce(session_id, '')) STORED,
  name            text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9_.-]{0,62}$'),
  label           text CHECK (label IS NULL OR length(label) <= 120),
  score           double precision CHECK (score IS NULL OR (score = score AND score > '-Infinity' AND score < 'Infinity')),
  explanation     text CHECK (explanation IS NULL OR length(explanation) <= 8000),
  source          text NOT NULL CHECK (source IN ('human','end_user','evaluator','import')),
  identifier      text NOT NULL DEFAULT '',     -- reviewer id, end-user id, evaluator id or external id
  author          text,                         -- display: reviewer name, evaluator name, external system
  evaluator_id    uuid REFERENCES evaluator(evaluator_id) ON DELETE SET NULL,
  external_source text,                          -- import: e.g. phoenix
  metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (label IS NOT NULL OR score IS NOT NULL OR explanation IS NOT NULL),
  CHECK ((target_type = 'span' AND trace_id IS NOT NULL AND span_id IS NOT NULL)
      OR (target_type = 'trace' AND trace_id IS NOT NULL)
      OR (target_type = 'session' AND session_id IS NOT NULL))
);
CREATE UNIQUE INDEX annotation_identity ON annotation (tenant_id, name, target_key, source, identifier);
CREATE INDEX annotation_trace ON annotation (tenant_id, trace_id) WHERE trace_id IS NOT NULL;
CREATE INDEX annotation_session ON annotation (tenant_id, session_id) WHERE session_id IS NOT NULL;
CREATE INDEX annotation_agent_time ON annotation (tenant_id, agent_id, created_at DESC);
CREATE INDEX annotation_name_time ON annotation (tenant_id, name, created_at DESC);
CREATE TRIGGER annotation_touch BEFORE UPDATE ON annotation FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['annotation_config','evaluator','annotation'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
  END LOOP;
END $$;

-- Connectors can import evaluation results (TEL-09).
ALTER TABLE connector_run DROP CONSTRAINT IF EXISTS connector_run_function_check;
ALTER TABLE connector_run ADD CONSTRAINT connector_run_function_check
  CHECK (function IN ('discover','telemetry','cost','evidence','act','test','evaluations'));
