# Architecture

```
            people (browser)                         agents                      systems of record
                  │                                    │                               │
          ┌───────▼────────┐   /v1      ┌──────────────▼───────────┐          REST /v1/events
          │ web (nginx)    ├───────────►│ gateway (Go, OPA)        │                   │
          └───────┬────────┘            │  decide, model proxy,    │                   │
                  │ /v1                 │  MCP proxy, detectors    │                   │
          ┌───────▼─────────────────────┴───┬──────────────────────┘                   │
          │ api (Fastify)                   │◄── signed bundles, holds, events ────────┘
          │  REST, GraphQL (read), SCIM     │
          │  RBAC + Postgres RLS per tenant │      ┌─────────────────────┐
          ├─────────────────────────────────┤      │ ingest (Go)         │◄── OTLP gRPC/HTTP
          │ worker (same image)             │      │  map, attribute,    │
          │  jobs, outbox, connectors,      │      │  assemble, sample   │
          │  ledger, evidence, webhooks     │      └──────────┬──────────┘
          └───────┬──────────────┬──────────┘                 │
                  │              │                            │
            PostgreSQL     intelligence (FastAPI)       ClickHouse (spans, runs, guardrail
            (system of     duplicates, forecasts,       events, hourly aggregates)
             record)       anomalies, KPI suggestions
```

## Key properties

- **Tenant isolation.** Every tenant-owned table has `FORCE ROW LEVEL SECURITY`; each request runs
  in a transaction with `app.tenant_id` set. The application role is not a superuser and cannot
  bypass RLS. ClickHouse queries always filter by `tenant_id` parameter.
- **Authentication.** OIDC (PKCE in the console, ID token exchanged for a short-lived access token,
  refresh in an HttpOnly cookie); local password sign-in only for break-glass; API clients use
  `sk.<id>.<secret>`; agents use `ak_<id>.<secret>` keys stored as SHA-256 hashes.
- **Authorisation.** Nine roles mapped to permissions, optionally scoped to business units; OpenFGA
  for agent-to-tool relationships.
- **Policy distribution.** The API compiles active policies into a bundle, signs it with Ed25519 and
  serves it to gateways, which verify the signature against a pinned public key before loading it.
  Tier 1 agents fail closed when the bundle is older than the staleness limit.
- **Audit.** Append-only, hash-chained audit log with verification and periodic anchoring.
- **Secrets.** Never stored in configuration. Connector credentials are references
  (`vault://`, `azurekv://`, `awssm://`, `gcpsm://`, `env://`, `file://`) resolved at run time.
  Service secrets come from environment variables or `NAME_FILE` mounts.
- **Events.** A transactional outbox guarantees that webhooks and notifications are sent only for
  committed changes; deliveries are signed (HMAC-SHA256 over timestamp and body) and retried.

## Decision path (gateway)

identify agent by key → check lifecycle (Paused/Retired denied) → bundle staleness → MCP registry
(server registered and Approved or Restricted, tool Approved, read-only on Restricted servers, tools
that need a person held for approval) → FGA tool check
→ detectors (PII, secrets, prompt injection) → OPA policies for the phase → combine with precedence
deny > require_approval > throttle > route > redact > transform > allow → act (forward, redact,
re-route, hold for approval) → guardrail event to ClickHouse.

## MCP servers

The API keeps the registry (`mcp_server`, `mcp_tool`, `mcp_sighting`) and publishes approved servers
and their tools in the signed bundle, with each tool's definition hash and price. The gateway applies
it on `/v1/decide` (tool names `<slug>.<tool>` or `mcp_server`) and on the `/mcp/<slug>` proxy, where
it also filters `tools/list` to approved tools, reports unregistered servers and new or changed tool
definitions to `/internal/mcp/*`, and writes one `mcp_calls` row per JSON-RPC call. A worker job
every six hours scans telemetry spans and agent declarations for servers nobody registered.
Approvals use the same workflow as agents (security analyst then governance lead for tiers 1 and 2).

See `IMPLEMENTATION_STATUS.md` for deviations from the PRD's reference architecture.
