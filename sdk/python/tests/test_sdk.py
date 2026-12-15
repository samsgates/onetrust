import httpx
import pytest

from controltower import Blocked, ControlPlane, Gateway


def gw(handler):
    return Gateway("https://gw.test", "ak_abc.secret", client=httpx.Client(transport=httpx.MockTransport(handler)))


def test_decide_sends_key_and_body():
    seen = {}
    def h(req: httpx.Request):
        seen["key"] = req.headers["x-agent-key"]
        seen["body"] = req.read()
        return httpx.Response(200, json={"decision_id": "d1", "decision": "allow", "reasons": []})
    d = gw(h).decide("tool_call", tool="crm.update", operation="write", resource={"priority": 1})
    assert d.allowed and seen["key"] == "ak_abc.secret"
    assert b'"tool":"crm.update"' in seen["body"].replace(b" ", b"")


def test_check_raises_on_deny():
    g = gw(lambda r: httpx.Response(200, json={"decision_id": "d", "decision": "deny", "reasons": ["external email"]}))
    with pytest.raises(Blocked) as e:
        g.check("tool_call", tool="email.send")
    assert "external email" in str(e.value)


def test_wait_for_approval_polls_until_approved():
    calls = {"n": 0}
    def h(req: httpx.Request):
        if req.url.path == "/v1/decide":
            return httpx.Response(200, json={"decision_id": "d", "decision": "require_approval", "approval": {"required": True, "request_id": "r1", "timeout_s": 5}})
        calls["n"] += 1
        return httpx.Response(200, json={"request_id": "r1", "status": "approved" if calls["n"] > 1 else "pending"})
    g = gw(h)
    d = g.wait_for_approval(g.decide("tool_call", tool="refund"), poll_s=0.01)
    assert d.decision == "allow" and calls["n"] == 2


def test_rejected_approval_blocks():
    def h(req):
        if req.url.path == "/v1/decide":
            return httpx.Response(200, json={"decision_id": "d", "decision": "require_approval", "approval": {"request_id": "r1"}})
        return httpx.Response(200, json={"request_id": "r1", "status": "rejected"})
    with pytest.raises(Blocked):
        gw(h).check("tool_call", tool="refund")


def test_fail_open_only_when_unreachable():
    def h(req):
        raise httpx.ConnectError("down")
    g = Gateway("https://gw.test", "ak_x.y", fail_open=True, client=httpx.Client(transport=httpx.MockTransport(h)))
    assert g.decide("model_call", model="gpt").allowed
    g2 = Gateway("https://gw.test", "ak_x.y", client=httpx.Client(transport=httpx.MockTransport(h)))
    with pytest.raises(httpx.ConnectError):
        g2.decide("model_call")


def test_guard_tool_decorator():
    g = gw(lambda r: httpx.Response(200, json={"decision_id": "d", "decision": "deny", "reasons": ["no"]}))
    @g.guard_tool("db.drop", operation="write")
    def drop():
        return "dropped"
    with pytest.raises(Blocked):
        drop()


def test_control_plane_batches_events():
    sizes = []
    def h(req):
        import json
        sizes.append(len(json.loads(req.read())["events"]))
        return httpx.Response(202, json={"accepted": sizes[-1]})
    cp = ControlPlane("https://api.test", "sk.c.s", client=httpx.Client(transport=httpx.MockTransport(h)))
    n = cp.send_events(({"system": "sn", "object": "incident", "record_id": str(i), "event_type": "resolved"} for i in range(7)), batch=3)
    assert n == 7 and sizes == [3, 3, 1]


def test_delegate_returns_context_and_sub_agent_sends_it():
    from controltower import DelegationContext
    seen = []

    def h(req: httpx.Request):
        import json
        body = json.loads(req.read() or b"{}")
        seen.append((req.headers.get("x-agent-key"), req.headers.get("x-agent-parent"), req.headers.get("x-agent-delegation-chain"), body))
        if body.get("phase") == "delegate":
            return httpx.Response(200, json={"decision_id": "d1", "decision": "allow", "reasons": [], "delegation": {
                "parent_agent": "orch-id", "root_agent": "orch-id", "target_agent": "writer-id", "depth": 1, "declared": True,
                "headers": {"x-agent-parent": "orch-id", "x-agent-root": "orch-id", "x-agent-delegation-depth": "1", "x-agent-delegation-chain": "orch-id"}}})
        return httpx.Response(200, json={"decision_id": "d2", "decision": "allow", "reasons": []})

    orch = gw(h)
    ctx = orch.delegate("report-writer", trace_id="t1")
    assert ctx == DelegationContext(parent_agent="orch-id", root_agent="orch-id", depth=1, chain=("orch-id",))
    assert seen[0][3]["phase"] == "delegate" and seen[0][3]["target_agent"] == "report-writer"
    writer = orch.for_sub_agent("ak_writer.secret", ctx)
    writer.check("model_call", model="gpt-4.1")
    assert seen[1][:3] == ("ak_writer.secret", "orch-id", "orch-id")
    assert writer.proxy_headers()["x-agent-root"] == "orch-id" and "content-type" not in writer.proxy_headers()


def test_delegate_raises_when_refused():
    g = gw(lambda r: httpx.Response(200, json={"decision_id": "d", "decision": "deny", "reasons": ["not a registered sub-agent"]}))
    with pytest.raises(Blocked) as e:
        g.delegate("stranger")
    assert "registered sub-agent" in str(e.value)


