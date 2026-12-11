# controltower-sdk (Java 17+)

```java
Gateway gw = Gateway.fromEnv();   // CT_GATEWAY_URL, CT_AGENT_KEY
gw.check(DecideRequest.modelCall("gpt-4.1").content(prompt));
Function<Incident, String> update = gw.guardTool("servicenow.update_incident", "write",
    inc -> Map.of("priority", inc.priority()), this::doUpdate);
```

- `decide` asks, `check` enforces: it waits for approval holds and throws `Blocked` on deny or throttle.
- `failOpen(true)` applies only when the gateway cannot be reached; a policy answer is never overridden.
- `ControlPlane.fromEnv().outcome(...)` and `.hitl(...)` send outcome events and human-in-the-loop time
  with an API client key (`CT_API_URL`, `CT_API_KEY`).
- `Telemetry.agentRun(name, agentId, outcomeRef, fn)` wraps a run in a GenAI-convention span
  (needs `io.opentelemetry:opentelemetry-api`).

Model calls need no SDK: point your OpenAI or Anthropic client's base URL at the gateway and use the
`ak_` key as its API key (`onetrust-cli agents connect` writes these settings), or run the
transparent sidecar.

Build and test: `mvn -B test`.
