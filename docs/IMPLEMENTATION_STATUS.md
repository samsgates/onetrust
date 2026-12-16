# Implementation status

This is the candid account of what the code does today, measured against the PRD's functional
requirements. "Built and tested" means the behaviour exists and an automated test exercises it.
"Built, not load-tested" means it works functionally but the PRD's performance target has not been
measured. Nothing here has run against real customer tenants of Microsoft, ServiceNow or Salesforce.

## Verification run before packaging

| Component | Checks | Result |
|---|---|---|
| API | `tsc`, 73 Vitest tests (unit and integration against real PostgreSQL 16 with RLS) | pass |
| Gateway | `go vet`, `go test` (policy engine, bundle signature incl. a bundle signed by the Node API, detectors, decision pipeline, proxies, delegation enforcement, MCP registry enforcement and proxy, streamed output checks, native Bedrock and Vertex, Vault credentials and rotation, SigV4 test vector) | pass |
| Ingest | `go vet`, `go test` (OTLP HTTP/gRPC, mapping, attribution, assembly incl. multi-agent traces, schema parity) | pass |
| Intelligence | pytest, 7 tests | pass |
| Web | `tsc`, 14 Vitest tests (API client, components, CSP hash), Vite production build | pass |
| Python SDK | pytest, 12 tests | pass |
| TypeScript SDK | `tsc`, 10 Vitest tests | pass |
| Java SDK | Maven, JUnit 5, 11 tests | pass |
| .NET SDK | `dotnet test`, xUnit, 11 tests | pass |
| Sidecar | `go vet`, `go test` (base URL, forward proxy with interception and tunnelling, transparent SNI mode) | pass |
| CLI | `tsc`, 13 Vitest tests | pass |
| Compose | `docker compose config` validates | pass |
| Helm | `helm lint` and `helm template` (including the egress lock and Cilium policy) | pass |

**Not run in this build environment** (no Docker daemon, no ClickHouse, no access to helm.sh):
building the container images, `docker compose up`, `helm lint`/`helm install`, and the API's
ClickHouse queries against a live ClickHouse. Do these in your CI before the first deployment; the
first `docker compose up --build` is the real smoke test.

## By module

Legend: ✅ built and tested · 🟡 built, partial or not load-tested · ⛔ not built

