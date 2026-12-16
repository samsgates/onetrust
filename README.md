# AI Agent Control Tower

Working name: **OneTrust** (see the naming note below). One place to register, govern, observe,
value and change every AI agent an enterprise runs, across Microsoft, ServiceNow, Salesforce,
custom code and model APIs.

> **Naming.** "OneTrust" is the working name from the PRD and conflicts with OneTrust LLC's
> registered trademark in the same market. The name lives only in `brand.config.json`. To rename:
> edit that file, run `./scripts/check-brand.sh --fix`, rebuild the images.

## Screenshots

The web console, captured from a live deployment with sample data (dark theme).

**Executive overview**: net value, benefit, cost and the agents that need action this month.

![Executive overview](docs/screenshots/overview.jpg)

<table>
<tr>
<td width="50%"><b>Agent registry</b><br>Every agent across platforms, with owner, risk tier, state and value.<br><img src="docs/screenshots/agents.jpg" alt="Agents"></td>
<td width="50%"><b>Agent detail</b><br>Status, value, cost breakdown, health and open findings for one agent.<br><img src="docs/screenshots/agent-detail.jpg" alt="Agent detail"></td>
</tr>
<tr>
<td><b>Policies</b><br>Policy as code, run in monitor or enforce mode at every gateway.<br><img src="docs/screenshots/policies.jpg" alt="Policies"></td>
<td><b>Compliance</b><br>Controls mapped to EU AI Act, ISO/IEC 42001 and 23894, and NIST AI RMF.<br><img src="docs/screenshots/compliance.jpg" alt="Compliance"></td>
</tr>
<tr>
<td><b>Runtime guardrails</b><br>Live gateway decisions and a per-agent kill switch.<br><img src="docs/screenshots/guardrails.jpg" alt="Runtime guardrails"></td>
<td><b>Outcome ledger</b><br>Benefit and cost entries with method, confidence and evidence.<br><img src="docs/screenshots/ledger.jpg" alt="Outcome ledger"></td>
</tr>
<tr>
<td><b>Cost and FinOps</b><br>Spend by component and budgets by business unit.<br><img src="docs/screenshots/cost.jpg" alt="Cost and FinOps"></td>
<td><b>Portfolio</b><br>Value against risk for every agent, with waves, duplicates and forecasts.<br><img src="docs/screenshots/portfolio.jpg" alt="Portfolio"></td>
</tr>
<tr>
<td><b>Integrations</b><br>Connectors that discover agents, pull cost and evidence, and act on source platforms.<br><img src="docs/screenshots/integrations.jpg" alt="Integrations"></td>
<td><b>Live monitor</b><br>Real-time wall screen: live KPIs, activity, agent status board and event stream.<br><img src="docs/screenshots/live-dashboard.jpg" alt="Live monitor dashboard"></td>
</tr>
<tr>
<td><b>Live monitor, 3D view</b><br>A mission-control operations room: one operator per agent whose posture shows its live state.<br><img src="docs/screenshots/live-3d.jpg" alt="Live monitor 3D world"></td>
<td><b>Live monitor, dark theme</b><br>The 3D view follows the console's dark theme.<br><img src="docs/screenshots/live-3d-night.jpg" alt="Live monitor 3D world at night"></td>
</tr>
</table>

## What is in this repository

| Path | What it is | Stack |
|---|---|---|
| `services/api` | Control plane: registry, discovery, intake, governance and policy, approvals, compliance and evidence packs, outcome ledger, cost and FinOps, change actions, portfolio, integrations, admin, audit, SCIM, REST and read-only GraphQL. Also the **worker** (same image) for jobs and the outbox. | TypeScript, Fastify 5, PostgreSQL 16+ with row-level security |
| `services/gateway` | Runtime guardrail gateway: decision API, OpenAI-compatible and Anthropic model proxy, MCP tool proxy, embedded OPA, PII/secret/injection detectors, approvals hold, signed policy bundles | Go 1.26, OPA v1 |
| `services/ingest` | OpenTelemetry receiver (OTLP gRPC and HTTP), GenAI semantic convention mapping, agent attribution, run assembly, sampling, redaction | Go 1.26, ClickHouse |
| `services/intelligence` | Duplicate detection, cost and value forecasts, anomaly detection, KPI suggestion | Python 3.13, FastAPI, scikit-learn |
| `services/web` | Web console: all 17 screens from the UI design, light and dark | React 19, Vite 8 |
| `services/sidecar` | Transparent sidecar: routes an agent's provider and MCP calls through the gateway with no code change | Go 1.26 |
| `sdk/python`, `sdk/typescript`, `sdk/java`, `sdk/dotnet` | Agent SDKs: decisions, approvals, tool guards, outcome events, OpenTelemetry helpers | Python, TypeScript, Java 17, .NET 8 |
| `cli` | `onetrust-cli`: agent and MCP server manifests, one-step `agents connect`, policy push and activate, MCP registry, events, cost import, audit verify | Node 22 |
| `policies/reference` | Reference Rego policies with tests (ITSM high-impact approval, cost cap, PII redaction) | Rego v1 |
| `deploy/` | ClickHouse schema, OpenFGA model, Postgres init, Helm chart | |
| `docs/` | Architecture, deployment, operations, and the **implementation status** | |

