from __future__ import annotations

import functools
import os
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable

import httpx


class Blocked(Exception):
    """The gateway denied the call. ``decision`` holds the full answer."""

    def __init__(self, decision: "Decision"):
        self.decision = decision
        super().__init__(f"{decision.decision}: {'; '.join(decision.reasons) or 'blocked by policy'}")


class ApprovalTimeout(Blocked):
    """Nobody approved the held call in time and the policy says deny on timeout."""


@dataclass
class Decision:
    decision_id: str
    decision: str
    reasons: list[str] = field(default_factory=list)
    target_model: str | None = None
    redacted_content: list[str] | None = None
    approval: dict[str, Any] | None = None
    retry_after_s: int | None = None
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def allowed(self) -> bool:
        return self.decision in ("allow", "redact", "transform", "route")

    @classmethod
    def from_json(cls, d: dict[str, Any]) -> "Decision":
        return cls(decision_id=d.get("decision_id", ""), decision=d.get("decision", "deny"), reasons=d.get("reasons") or [],
                   target_model=d.get("target_model"), redacted_content=d.get("redacted_content"), approval=d.get("approval"),
                   retry_after_s=d.get("retry_after_s"), raw=d)


class Gateway:
    """Runtime decision client.

    ``Gateway(url, agent_key)`` or set ``CT_GATEWAY_URL`` and ``CT_AGENT_KEY``. The key is the
    ``ak_…`` credential issued when the agent was registered; keep it in a secret store.
    ``fail_open`` only applies when the gateway cannot be reached; policy decisions are never
    overridden by the SDK.
    """

    def __init__(self, url: str | None = None, agent_key: str | None = None, *, timeout: float = 5.0,
                 fail_open: bool = False, client: httpx.Client | None = None):
        self.url = (url or os.environ.get("CT_GATEWAY_URL", "")).rstrip("/")
        self.agent_key = agent_key or os.environ.get("CT_AGENT_KEY", "")
        if not self.url or not self.agent_key:
            raise ValueError("gateway url and agent key are required (CT_GATEWAY_URL, CT_AGENT_KEY)")
        self.fail_open = fail_open
        self._http = client or httpx.Client(timeout=timeout)

    def _headers(self) -> dict[str, str]:
        return {"x-agent-key": self.agent_key, "content-type": "application/json"}

    def decide(self, phase: str, *, tool: str | None = None, operation: str | None = None, model: str | None = None,
               content: Iterable[str] | None = None, resource: dict[str, Any] | None = None, trace_id: str | None = None,
               context: dict[str, Any] | None = None) -> Decision:
        if phase not in ("model_call", "tool_call", "output"):
            raise ValueError("phase must be model_call, tool_call or output")
        body: dict[str, Any] = {"phase": phase, "action": {k: v for k, v in (("tool", tool), ("operation", operation)) if v}}
        if model:
            body["model"] = model
        if content is not None:
            body["content"] = list(content)
        if resource:
            body["resource"] = resource
        if trace_id:
            body["trace_id"] = trace_id
        if context:
            body["context"] = context
        try:
            r = self._http.post(f"{self.url}/v1/decide", json=body, headers=self._headers())
        except httpx.HTTPError:
            if self.fail_open:
                return Decision(decision_id="", decision="allow", reasons=["gateway unreachable; failing open by caller choice"])
            raise
        if r.status_code >= 500 and self.fail_open:
            return Decision(decision_id="", decision="allow", reasons=[f"gateway error {r.status_code}; failing open by caller choice"])
        r.raise_for_status()
        return Decision.from_json(r.json())

    def hold_status(self, request_id: str) -> dict[str, Any]:
        r = self._http.get(f"{self.url}/v1/holds/{request_id}", headers=self._headers())
        r.raise_for_status()
        return r.json()

    def wait_for_approval(self, d: Decision, *, poll_s: float = 3.0, max_wait_s: float | None = None) -> Decision:
        """Block until a person decides a held call. Returns an allow decision or raises."""
        if d.decision != "require_approval" or not d.approval or not d.approval.get("request_id"):
            return d
        limit = max_wait_s if max_wait_s is not None else float(d.approval.get("timeout_s") or 900)
        deadline = time.monotonic() + limit
        while time.monotonic() < deadline:
            st = self.hold_status(d.approval["request_id"]).get("status", "pending")
            if st == "approved":
                return Decision(decision_id=d.decision_id, decision="allow", reasons=["approved by a person"], approval={**d.approval, "status": st}, raw=d.raw)
            if st in ("rejected", "expired", "cancelled"):
                raise Blocked(Decision(decision_id=d.decision_id, decision="deny", reasons=[f"approval {st}"], approval={**d.approval, "status": st}, raw=d.raw))
            time.sleep(poll_s)
        if (d.approval.get("on_timeout") or "deny") == "allow":
            return Decision(decision_id=d.decision_id, decision="allow", reasons=["approval timed out; policy allows on timeout"], raw=d.raw)
        raise ApprovalTimeout(Decision(decision_id=d.decision_id, decision="deny", reasons=["approval timed out"], approval=d.approval, raw=d.raw))

    def check(self, phase: str, **kw: Any) -> Decision:
        """decide() plus enforcement: waits for approvals, raises Blocked on deny or throttle."""
        d = self.decide(phase, **kw)
        if d.decision == "require_approval":
            return self.wait_for_approval(d)
        if d.decision in ("deny", "throttle"):
            raise Blocked(d)
        return d

    def guard_tool(self, tool: str, *, operation: str | None = None, resource: Callable[..., dict[str, Any]] | None = None):
        """Decorator: govern a tool function. ``resource`` maps the call's arguments to resource attributes."""
        def wrap(fn: Callable[..., Any]) -> Callable[..., Any]:
            @functools.wraps(fn)
            def inner(*args: Any, **kwargs: Any) -> Any:
                self.check("tool_call", tool=tool, operation=operation, resource=resource(*args, **kwargs) if resource else None)
                return fn(*args, **kwargs)
            return inner
        return wrap

    def close(self) -> None:
        self._http.close()