### Registry (REG)
- ✅ REG-01..05 canonical record, versioning on model/prompt/tool change, lifecycle state machine with guards, custom attributes with type validation
- ✅ REG-06 dependency graph (models, tools, data sources, people) via `/v1/lineage`
- ✅ REG-07 agent-as-code: YAML manifests applied with the CLI (`agents apply`), and one-step `agents connect` (register if needed, issue the key, write the agent's environment or a Kubernetes Secret, check the gateway accepts it). Git sync on commit is left to your CI calling the CLI.
- 🟡 REG-08 bulk CSV/JSON import (async job above 1,000 rows) and export. Tested functionally, not at 100,000 rows.
- 🟡 REG-09 search uses `pg_trgm` indexes; the 1M-record, sub-second p95 target is not load-tested.

### Discovery (DSC)
- ✅ DSC-02..04 scheduled and on-demand runs, matching order (explicit, platform id, identity, fingerprint), review queue, intake task with suggested owner
- 🟡 DSC-01 connectors: Microsoft (Graph/Entra Agent ID, Dataverse) and ServiceNow are implemented against the vendors' documented APIs. Tests cover configuration validation, secret-reference enforcement and field mapping; no test calls a live or recorded vendor API. Salesforce is preview. Azure AI Foundry, Bedrock AgentCore, Vertex, Databricks, SAP Joule, UiPath, Adobe, GitHub scanning are listed as **planned** in the catalogue and cannot be installed.
- 🟡 DSC-06 unregistered traffic: ingest reports unattributed agents; the gateway rejects unknown keys rather than discovering them.
- ⛔ DSC-05 code repository scanning.

### Telemetry fabric (TEL)
- ✅ TEL-01 OTLP gRPC and HTTP, GenAI semantic conventions (current and legacy names, versioned mapper)
- ✅ TEL-05 attribution or an unattributed bucket; TEL-06 content off by default, redacted capture with expiry when enabled; TEL-07 hourly aggregates via ClickHouse materialized views; TEL-08 deterministic sampling with error runs always kept, aggregates computed before sampling
- ✅ TEL-03 FOCUS CSV cost import (Azure, AWS, GCP exports), allocation rules, licences; TEL-04 business events API and connectors
- 🟡 TEL-02 platform activity data where OTLP is absent: the connector framework supports it; only the Microsoft and ServiceNow adapters pull activity.
- ✅ Span inspector: clicking a span in a trace shows its input and output messages (OpenTelemetry GenAI, OpenAI-style and OpenInference shapes), tool calls, retrieved documents, attributes and the gateway decisions made in the trace. Traces and sessions have shareable pages (`/observe/traces/:id?span=`, `/observe/sessions/:id`) and a JSON download.
- ✅ Sessions (multi-turn conversations): `session.id`, `gen_ai.conversation.id` and `{brand}.session.id` set `session_id` on runs and spans; each turn stays its own run (the conversation id is no longer used as the run id). `telemetry.sessions` rolls up turns, errors, tokens, cost and quality per session. API `GET /v1/telemetry/sessions`, `GET /v1/telemetry/sessions/:id`, `session_id` filter on `/v1/telemetry/runs`; console Sessions view in Observe and on the agent Telemetry tab.
- ✅ Annotations: labels, scores and notes on a span, trace or session from reviewers (console), end users (SDK `feedback()` in Python, TypeScript, Java and .NET; `POST /v1/feedback`), evaluators and imports. Annotation configs define allowed labels and score ranges (`user_feedback`, `correctness`, `helpfulness`, `note` seeded). Review queue of unreviewed sampled runs of tier 1 and 2 agents. Results feed the evidence pack ("Measured quality") and the NIST AI RMF MEASURE 2.1 evaluation control.
- 🟡 Live scoring (online evaluation): evaluators score a deterministic sample of finished runs or sessions after a quiet delay, every two minutes, with built-in code checks (error free, latency target, personal data in the answer, refusal, valid JSON, pattern) or a judge model (correctness, hallucination, helpfulness, toxicity, tool selection, user frustration) called with the tenant's own model API key (OpenAI-compatible or Anthropic). Results are annotations; the Quality view shows results, pass rate, lag and errors per evaluator. Judge calls go straight to the provider, not through the gateway, so their cost is counted per evaluator (`judge_tokens`) rather than metered as agent cost. Custom code evaluators are not supported (no sandbox).
- ✅ Datasets and experiments: versioned datasets of test cases (input, expected output, metadata), built from JSON, the API or a real run in the span inspector ("Add to dataset"). An experiment runs an agent version over a dataset version from the SDK (`run_experiment` / `runExperiment`) or CI; the platform scores each output with built-in evaluators (including exact match and contains expected) or saved evaluators, computes the pass rate against a required rate and compares with a baseline experiment (regressions listed). Observe, Datasets shows examples, experiments and per-example results.
- ✅ Live monitor (`/live`): one real-time wall screen for the estate. It polls the telemetry and guardrail APIs every 5, 15 or 30 seconds (pausable, full screen) and derives a live state per agent from its lifecycle and last few minutes of runs and gateway decisions: working, idle, waiting for a person, blocked, error, paused or not live. Dashboard view: live KPIs, events a minute, a stacked activity chart for the last 30 minutes, agent status board, merged event stream with trace links, 24-hour trend, needs-attention list and top firing rules. 3D view (three.js, loaded only when opened): a mission-control operations room. A video wall shows live estate KPIs, activity and state counts; tiered rows of workstations face it, one per agent, each staffed by an operator in business attire whose posture shows the state (seated typing, standing with a coffee, arms folded checking the time, shrugging at a blocked call, leaning over the desk with red screens, seated back on hold, empty desk). Desk light strips and monitors carry the state colour. Each new run or decision flies as a light packet to the video wall or stops at the glass policy gateway, which flashes; clicking an operator opens the agent's live stats. Light and dark follow the console theme. No new API: it reads the existing endpoints.
- ✅ Quality gate: an agent with a regression dataset, or at a risk tier listed in the tenant's quality gate setting, cannot move Registered → Approved, or take its first production run, until the latest completed experiment for its current version on that dataset passed. A new version of a live agent without a passing experiment raises a `quality_drift` finding. Experiments appear in the evidence pack and satisfy the evaluation control. Experiments run in the customer's own code; the platform does not call the agent itself.
- 🟡 TEL-09 evaluation import from **Arize Phoenix** (self-hosted or Phoenix Cloud, preview connector `phoenix`): span annotations are read through the Phoenix REST API for the lookback window and stored as annotations on the same traces (idempotent). Agents must export the same traces to both. Phoenix is under the Elastic License 2.0, so the customer runs it; it is not bundled. ⛔ Arize AX, LangSmith and Langfuse imports are not built.

### Governance and policy (GOV)
- ✅ GOV-01 Rego policies plus no-code builder that generates Rego; GOV-03 unit tests and 7-day dry run required before activation; two-person rule for enforce mode
- ✅ GOV-04 risk tier from questionnaire and signals with audited override; GOV-05 EU AI Act, NIST AI RMF, ISO 42001, ISO 23894 control libraries with mappings; GOV-06 sequential and parallel approvals, delegation, SLA timers; GOV-07 evidence packs as signed PDF and JSON with SHA-256 manifest
- ✅ GOV-02 OpenFGA model and tuple API. With `OPENFGA_REQUIRED=true` the gateway requires OpenFGA and fails closed for every tier; otherwise it falls back to the agent's tool list in the bundle when OpenFGA is not configured.
- ⛔ GOV-08 pushing policies into platform-native controls (R2).

### Guardrail gateway (GRD)
- ✅ GRD-02 evaluation order, GRD-03 all seven decision types with precedence, GRD-06 a guardrail event per decision
- ✅ GRD-01 OpenAI-compatible (OpenAI, Azure OpenAI, and the OpenAI-compatible endpoints of Vertex and Bedrock) and Anthropic proxies, MCP `tools/call` governance
- ✅ GRD-01 native Bedrock runtime (Converse, InvokeModel and their event streams, SigV4 signing) and Vertex AI (generateContent, streamGenerateContent, rawPredict) wire formats are proxied and governed.
- ✅ Output policies apply to **streamed** responses (OpenAI, Anthropic, Vertex SSE and Bedrock event streams) with a sliding window checked before release, and to streamed MCP tool results (`STREAM_OUTPUT_CHECK`). Text already released cannot be recalled, so redaction works within the window (400 characters plus a 64-character overlap by default).
- ✅ Provider credentials: per-tenant keys from HashiCorp Vault (KV v2, Kubernetes or token auth) with rotation, then the gateway's environment. An agent's own provider key is forwarded only when the gateway and the tenant both enable passthrough (off by default).
- ✅ Egress lock: Helm egress NetworkPolicies for platform pods and agent namespaces, and an optional Cilium FQDN policy, so only the gateway reaches providers. Provider-side IP allowlisting is a deployment step (DEPLOYMENT.md).
- ✅ Transparent sidecar (`services/sidecar`): forward proxy, iptables-redirected TLS and base-URL modes; agents need no code change and hold no keys.
- 🟡 GRD-04 the 25 ms p99 budget: evaluation uses prepared OPA queries and in-memory bundles; not load-tested.
- ✅ GRD-05 SDKs for Python, TypeScript, Java (17+) and .NET (8).
- ⛔ GRD-07 platform-native hooks (R2).
- 🟡 CHG-06 experiments are stored and shipped in the bundle, but the gateway does not yet split traffic between variants.

### Outcome ledger (LED)
- ✅ LED-01..09: intent contracts with finance approval, daily value engine (benefit by KPI, cost by component including HITL), append-only ledger with reversing corrections, attribution methods with confidence, 20+ KPI templates, cost-cap findings at 80% and 100%, exports by cost centre, unit, platform and period, period close. The L1 support example from the PRD reproduces the PRD's numbers in a test.
- ✅ LED-10 KPI suggestion (intelligence service, TF-IDF over templates)

### Change actions (CHG)
- ✅ CHG-01..05 findings from rules and anomalies, recommendations with evidence and expected effect, actions as ITSM tickets or platform calls, approval for destructive actions, before/after verification
- ⛔ CHG-07 opening pull requests in GitHub, GitLab or Azure Repos (R2).

### Portfolio (PRT)
- ✅ PRT-01 waves, PRT-02 value/risk matrix, PRT-03 duplicate clusters, PRT-04 three-month forecast with intervals (needs three closed months), PRT-05 chargeback with CSV export

### Integrations (INT) and administration (ADM)
- ✅ INT-01 catalogue with maturity, INT-02 credentials only as vault or secret references (rejected otherwise), INT-03 health, INT-04 field mappings without code
- ✅ ADM-02 nine roles with business-unit scoping, ADM-03 hash-chained audit log with verification and export, ADM-04 theme preference
- 🟡 ADM-01 OpenID Connect sign-in and SCIM 2.0 provisioning are built. ⛔ **SAML 2.0 is not built**; use an OIDC bridge (Entra ID, Okta and Ping all offer OIDC).

### Intake (INTK)
- ✅ INTK-01..09, 12, 13: one queue for all channels, configurable questionnaires with branching, similar-agent check, completeness score, parallel reviews with SLA, approval producing registry record, risk tier, policy bundle and contract, ready-to-monitor checklist, rejected requests kept, cohorts
- ⛔ INTK-10 intake assistant and INTK-11 intake inside Teams, ServiceNow, Slack (R2).

### Multi-agent systems (MAS)
- ✅ Orchestrator and member links in the registry (`agent_member`, cycle-checked, mirrored to the dependency graph and OpenFGA `delegated_by`), per-agent delegation limits (max depth, max fan-out, allow unlisted); API `GET/PUT/POST /v1/agents/:id/members`, `DELETE /v1/agents/:id/members/:memberId`
- ✅ Intake "Multi-agent system" template: on approval, `member_agents` are linked (existing) or registered (new, inheriting owner, BU and data classes) and `delegation_rules` become the orchestrator's limits
- ✅ Gateway: `delegate` decision phase and `x-agent-parent` / `x-agent-root` / `x-agent-delegation-depth` / `x-agent-delegation-chain` headers; built-in checks for undeclared members, loops, depth and fan-out; cost accrues to the root agent's budget; reference policy `delegation-tracking`
- ✅ Ingest: per-span agent attribution inside one trace (span identity, resource inheritance, then key), delegated sub-runs with parent and root, `agent_edges_hourly` call-graph rollup; a key can only attribute to its own agent or its declared members
- ✅ Ledger: sub-agent cost posted to the orchestrator as `metered_delegated` lines with `sub_agent_id`, and removed from the sub-agent's own metered cost to avoid double counting; `cost_by_sub_agent` on the value API
- ✅ Console: Multi-agent tab (members, orchestrators, limits, call graph, cost by sub-agent), member badges in the agent list, MAS fields in intake, sub-agent attribution in the ledger
- ✅ SDKs (Python, TypeScript): `DelegationContext`, `delegate()`, `for_sub_agent()` / `forSubAgent()`, parent agent span attribute

### MCP servers (MCP)
- ✅ Registry of MCP servers and tools: owner, business unit, risk tier, data classes, lifecycle (Discovered, Intake, Approved, Restricted, Suspended, Rejected, Retired) with reasons and history, per-tool status (Pending, Approved, Blocked), operation, risk, price and "needs a person"; approved tools mirrored into the tool catalogue and agent dependencies
- ✅ Intake and approval through the shared approval workflow (separation of duties, sequential steps for tiers 1 and 2), recertification dates, permissions `mcp:read`, `mcp:write`, `mcp:approve`
- ✅ Discovery of unregistered servers from gateway traffic, OpenTelemetry `mcp.*` spans and agent `mcp:` declarations, with findings, register and ignore actions; tool-definition drift detection (rug-pull protection) that returns changed tools to Pending
- ✅ Gateway enforcement in the decision API and the `/mcp/<slug>` proxy (`enforce`, `monitor`, `off` per tenant), `tools/list` filtering, registry endpoints, per-call rows and hourly per-tool rollups with cost
- ✅ Console (MCP servers list, discovered, usage and cost, server detail, agent MCP tab), API, CLI (`mcp …`, `kind: McpServer` manifests), SDK helpers in Python, TypeScript, Java and .NET
- ⚠️ stdio servers can be registered and governed through `/v1/decide`, but the gateway proxies only HTTP transports

### Agent identity and access (IDA)
- ✅ One first-class identity per agent, issued at registration (and backfilled): a SPIFFE-style subject (`spiffe://<tenant>/agent/<agent_id>`), status (active, disabled, revoked) with reason and history in the audit chain, and a sponsor (defaults to the agent owner). Gateway keys are its credentials; linked platform identities (for example Entra Agent ID) are shown from platform links
- ✅ Disable (reversible) and revoke (final: every key revoked) from the console or API; retiring an agent and the `revoke_identity` change action revoke it too; keys cannot be issued to an identity that is not active; gateways deny every call from a non-active identity (`identity_disabled`, `identity_revoked`)
- ✅ Context-based access rules, evaluated by every gateway on every call: assignments (all agents, agents, risk tiers, platforms, business units, categories, with exclusions) and conditions (caller network in or outside CIDR blocks, time window in a time zone, declared environment via `x-agent-environment`, phase, tool operation, request risk from the detectors, called by an orchestrator or directly, key age). Controls: block or require approval. States: on, report only (recorded as monitored decisions), off. A rule the gateway cannot parse fails closed
- ✅ Caller IP honours `X-Forwarded-For` only from `TRUSTED_PROXY_CIDRS`; policies also see `input.access` (identity, IP, environment, request risk, delegation, key age)
- ✅ Console: Agent access page (identities, access rules editor) and an Identity card on the agent's Guardrails tab; API `/v1/agent-identities`, `/v1/agents/:id/identity[/disable|enable|revoke]`, `/v1/access-rules`
- ⚠️ No what-if simulator yet: use report-only rules and the guardrail decisions to see their effect before turning them on

## Deliberate deviations from the PRD architecture

| PRD | This build | Why, and when to switch |
|---|---|---|
| Temporal for workflows | PostgreSQL job queue (`SKIP LOCKED`, retries with backoff, dedupe keys) in the worker | One less stateful system to run. Switch if approval and change workflows grow beyond a few thousand concurrent instances. |
| Kafka for events | Transactional outbox table drained by the worker to webhooks and notifications | Exactly-once with the business write, no broker to operate. Add Kafka when an external consumer needs a stream. |
| Flink for streaming aggregates | ClickHouse materialized views | Hourly agent aggregates are SQL views; no streaming cluster. |
| Separate vector store for duplicates | TF-IDF in the intelligence service | No embedding model dependency; quality is adequate for names, purposes and tool lists, weaker for prompt similarity. |

## Before go-live checklist

1. Build the images in CI and run `docker compose up` or a Helm install in a staging cluster.
2. Point a real agent at the gateway and ingest, and watch Guardrails and Observe fill.
3. Load-test the gateway against the 25 ms p99 budget with your policy set.
4. Run each connector you need against a sandbox tenant of that vendor; adjust field mappings.
5. Pen-test (the code has security controls, but no third-party test has been done).
6. Decide the product name and update `brand.config.json`.