Read [`docs/IMPLEMENTATION_STATUS.md`](docs/IMPLEMENTATION_STATUS.md) before planning a go-live. It
says plainly what is complete and tested, what is partial, and what is not built.

## Quick start (single host, Docker Compose)

Requirements: Docker 24+ with Compose v2, 4 vCPU and 8 GB RAM, a DNS name and a TLS certificate.

```bash
cp .env.example .env                 # set PUBLIC_BASE_URL, CONSOLE_ORIGIN, OIDC_*, BOOTSTRAP_ADMIN_EMAIL
./scripts/generate-secrets.sh        # writes ./secrets/* (random secrets, Ed25519 signing key pair)
docker compose up -d --build         # migrate job runs first, then api, worker, gateway, ingest, web
docker compose logs -f migrate       # "Seeded tenant default" means the database is ready
```

Open `http://<host>:8080` (put your TLS proxy in front). Sign in with the break-glass admin
(`BOOTSTRAP_ADMIN_EMAIL` and the password the secrets script printed), configure single sign-on
under Admin, then set `LOCAL_AUTH_ENABLED=false` for everyone except break-glass.

Endpoints to expose through your load balancer:

| Port | Service | Who calls it |
|---|---|---|
| 8080 | web console and `/v1` API | people, CI, systems of record |
| 8443 | gateway | agents (`x-agent-key: ak_…`), as their model base URL or MCP endpoint |
| 4317 / 4318 | ingest (OTLP gRPC / HTTP) | agents' OpenTelemetry exporters |

## Kubernetes

```bash
kubectl create secret generic platform-secrets \
  --from-file=database-url=secrets/database_url --from-file=auth-token-secret=secrets/auth_token_secret \
  --from-file=data-encryption-key=secrets/data_encryption_key --from-file=internal-service-token=secrets/internal_service_token \
  --from-file=signing-private-key.pem=secrets/signing_private_key.pem --from-file=signing-public-key.pem=secrets/signing_public_key.pem \
  --from-file=clickhouse-password=secrets/clickhouse_password
helm upgrade --install ct deploy/helm/platform -f my-values.yaml
```

Use managed PostgreSQL (16+) and ClickHouse (24.8+), S3-compatible object storage
(`storage.driver: s3`), and External Secrets or Vault for the secret. Full steps:
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

## Build and test everything

```bash
./scripts/test-all.sh     # needs Node 22, Go 1.26, Python 3.12+, and Postgres for API integration tests
```

## Connecting an agent

```python
from controltower import Gateway
gw = Gateway()   # CT_GATEWAY_URL, CT_AGENT_KEY (issued on the agent's Keys tab)
gw.check("tool_call", tool="servicenow.update_incident", operation="write", resource={"priority": 1})
```

Or point an OpenAI-compatible client at `https://<gateway>/v1` with the agent key as the API key:
the gateway applies policies, redacts, routes and forwards to the real provider.

## Governing MCP servers

MCP servers are registered and approved like agents (console **MCP servers**, `/v1/mcp-servers`,
`onetrust-cli mcp …`, `ControlPlane.registerMcpServer` in the SDKs). Each server has an owner, a risk tier, a
status (Discovered, Intake, Approved, Restricted, Suspended, Rejected, Retired) and a tool catalogue
in which every tool is Pending, Approved or Blocked.

```yaml
# onetrust-cli mcp apply -f github.yaml --submit
apiVersion: onetrust/v1
kind: McpServer
metadata: { name: GitHub, slug: github }
spec:
  endpoint_url: https://mcp.example.com/github
  owner_id: 7d1c…            # required to submit for approval
  risk_tier: 2
  tools: [search_issues, { name: create_issue, operation: write, requires_approval: true }]
```

Agents reach an approved server through the gateway at `https://<gateway>/mcp/<slug>`
(`gw.mcp_url("github")`), or check each call themselves (`gw.check_mcp_tool("github", "create_issue", arguments=…)`).
With the tenant setting `mcp_enforcement=enforce` (the default) the gateway refuses unregistered or
non-approved servers and tools that are not approved; `monitor` records what would be refused
without blocking. Servers that agents use but nobody registered show up under **Discovered in use**,
from gateway traffic, OpenTelemetry `mcp.*` spans and agents' declared `mcp:` tools. Calls, blocks,
errors, latency and cost are kept per server, tool and agent in ClickHouse (`mcp_calls`,
`mcp_tool_hourly`). A change to an approved tool's definition (description or input schema) sends
it back to Pending when the server pins definitions.
