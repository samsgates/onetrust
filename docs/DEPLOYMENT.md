# Deployment

## 1. Prerequisites

| Dependency | Version | Notes |
|---|---|---|
| PostgreSQL | 16 or 17 | Managed service recommended. Extensions `pg_trgm` and `pgcrypto` (both trusted). |
| ClickHouse | 24.8+ | Single node is fine up to tens of millions of spans per day; use ClickHouse Cloud or a Keeper cluster beyond that. |
| Object storage | S3-compatible | Evidence packs and bulk imports. `local` storage is for single-host Compose only. |
| OpenFGA | 1.8+ | Optional. Without it the gateway uses each agent's registered tool list. |
| Identity provider | OIDC | Entra ID, Okta, Ping, Auth0, Keycloak. Register a public SPA client with PKCE, redirect URI `https://<console>/signin`. |

## 2. Secrets

`scripts/generate-secrets.sh` creates every secret for Compose under `./secrets`. In Kubernetes
create one Secret (see `deploy/helm/platform/values.yaml` for the key names), ideally synced from
your vault by External Secrets.

| Secret | Used by | Rotate |
|---|---|---|
| `auth-token-secret` | api | Rotating signs everyone out. |
| `data-encryption-key` | api | Encrypts captured content and connector state; rotation needs re-encryption, plan it. |
| `internal-service-token` | api, gateway, ingest, intelligence | Rolling restart of all four. |
| `signing-private-key.pem` / `signing-public-key.pem` | api / gateway | Deploy the new public key to gateways first, then the private key to the API. |
| `database-url`, `clickhouse-password` | api, worker, gateway, ingest | Standard. |

## 3. Database roles

The application must connect as a role that is **not** a superuser and does not have
`BYPASSRLS`; otherwise row-level security is bypassed. `deploy/postgres/10-app-role.sh` shows the
setup used by Compose. On managed Postgres:

```sql
CREATE ROLE platform LOGIN PASSWORD '…' NOSUPERUSER NOBYPASSRLS;
CREATE DATABASE platform OWNER platform;
```

Migrations run as the same role (it owns the schema). They are forward-only and run in the
`migrate` job (Compose) or the pre-install/pre-upgrade Helm hook.

## 4. First start

1. Set `BOOTSTRAP_ADMIN_EMAIL` and provide `bootstrap-admin-password` (at least 14 characters).
   The seed creates the tenant, reference data, KPI templates, control libraries, the three
   reference policies as drafts, and the break-glass admin.
2. Sign in, go to Admin → Tenant settings, then configure OIDC through environment variables and
   restart the API. Map users to roles under Admin → Users, or provision them through SCIM with an
   API client that has the `scim` scope.
3. Remove the bootstrap password secret.

## 5. Connecting agents

One step from a laptop or CI, once the API knows its public endpoints (`GATEWAY_PUBLIC_URL`,
`OTLP_PUBLIC_URL`; the Helm chart sets them from the ingress hosts):

```bash
onetrust-cli agents connect access-bot --out agent.env --check          # registered agent
onetrust-cli agents connect -f agent.yaml --format k8s --namespace agents | kubectl apply -f -
onetrust-cli agents connect access-bot --mode sidecar --format k8s       # key for the sidecar only
```

It registers the agent from the manifest when no agent of that name exists, issues a gateway key,
and writes `CT_GATEWAY_URL`, `CT_AGENT_KEY`, `OPENAI_BASE_URL`/`OPENAI_API_KEY`,
`ANTHROPIC_BASE_URL`/`ANTHROPIC_API_KEY` (the `ak_` key; the gateway injects the real provider key)
and the `OTEL_EXPORTER_OTLP_*` settings. `--check` waits until the gateway accepts the new key.

Three ways to send an agent's calls through the gateway:

- **Base URL:** point the OpenAI or Anthropic client at `https://<gateway>/v1` (or `https://<gateway>`
  for Anthropic) with the `ak_` key. Native Bedrock (`/model/{id}/converse`, `/invoke`, and their
  streams) and Vertex (`/v1/projects/…/models/{model}:generateContent`) paths work as well, once a
  `bedrock` or `vertex` upstream is configured in `GATEWAY_UPSTREAMS_JSON`.
- **SDKs:** Python, TypeScript, Java (`sdk/java`) and .NET (`sdk/dotnet`) for decisions, approvals,
  tool guards and outcome events.
- **Transparent sidecar** (`services/sidecar`, example in `deploy/sidecar/`): no code change. The
  agent uses `HTTPS_PROXY=http://127.0.0.1:15001`, or an init container redirects outbound :443 to the
  sidecar. Provider hosts are intercepted with a per-pod CA the agent trusts; the sidecar strips any
  provider key, adds the agent's `ak_` key (mounted into the sidecar only) and forwards to the gateway.
  Other hosts are tunnelled unchanged, or refused with `SIDECAR_STRICT=true`.
- **MCP:** `MCP_SERVERS=name=https://…`; agents call `https://<gateway>/mcp/<name>`.
- **Telemetry:** set `OTEL_EXPORTER_OTLP_ENDPOINT=https://<ingest>` and add the agent id
  resource attribute (`<slug>.agent.id`), or let attribution match by platform id or identity.

### Provider credentials

Agents never hold provider keys. The gateway resolves the key for each call:

