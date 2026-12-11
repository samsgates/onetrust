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

identify agent by key → check lifecycle (Paused/Retired denied) → bundle staleness → FGA tool check
→ detectors (PII, secrets, prompt injection) → OPA policies for the phase → combine with precedence
deny > require_approval > throttle > route > redact > transform > allow → act (forward, redact,
re-route, hold for approval) → guardrail event to ClickHouse.

See `IMPLEMENTATION_STATUS.md` for deviations from the PRD's reference architecture.
