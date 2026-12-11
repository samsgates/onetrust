# controltower-sdk (Python)

```python
from controltower import Gateway, Blocked
gw = Gateway()  # CT_GATEWAY_URL, CT_AGENT_KEY

@gw.guard_tool("servicenow.update_incident", operation="write", resource=lambda inc, **_: {"priority": inc["priority"]})
def update_incident(inc, **fields): ...

d = gw.check("model_call", model="gpt-4.1", content=[prompt])   # waits for approval, raises Blocked on deny
prompt = (d.redacted_content or [prompt])[0]
```

Outcome events and people-in-the-loop time: `ControlPlane().outcome(...)`, `ControlPlane().hitl(...)`.
Telemetry: `pip install controltower-sdk[otel]`, then `controltower.telemetry.configure(...)` and `agent_run(...)`.
