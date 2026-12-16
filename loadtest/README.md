# Load tests

[k6](https://k6.io) scripts for the API and the runtime gateway. Run them against a staging
deployment, never production: `writes.js` creates agents and every script adds audit records.

| Script | What it models | Default load | Pass criteria (thresholds) |
|---|---|---|---|
| `k6/console.js` | People opening console screens (each screen's API calls in parallel, 1-3 s think time) | 50 users | errors < 1%, list p95 < 500 ms, summary p95 < 800 ms |
| `k6/writes.js` | Registering and updating agents (each write also appends to the tenant's audit hash chain) | 10 per s | errors < 1%, p95 < 1 s |
| `k6/signin.js` | A sign-in burst from one address; expects 429 once the per-IP limit is reached | 5 per s | p95 < 1.5 s for accepted sign-ins |
| `k6/gateway.js` | Guardrail decisions on the agent hot path (tool calls, input, output) | 200 per s | errors < 0.1%, p95 < 15 ms, p99 < 25 ms |

```bash
# Console and writes: a local (break-glass or test) account, or TOKEN=<access token or API key>
k6 run -e BASE_URL=https://staging.example.com -e TENANT=default \
       -e EMAIL=loadtest@example.com -e PASSWORD=... -e VUS=200 -e DURATION=5m k6/console.js
k6 run -e BASE_URL=... -e EMAIL=... -e PASSWORD=... -e RATE=20 k6/writes.js
# Gateway: an agent key for a registered, active agent
k6 run -e GATEWAY_URL=https://staging.example.com/gateway -e AGENT_KEY=ak_... -e RATE=500 k6/gateway.js
```

All virtual users of one run share one sign-in, so the per-principal API limit
(`RATE_LIMIT_PER_MINUTE`, default 1000) applies to the whole run. Raise it on the staging API for the
console test, or give each run its own API client. Sign-in endpoints are limited per IP
(`AUTH_RATE_LIMIT_PER_MINUTE`, default 30), so sign-in capacity needs several load generators.

## Results: single host, 16 December 2026

One API process (Node 22, `node dist/src/server.js`, development mode, in-memory rate limiter),
PostgreSQL 16 on the same 4-vCPU VM, k6 on the same VM too, so these numbers are a floor. ClickHouse,
the gateway and the worker were not running; screens that read telemetry were not included.

| Test | Load | Result |
|---|---|---|
| Console reads | 100 users, 60 s hold | 9,779 requests, 0 errors, p95 29 ms (lists 20 ms, summaries 38 ms) |
| Agent writes | 20 creates + 20 updates per s, 60 s | 2,401 requests, 0 errors, p95 25 ms |
| Agent writes | 60 creates per s offered | Saturated at about 37 creates per s (75 writes per s) for one tenant; p95 1.5 s, 0 errors, k6 dropped the rest |
| Sign-in burst | 2 per s from one IP | First 30 per minute signed in; the rest got 429 with `retry-after` |

What the runs showed:

1. **Fixed: throttled requests returned 500.** The rate limiter's error builder returned a plain
   object, which the API's error handler treated as an unhandled error, so every throttled request
   answered 500 and logged an error. It now returns a 429 problem with `retry-after`.
2. **Write throughput per tenant is bounded by the audit hash chain.** Each audited write takes a
   per-tenant advisory lock for the rest of its transaction (`services/audit.ts`), so one tenant's
   writes run one at a time, about 75 per second on this host. That is far above what people do in a
   console, but bulk imports and connector syncs of thousands of records will queue. If that becomes a
   problem, append audit records in a short separate transaction (or batch them) so the lock is not
   held for the whole domain write.
3. Reads scale with CPU: at 100 users the API process was the bottleneck, not PostgreSQL. Run two
   or more API replicas behind the console's nginx for headroom; they are stateless.

Not run here: the gateway (`gateway.js`) needs the full stack with a published policy bundle and
an agent key; run it in staging against the 25 ms p99 budget.
