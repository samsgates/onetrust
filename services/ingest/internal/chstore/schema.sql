-- Telemetry store (section 8.1). Applied by the ingest service at start-up (idempotent) and by
-- the Helm chart's init job. Every table is ordered by tenant first so tenant filters prune parts.
CREATE DATABASE IF NOT EXISTS telemetry;

-- One row per agent run (all runs, never sampled). Source of volume, latency, tokens and outcome refs.
CREATE TABLE IF NOT EXISTS telemetry.runs
(
    tenant_id        UUID,
    agent_id         UUID,
    run_id           String,
    trace_id         String,
    start_ts         DateTime64(3, 'UTC'),
    end_ts           DateTime64(3, 'UTC'),
    duration_ms      UInt32,
    status           LowCardinality(String),           -- ok | error
    error_type       LowCardinality(String),
    platform         LowCardinality(String),
    environment      LowCardinality(String),
    provider         LowCardinality(String),
    model            LowCardinality(String),
    input_tokens     UInt64,
    output_tokens    UInt64,
    total_tokens     UInt64,
    cost             Float64,                          -- USD, metered from the model price table
    tool_calls       UInt32,
    llm_calls        UInt32,
    max_depth        UInt16,
    outcome_ref      String,
    quality_score    Nullable(Float32),
    hitl             UInt8,
    attribution      LowCardinality(String),           -- explicit | platform_id | identity | fingerprint | unattributed
    experiment_key   LowCardinality(String),
    variant          LowCardinality(String),
    sampled          UInt8,                            -- whether spans were kept
    semconv_version  LowCardinality(String),
    ingested_at      DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(start_ts)
ORDER BY (tenant_id, agent_id, start_ts, run_id)
TTL toDateTime(start_ts) + INTERVAL 400 DAY;

-- Spans (sampled per agent sampling_rate; error runs are always kept).
CREATE TABLE IF NOT EXISTS telemetry.spans
(
    tenant_id       UUID,
    agent_id        UUID,
    trace_id        String,
    span_id         String,
    parent_span_id  String,
    run_id          String,
    name            String,
    kind            LowCardinality(String),            -- agent | llm | tool | retrieval | guardrail | other
    operation       LowCardinality(String),
    start_ts        DateTime64(6, 'UTC'),
    duration_us     UInt64,
    status          LowCardinality(String),
    status_message  String,
    provider        LowCardinality(String),
    model           LowCardinality(String),
    tool_name       LowCardinality(String),
    input_tokens    UInt64,
    output_tokens   UInt64,
    cost            Float64,
    attributes      Map(String, String),
    content_in      String,                            -- only when content capture is enabled for the agent
    content_out     String,
    content_expires DateTime('UTC') DEFAULT toDateTime(0)
)
ENGINE = MergeTree
PARTITION BY toYYYYMMDD(start_ts)
ORDER BY (tenant_id, agent_id, trace_id, start_ts)
TTL toDateTime(start_ts) + INTERVAL 30 DAY;

-- Gateway decisions: one row per (decision, policy) so per-rule statistics are cheap.
CREATE TABLE IF NOT EXISTS telemetry.guardrail_events
(
    tenant_id       UUID,
    ts              DateTime64(3, 'UTC'),
    decision_id     String,
    agent_id        UUID,
    agent_slug      LowCardinality(String),
    phase           LowCardinality(String),            -- model_call | tool_call | output
    decision        LowCardinality(String),            -- final decision for the request
    policy          LowCardinality(String),            -- policy key ('' when no policy matched)
    rule_decision   LowCardinality(String),
    rule_id         String,
    reason          String,
    detector        LowCardinality(String),
    mode            LowCardinality(String),            -- enforce | monitor
    latency_us      UInt32,
    fga_checked     UInt8,
    model           LowCardinality(String),
    tool            LowCardinality(String),
    bundle_revision UInt64,
    trace_id        String,
    input_json      String TTL toDateTime(ts) + INTERVAL 30 DAY  -- redacted decision input, kept 30 days for policy dry runs
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(ts)
ORDER BY (tenant_id, ts, decision_id)
TTL toDateTime(ts) + INTERVAL 400 DAY;

-- Hourly roll-up per agent, maintained by a materialised view over runs.
CREATE TABLE IF NOT EXISTS telemetry.agent_hourly
(
    tenant_id     UUID,
    agent_id      UUID,
    hour          DateTime('UTC'),
    runs          UInt64,
    errors        UInt64,
    tokens_in     UInt64,
    tokens_out    UInt64,
    cost          Float64,
    duration_sum  UInt64,
    outcomes      UInt64,
    hitl_runs     UInt64,
    quality_sum   Float64,
    quality_n     UInt64,
    duration_q    AggregateFunction(quantiles(0.5, 0.95, 0.99), UInt32)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(hour)
ORDER BY (tenant_id, agent_id, hour);

CREATE MATERIALIZED VIEW IF NOT EXISTS telemetry.agent_hourly_mv TO telemetry.agent_hourly AS
SELECT tenant_id, agent_id, toStartOfHour(start_ts) AS hour,
       count() AS runs, countIf(status = 'error') AS errors,
       sum(input_tokens) AS tokens_in, sum(output_tokens) AS tokens_out, sum(cost) AS cost,
       sum(duration_ms) AS duration_sum, countIf(outcome_ref != '') AS outcomes, sum(hitl) AS hitl_runs,
       sum(ifNull(quality_score, 0)) AS quality_sum, countIf(quality_score IS NOT NULL) AS quality_n,
       quantilesState(0.5, 0.95, 0.99)(duration_ms) AS duration_q
FROM telemetry.runs GROUP BY tenant_id, agent_id, hour;

-- Unattributed telemetry kept for discovery and attribution review.
CREATE TABLE IF NOT EXISTS telemetry.unattributed
(
    tenant_id     UUID,
    ts            DateTime64(3, 'UTC'),
    service_name  String,
    platform      LowCardinality(String),
    fingerprint   String,
    trace_id      String,
    attributes    Map(String, String)
)
ENGINE = MergeTree
ORDER BY (tenant_id, ts)
TTL toDateTime(ts) + INTERVAL 30 DAY;