def test_delegation_context_from_incoming_headers():
    from controltower import DelegationContext
    ctx = DelegationContext.from_headers({"X-Agent-Delegation-Chain": "root, mid", "X-Agent-Root": "root"})
    assert ctx == DelegationContext(parent_agent="mid", root_agent="root", depth=2, chain=("root", "mid"))
    assert DelegationContext.from_headers({"content-type": "x"}) is None
    assert ctx.headers()["x-agent-delegation-chain"] == "root,mid"


def test_check_mcp_tool_sends_server_and_blocks():
    seen = {}
    def h(req: httpx.Request):
        import json
        seen["body"] = json.loads(req.read())
        return httpx.Response(200, json={"decision_id": "d", "decision": "deny", "reasons": ["MCP server not registered"]})
    g = gw(h)
    assert g.mcp_url("github tools") == "https://gw.test/mcp/github%20tools"
    with pytest.raises(Blocked):
        g.check_mcp_tool("github", "create_issue", arguments={"repo": "a/b"}, operation="write")
    assert seen["body"]["mcp_server"] == "github"
    assert seen["body"]["action"] == {"tool": "github.create_issue", "operation": "write"}
    assert seen["body"]["resource"] == {"repo": "a/b"}


def test_guard_mcp_tool_and_control_plane_registry():
    g = gw(lambda r: httpx.Response(200, json={"decision_id": "d", "decision": "allow", "reasons": []}))

    @g.guard_mcp_tool("github", "search")
    def search(q: str) -> int:
        return len(q)
    assert search(q="abc") == 3

    seen = []
    def h(req: httpx.Request):
        import json
        seen.append((req.method, req.url.path, json.loads(req.read() or b"null")))
        return httpx.Response(201, json={"server_id": "s1", "slug": "github"})
    cp = ControlPlane("https://cp.test", "tok", client=httpx.Client(transport=httpx.MockTransport(h)))
    cp.register_mcp_server(name="GitHub", endpoint_url="https://mcp.example/github", tools=["search", {"name": "create_issue", "operation": "write"}], submit=True, owner_id="o1")
    m, path, body = seen[0]
    assert (m, path) == ("POST", "/v1/mcp-servers")
    assert body["tools"] == [{"name": "search"}, {"name": "create_issue", "operation": "write"}] and body["submit"] is True


def test_feedback_sends_thumbs_and_needs_a_target():
    import json
    seen = []
    def h(req):
        seen.append((req.url.path, json.loads(req.read())))
        return httpx.Response(201, json={"annotation_id": "a1", "name": "user_feedback", "label": "thumbs_down", "score": 0})
    cp = ControlPlane("https://api.test", "sk.c.s", client=httpx.Client(transport=httpx.MockTransport(h)))
    r = cp.feedback(trace_id="ab" * 16, positive=False, comment="wrong account", user_id="u-1")
    assert r["score"] == 0
    assert seen[0] == ("/v1/feedback", {"name": "user_feedback", "trace_id": "ab" * 16, "label": "thumbs_down", "comment": "wrong account", "user_id": "u-1"})
    cp.feedback(session_id="conv-1", score=0.8, name="helpfulness")
    assert seen[1][1] == {"name": "helpfulness", "session_id": "conv-1", "score": 0.8}
    with pytest.raises(ValueError):
        cp.feedback(positive=True)


def test_run_experiment_runs_the_task_and_submits_outputs_in_batches():
    import json
    seen = []
    def h(req):
        body = json.loads(req.read()) if req.content else None
        seen.append((req.url.path, body))
        if req.url.path.endswith("/experiments"):
            return httpx.Response(201, json={"experiment_id": "x1", "examples": [
                {"example_id": f"e{i}", "input": f"q{i}", "expected_output": "ok", "metadata": {}} for i in range(3)]})
        if req.url.path.endswith("/results"):
            return httpx.Response(200, json={"recorded": len(body["results"]), "passed": 0, "results": []})
        return httpx.Response(200, json={"experiment_id": "x1", "status": "completed", "passed": True, "summary": {"pass_rate": 1}})
    cp = ControlPlane("https://api.test", "sk.c.s", client=httpx.Client(transport=httpx.MockTransport(h)))

    def task(ex):
        if ex["input"] == "q1":
            raise RuntimeError("model timeout")
        return {"answer": "ok"} if ex["input"] == "q2" else "ok"

    done = cp.run_experiment("vpn regression", task, name="v2", evaluators=["contains_expected", {"evaluator": "pii"}],
                             agent_id="a1", batch=2)
    assert done["passed"] is True
    assert seen[0][0] == "/v1/datasets/vpn regression/experiments"
    assert seen[0][1]["evaluators"] == [{"template": "contains_expected"}, {"evaluator": "pii"}]
    assert seen[0][1]["agent_id"] == "a1" and seen[0][1]["source"] == "sdk"
    batches = [b["results"] for p, b in seen if p.endswith("/results")]
    assert [len(b) for b in batches] == [2, 1]
    assert batches[0][0]["output"] == "ok"
    assert batches[0][1]["error"] == "RuntimeError: model timeout"
    assert batches[1][0]["output"] == '{"answer": "ok"}'
    assert seen[-1][0] == "/v1/dataset-experiments/x1/complete"
