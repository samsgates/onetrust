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
    ingested_at      DateTime64(3, 'UTC') DEFAULT now64(3),
    -- Multi-agent systems: a run of a sub-agent inside an orchestrator's trace. Empty for top-level runs.
    parent_agent_id  String DEFAULT '',                -- agent that delegated this run
    root_agent_id    String DEFAULT '',                -- orchestrator at the top of the trace
    root_run_id      String DEFAULT '',
    delegation_depth UInt8 DEFAULT 0,                  -- 0 top-level, 1 direct sub-agent, ...
    delegated_cost   Float64 DEFAULT 0,                -- on the root run: cost of all sub-agent runs in the trace
    sub_agent_runs   UInt16 DEFAULT 0,                 -- on the root run: number of sub-agent runs in the trace
    -- Multi-turn conversations: every turn is its own run; runs of one conversation share a session.
    session_id       String DEFAULT '',                -- session.id / gen_ai.conversation.id; '' when the agent sends none
    user_id          String DEFAULT ''                 -- end user (user.id / enduser.id), when the agent sends it
)
ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(start_ts)
ORDER BY (tenant_id, agent_id, start_ts, run_id)
TTL toDateTime(start_ts) + INTERVAL 400 DAY;

-- Columns added for multi-agent attribution; no-ops on tables created with them.
ALTER TABLE telemetry.runs ADD COLUMN IF NOT EXISTS parent_agent_id String DEFAULT '';
ALTER TABLE telemetry.runs ADD COLUMN IF NOT EXISTS root_agent_id String DEFAULT '';
ALTER TABLE telemetry.runs ADD COLUMN IF NOT EXISTS root_run_id String DEFAULT '';
ALTER TABLE telemetry.runs ADD COLUMN IF NOT EXISTS delegation_depth UInt8 DEFAULT 0;
ALTER TABLE telemetry.runs ADD COLUMN IF NOT EXISTS delegated_cost Float64 DEFAULT 0;
ALTER TABLE telemetry.runs ADD COLUMN IF NOT EXISTS sub_agent_runs UInt16 DEFAULT 0;
ALTER TABLE telemetry.runs ADD COLUMN IF NOT EXISTS session_id String DEFAULT '';
ALTER TABLE telemetry.runs ADD COLUMN IF NOT EXISTS user_id String DEFAULT '';
ALTER TABLE telemetry.runs ADD INDEX IF NOT EXISTS runs_session_idx session_id TYPE bloom_filter(0.01) GRANULARITY 4;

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
    content_in      String TTL content_expires,        -- only when content capture is enabled for the agent
    content_out     String TTL content_expires,
    content_expires DateTime('UTC') DEFAULT toDateTime(0),
    session_id      String DEFAULT ''
)
ENGINE = MergeTree
PARTITION BY toYYYYMMDD(start_ts)
ORDER BY (tenant_id, agent_id, trace_id, start_ts)
TTL toDateTime(start_ts) + INTERVAL 30 DAY;

ALTER TABLE telemetry.spans ADD COLUMN IF NOT EXISTS session_id String DEFAULT '';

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
    input_json      String TTL toDateTime(ts) + INTERVAL 30 DAY, -- redacted decision input, kept 30 days for policy dry runs
    parent_agent_id String DEFAULT '',                 -- multi-agent: the agent that delegated the call
    target_agent_id String DEFAULT '',                 -- multi-agent: the sub-agent of a delegate decision
    delegation_depth UInt8 DEFAULT 0
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(ts)
ORDER BY (tenant_id, ts, decision_id)
TTL toDateTime(ts) + INTERVAL 400 DAY;

ALTER TABLE telemetry.guardrail_events ADD COLUMN IF NOT EXISTS parent_agent_id String DEFAULT '';
ALTER TABLE telemetry.guardrail_events ADD COLUMN IF NOT EXISTS target_agent_id String DEFAULT '';
ALTER TABLE telemetry.guardrail_events ADD COLUMN IF NOT EXISTS delegation_depth UInt8 DEFAULT 0;

