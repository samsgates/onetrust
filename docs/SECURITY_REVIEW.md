# Security review (internal, December 2026)

A code-level review of the API, console and deployment configuration, done as preparation for a
third-party penetration test. It is not a substitute for one: nothing here was tested against a live
deployment, and the Go services (gateway, ingest, sidecar) were reviewed only where they meet the API.

## Fixed in this change

| # | Finding | Severity | Fix |
|---|---|---|---|
| 1 | **Client IP spoofing.** The API trusted every `X-Forwarded-For` hop (`trustProxy: true`), so a caller could choose its own IP by sending the header. That defeated the per-IP rate limit on sign-in (each request a "new" client) and let callers write any IP into the audit log. | Medium | `TRUST_PROXY` (default `loopback,linklocal,uniquelocal`) honours the header only from private-network proxies such as the console's nginx; the address the host nginx adds is used. Test: `security-hardening.test.ts`. |
| 2 | **No sign-in specific rate limit.** Sign-in, OIDC and SAML exchange and `/v1/oauth/token` shared the general 1,000 per minute per IP limit, enough for password spraying across many accounts. | Medium | 30 per minute per IP on those endpoints (`AUTH_RATE_LIMIT_PER_MINUTE`). The per-account lockout (5 failures, 15 minutes) stays. |
| 3 | **SSRF through DNS rebinding.** Tenant-supplied URLs (webhooks, Teams and Slack channels, connectors, judge models, OIDC discovery and token endpoints) were checked by resolving the host, then fetched, which resolves it again. A hostile DNS server could answer with a public address for the check and `169.254.169.254` or an internal address for the request. | Medium | `safeFetch` connects through an agent whose DNS lookup re-applies the private-address check to the address actually dialled. Test: `security-hardening.test.ts`. |
| 4 | **Replayable id_token sign-in.** `/v1/auth/oidc/exchange` accepted a bare `id_token` with an optional, caller-supplied nonce. Anyone holding a valid token for the tenant's client (from logs, a proxy or another app sharing the client ID) could exchange it for a session until it expired. The console never used this path. | Medium | Off unless `OIDC_ALLOW_ID_TOKEN_EXCHANGE=true`; the code flow with PKCE is unchanged. |
| 5 | **Throttled requests answered 500.** The rate limiter's error builder returned a plain object, which the error handler treated as an unhandled exception: 500 responses and error-level logs under load or attack, and clients that do not back off. Found by the load test. | Low | Returns a 429 problem with `retry-after`. |
| 6 | **Unauthenticated `/metrics` on the API.** Route names, status codes and process details. Not reachable through the console's nginx in the shipped compose and Helm setups. | Low | Optional `METRICS_TOKEN` bearer token. |
| 7 | **Dependency advisory.** CLI depended on `yaml` 2.8.1 (GHSA-48c2-rrv3-qjmp, stack overflow on deeply nested input). | Low | `yaml` 2.9.1. `npm audit` is clean for the API, console, TypeScript SDK and CLI. |

## Checked and found sound

- SQL is parameterised throughout; the dynamic fragments are column names from allow-lists.
- Tenant isolation: row-level security is forced on tenant tables and the app connects as a role
  without `BYPASSRLS` (the test suite fails if run as a superuser, which is how this was confirmed).
- Passwords: scrypt (N=2^15) with constant-time comparison and timing equalisation for unknown accounts.
- Sessions: 15-minute access tokens in memory, rotating refresh tokens in an `httpOnly`, `SameSite=Strict`
  cookie with reuse detection that revokes the whole family.
- SSO cannot take over local or break-glass accounts by email (OIDC and SAML).
- OIDC redirect URIs are allow-listed; console `next` redirects are same-site paths only.
- GraphQL is read-only with depth and field-count limits.
- Console: strict CSP (no inline script except one hashed snippet), `frame-ancestors 'none'`, no
  `dangerouslySetInnerHTML`.
- Internal service token and API keys are compared in constant time (API and gateway).
- New SAML endpoints: XML signature checked against pinned IdP certificates, assertion signature always
  required, `InResponseTo` must name an outstanding request, assertion IDs remembered until expiry, the
  one-time code is bound to the browser that started sign-in (no login CSRF), DOCTYPE rejected in metadata.

## Accepted or open

- **Lockout as denial of service.** Five wrong passwords lock an account for 15 minutes, including
  break-glass admins. The per-IP limit now slows this, but keep break-glass email addresses unpublished.
- **Revocation lag.** A disabled user or removed role keeps working until the access token expires
  (up to 15 minutes).
- **Tenant discovery.** `/v1/auth/config?tenant=` says whether a tenant slug exists, with its name and
  region. Needed by the sign-in screen; slugs should not be secret.
- **Audit chain serialises writes per tenant** (see `loadtest/README.md`): a throughput limit, not a
  vulnerability, but bulk jobs can be slowed by a flood of audited writes.
- **Go vulnerability scan not run.** `govulncheck` could not reach its database from the review
  environment; run it in CI.
- **S3 endpoints and model-provider base URLs** may point at internal hosts by design (self-hosted
  MinIO, private model endpoints). Only tenant admins can set them.

## For the third-party test

Scope suggestions: tenant isolation (two tenants, every list and detail endpoint), the gateway's
policy bypass surface (streaming, MCP, provider passthrough), SSO flows including SAML signature
wrapping, SCIM, file imports (CSV, evidence uploads), and the webhook and connector SSRF guards.
