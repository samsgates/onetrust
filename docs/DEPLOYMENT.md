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

- **Gateway:** issue a key on the agent's Keys tab. Agents send it as `x-agent-key` or as the bearer
  token of an OpenAI-compatible client whose base URL is `https://<gateway>/v1`.
  Configure upstream provider keys on the gateway (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or
  `GATEWAY_UPSTREAMS_JSON` for Azure OpenAI and other compatible endpoints) and MCP servers with
  `MCP_SERVERS=name=https://…`; agents then call `https://<gateway>/mcp/<name>`.
- **Telemetry:** set `OTEL_EXPORTER_OTLP_ENDPOINT=https://<ingest>` and add the agent id
  resource attribute (`<slug>.agent.id`), or let attribution match by platform id or identity.

## 6. Operations

- Health: `/healthz` (liveness) and `/readyz` (readiness) on api, gateway, ingest; `/metrics`
  (Prometheus) on the gateway's internal port and the API.
- Logs are JSON on stdout with request and trace ids.
- Backups: PostgreSQL point-in-time recovery is required (ledger and audit log). ClickHouse holds
  telemetry with TTLs; back it up if you need history beyond the retention setting.
- Upgrades: `helm upgrade` runs migrations first; the API and worker are stateless; gateways keep
  serving the last verified bundle while the API restarts.