-- Hourly roll-up per agent, maintained by a materialised view over runs.
CREATE TABLE IF NOT EXISTS telemetry.agent_hourly
(
    tenant_id     UUID,
    agent_id      UUID,
    hour          DateTime('UTC'),
    runs          SimpleAggregateFunction(sum, UInt64),
    errors        SimpleAggregateFunction(sum, UInt64),
    tokens_in     SimpleAggregateFunction(sum, UInt64),
    tokens_out    SimpleAggregateFunction(sum, UInt64),
    cost          SimpleAggregateFunction(sum, Float64),
    duration_sum  SimpleAggregateFunction(sum, UInt64),
    outcomes      SimpleAggregateFunction(sum, UInt64),
    hitl_runs     SimpleAggregateFunction(sum, UInt64),
    quality_sum   SimpleAggregateFunction(sum, Float64),
    quality_n     SimpleAggregateFunction(sum, UInt64),
    duration_q    AggregateFunction(quantiles(0.5, 0.95, 0.99), UInt32)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(hour)
ORDER BY (tenant_id, agent_id, hour)
TTL hour + INTERVAL 400 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS telemetry.agent_hourly_mv TO telemetry.agent_hourly AS
SELECT tenant_id, agent_id, toStartOfHour(start_ts) AS hour,
       count() AS runs, countIf(status = 'error') AS errors,
       sum(input_tokens) AS tokens_in, sum(output_tokens) AS tokens_out, sum(cost) AS cost,
       sum(duration_ms) AS duration_sum, countIf(outcome_ref != '') AS outcomes, sum(hitl) AS hitl_runs,
       sum(ifNull(quality_score, 0)) AS quality_sum, countIf(quality_score IS NOT NULL) AS quality_n,
       quantilesState(0.5, 0.95, 0.99)(duration_ms) AS duration_q
FROM telemetry.runs GROUP BY tenant_id, agent_id, hour;

-- Agent-to-agent call graph: one row per (root orchestrator, delegating agent, sub-agent, hour),
-- maintained from sub-agent runs. Feeds the call graph and the per-sub-agent cost in the ledger.
CREATE TABLE IF NOT EXISTS telemetry.agent_edges_hourly
(
    tenant_id       UUID,
    root_agent_id   String,
    parent_agent_id String,
    agent_id        UUID,
    hour            DateTime('UTC'),
    runs            UInt64,
    errors          UInt64,
    tokens          UInt64,
    cost            Float64,
    duration_sum    UInt64,
    max_depth       SimpleAggregateFunction(max, UInt8)
)
ENGINE = SummingMergeTree((runs, errors, tokens, cost, duration_sum))
PARTITION BY toYYYYMM(hour)
ORDER BY (tenant_id, root_agent_id, parent_agent_id, agent_id, hour)
TTL hour + INTERVAL 400 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS telemetry.agent_edges_hourly_mv TO telemetry.agent_edges_hourly AS
SELECT tenant_id, root_agent_id, parent_agent_id, agent_id, toStartOfHour(start_ts) AS hour,
       count() AS runs, countIf(status = 'error') AS errors, sum(total_tokens) AS tokens, sum(cost) AS cost,
       sum(duration_ms) AS duration_sum, max(delegation_depth) AS max_depth
FROM telemetry.runs WHERE parent_agent_id != '' GROUP BY tenant_id, root_agent_id, parent_agent_id, agent_id, hour;

-- Sessions (multi-turn conversations): one row per (session, agent), rolled up from runs that
-- carry a session id. Feeds the Sessions views; the turns themselves are the runs.
CREATE TABLE IF NOT EXISTS telemetry.sessions
(
    tenant_id     UUID,
    agent_id      UUID,
    session_id    String,
    first_ts      SimpleAggregateFunction(min, DateTime64(3, 'UTC')),
    last_ts       SimpleAggregateFunction(max, DateTime64(3, 'UTC')),
    turns         SimpleAggregateFunction(sum, UInt64),
    errors        SimpleAggregateFunction(sum, UInt64),
    tokens        SimpleAggregateFunction(sum, UInt64),
    cost          SimpleAggregateFunction(sum, Float64),
    duration_sum  SimpleAggregateFunction(sum, UInt64),
    quality_sum   SimpleAggregateFunction(sum, Float64),
    quality_n     SimpleAggregateFunction(sum, UInt64),
    user_id       SimpleAggregateFunction(max, String)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(first_ts)
ORDER BY (tenant_id, agent_id, session_id)
TTL toDateTime(first_ts) + INTERVAL 400 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS telemetry.sessions_mv TO telemetry.sessions AS
SELECT tenant_id, agent_id, session_id, min(start_ts) AS first_ts, max(end_ts) AS last_ts,
       count() AS turns, countIf(status = 'error') AS errors, sum(total_tokens) AS tokens, sum(cost + delegated_cost) AS cost,
       sum(duration_ms) AS duration_sum, sum(ifNull(quality_score, 0)) AS quality_sum, countIf(quality_score IS NOT NULL) AS quality_n,
       max(user_id) AS user_id
FROM telemetry.runs WHERE session_id != '' AND parent_agent_id = '' GROUP BY tenant_id, agent_id, session_id;

-- MCP tool calls through the gateway: one row per tools/call, allowed or blocked, with the
-- upstream outcome, latency and the per-call price from the MCP registry.
CREATE TABLE IF NOT EXISTS telemetry.mcp_calls
(
    tenant_id       UUID,
    ts              DateTime64(3, 'UTC'),
    decision_id     String,
    agent_id        UUID,
    agent_slug      LowCardinality(String),
    parent_agent_id String DEFAULT '',
    server          LowCardinality(String),            -- registry slug (gateway path /mcp/<server>)
    tool            String,                            -- tool name on the server
    operation       LowCardinality(String),            -- read | write
    registered      UInt8,                             -- the server is in the registry
    catalogued      UInt8,                             -- the tool is in the server's catalogue
    server_status   LowCardinality(String),
    decision        LowCardinality(String),
    outcome         LowCardinality(String),            -- ok | error | blocked
    upstream_status UInt16,
    latency_ms      UInt32,
    request_bytes   UInt32,
    response_bytes  UInt32,
    cost            Float64,
    currency        LowCardinality(String),
    trace_id        String
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(ts)
ORDER BY (tenant_id, server, ts)
TTL toDateTime(ts) + INTERVAL 90 DAY;

-- Hourly roll-up per server, tool and agent for the MCP registry, Cost and agent screens. Counters
-- are SimpleAggregateFunction(sum) so background merges add them up.
CREATE TABLE IF NOT EXISTS telemetry.mcp_tool_hourly
(
    tenant_id     UUID,
    server        LowCardinality(String),
    tool          String,
    agent_id      UUID,
    registered    UInt8,
    hour          DateTime('UTC'),
    calls         SimpleAggregateFunction(sum, UInt64),
    errors        SimpleAggregateFunction(sum, UInt64),
    blocked       SimpleAggregateFunction(sum, UInt64),
    cost          SimpleAggregateFunction(sum, Float64),
    latency_sum   SimpleAggregateFunction(sum, UInt64),
    bytes_out     SimpleAggregateFunction(sum, UInt64),
    latency_q     AggregateFunction(quantiles(0.5, 0.95), UInt32)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(hour)
ORDER BY (tenant_id, server, tool, agent_id, registered, hour)
TTL hour + INTERVAL 400 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS telemetry.mcp_tool_hourly_mv TO telemetry.mcp_tool_hourly AS
SELECT tenant_id, server, tool, agent_id, registered, toStartOfHour(ts) AS hour,
       count() AS calls, countIf(outcome = 'error') AS errors, countIf(outcome = 'blocked') AS blocked, sum(cost) AS cost,
       sumIf(latency_ms, outcome != 'blocked') AS latency_sum, sum(response_bytes) AS bytes_out,
       quantilesStateIf(0.5, 0.95)(latency_ms, outcome != 'blocked') AS latency_q
FROM telemetry.mcp_calls GROUP BY tenant_id, server, tool, agent_id, registered, hour;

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
