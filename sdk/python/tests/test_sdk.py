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
