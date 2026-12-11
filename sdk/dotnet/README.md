# ControlTower.Sdk (.NET 8)

```csharp
var gw = new Gateway();   // CT_GATEWAY_URL, CT_AGENT_KEY
await gw.CheckAsync(DecideRequest.ModelCall("gpt-4.1", prompt));
var update = gw.GuardTool<Incident, string>("servicenow.update_incident", DoUpdateAsync, "write",
    inc => new Dictionary<string, object?> { ["priority"] = inc.Priority });
```

- `DecideAsync` asks, `CheckAsync` enforces: it waits for approval holds and throws `BlockedException`
  on deny or throttle.
- `FailOpen = true` applies only when the gateway cannot be reached; a policy answer is never overridden.
- `ControlPlane` sends outcome events and human-in-the-loop time with an API client key
  (`CT_API_URL`, `CT_API_KEY`).
- `Telemetry.AgentRunAsync` starts a GenAI-convention `Activity` on the `ControlTower` source; add
  `.AddSource("ControlTower")` to your OpenTelemetry tracer provider to export it.

Model calls need no SDK: point the OpenAI or Anthropic client's endpoint at the gateway with the `ak_`
key, or run the transparent sidecar.

Build and test: `dotnet test tests/ControlTower.Sdk.Tests`.