1. **Vault (per tenant):** set `VAULT_ADDR` and `VAULT_K8S_ROLE` (Kubernetes auth) or `VAULT_TOKEN`.
   Keys live in KV v2 at `secret/agent-gateway/providers/<tenant-slug>/<upstream>` (field `api_key`),
   with `…/_shared/<upstream>` as the fallback for every tenant. MCP server credentials use the name
   `mcp-<server>`. Bedrock takes `ACCESS_KEY_ID:SECRET[:SESSION_TOKEN]` (SigV4) or a Bedrock API key;
   Vertex takes a service account JSON key or an access token.
2. **Gateway environment:** `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `api_key_env` of an upstream,
   `MCP_AUTH_<SERVER>`.

Rotation: write the new version in Vault. Gateways re-read after `VAULT_CACHE_TTL` (5 minutes), at
once after the provider rejects the old key, or when the control plane calls
`POST /internal/credentials/refresh`. If Vault is unreachable the gateway uses its environment key or
refuses the call; it never falls back to a key sent by the agent.

Passthrough of an agent's own `x-provider-authorization` header is off. It needs both
`PROVIDER_PASSTHROUGH=true` on the gateway and the tenant setting "Agent-supplied provider keys"
(Admin → Tenant). Upstreams that need no credential (a self-hosted model) are marked `"no_auth": true`.

### Egress lock

With `networkPolicy.egressLock.enabled` (default) the chart adds egress NetworkPolicies:

- ingest, intelligence and web reach only DNS, the release's pods and `privateCidrs`;
- the gateway reaches `gateway.providerCidrs` on 443 (narrow it, or enable `cilium` to allow only
  the provider host names);
- every namespace in `agentNamespaces` reaches only DNS, the gateway, ingest and
  `agentAllowedCidrs`, so direct calls from agents to providers are dropped.

NetworkPolicy cannot stop an agent outside the cluster. Give the gateway fixed NAT egress addresses
and allow only those in your firewall and in the providers' IP allowlists (OpenAI and Anthropic
organisation settings, Azure OpenAI networking, AWS VPC endpoint policies for Bedrock, VPC Service
Controls for Vertex).

### Streamed responses and OpenFGA

`STREAM_OUTPUT_CHECK=window` (default) applies output policies to streamed (SSE and Bedrock event
stream) responses: text is held in windows of `STREAM_WINDOW_CHARS` and checked before release; a
deny ends the stream with a provider-shaped error event, a redact rewrites the window. `buffer`
checks the whole response first; `off` relays streams unchecked. Streamed MCP tool results are
checked per message.

### Output shield

Every agent output (model responses, each streamed window, MCP tool results) passes the
**output shield** before it is released, whatever policies the agent has. A block ends a stream
with a provider-shaped error event. The tenant chooses the mode of each check under Admin, Tenant
(`output_shield` setting, sent to gateways in the signed bundle):

| Check | Engine | Default |
|---|---|---|
| Harmful content and jailbreaks | The hosted moderation model at `MODERATION_URL` | Block |
| Attack code (XSS, SQL injection) | libinjection (`github.com/corazawaf/libinjection-go`, the engine behind the OWASP Core Rule Set's `@detectXSS` and `@detectSQLi`) | Monitor |

`MODERATION_URL` takes any endpoint that speaks the OpenAI moderation format
(`POST /moderations` with `input: [...]`, answering `results[].flagged` and `categories`): OpenAI's
own, or a self-hosted classifier such as Llama Guard behind a thin adapter. A category containing
`jailbreak` or `prompt_attack` is reported as a jailbreak. Set `MODERATION_MODEL`,
`MODERATION_API_KEY` (or `_FILE`) and `MODERATION_TIMEOUT` (default 2s) as needed. Without a URL the
shield checks attack code only, and the gateway logs a warning at start. The tenant's fail mode
decides what happens when the model is unreachable: allow and record (default) or block. Each
streamed window is one moderation call, so a larger `STREAM_WINDOW_CHARS` means fewer calls.

Attack code starts in monitor mode because agents that write SQL or HTML by design trip it; list
those agents under "Exempt from attack-code checks" before switching it to block. Policies also
see the results, as `input.detectors.attack_code` and `input.detectors.moderation`.

`OPENFGA_REQUIRED=true` makes OpenFGA the only source of tool permissions: the gateway will not
start without it, and a failed check denies for every risk tier.

### MCP registry enforcement

Upgrading turns on the MCP registry with `mcp_enforcement=enforce`: from then on the gateway refuses
MCP servers that are not registered and approved, and tools that are not approved. To find what
agents already use first, set the tenant to `monitor` (Admin, Tenant, or
`PATCH /v1/admin/tenant {"settings":{"mcp_enforcement":"monitor"}}`), let traffic run, register what
shows under **MCP servers → Discovered in use**, then switch back to `enforce`. `off` skips the
registry entirely. `MCP_REGISTRY_ENDPOINTS=false` keeps the gateway to the servers in `MCP_SERVERS`
even when the registry knows another endpoint. Credentials for registry servers come from Vault
(`mcp-<slug>`) or `MCP_AUTH_<SLUG>`.

## 6. Operations

- Health: `/healthz` (liveness) and `/readyz` (readiness) on api, gateway, ingest; `/metrics`
  (Prometheus) on the gateway's internal port and the API.
- Logs are JSON on stdout with request and trace ids.
- Backups: PostgreSQL point-in-time recovery is required (ledger and audit log). ClickHouse holds
  telemetry with TTLs; back it up if you need history beyond the retention setting.
- Upgrades: `helm upgrade` runs migrations first; the API and worker are stateless; gateways keep
  serving the last verified bundle while the API restarts.
