from __future__ import annotations

import functools
import os
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable, Mapping
from urllib.parse import quote

import httpx

# Multi-agent systems: headers that say which agent delegated the work (see DelegationContext).
HEADER_PARENT = "x-agent-parent"
HEADER_ROOT = "x-agent-root"
HEADER_DEPTH = "x-agent-delegation-depth"
HEADER_CHAIN = "x-agent-delegation-chain"


@dataclass(frozen=True)
class DelegationContext:
    """Who delegated the current work to this agent.

    An orchestrator gets one for each sub-agent from ``Gateway.delegate()``; a sub-agent
    service reads it from the incoming request with ``DelegationContext.from_headers()`` and
    passes it on (``Gateway(..., delegation=ctx)``), so its model and tool calls are checked
    against the orchestrator's delegation limits and billed to the orchestrator.
    """

    parent_agent: str
    root_agent: str | None = None
    depth: int = 1
    chain: tuple[str, ...] = ()

    def headers(self) -> dict[str, str]:
        h = {HEADER_PARENT: self.parent_agent, HEADER_DEPTH: str(self.depth)}
        if self.root_agent:
            h[HEADER_ROOT] = self.root_agent
        if self.chain:
            h[HEADER_CHAIN] = ",".join(self.chain)
        return h

    @classmethod
    def from_headers(cls, headers: Mapping[str, str]) -> "DelegationContext | None":
        """Read the delegation headers of an incoming request (any case); None when absent."""
        h = {k.lower(): v for k, v in headers.items()}
        chain = tuple(c.strip() for c in h.get(HEADER_CHAIN, "").split(",") if c.strip())
        parent = h.get(HEADER_PARENT, "").strip() or (chain[-1] if chain else "")
        if not parent:
            return None
        try:
            depth = int(h.get(HEADER_DEPTH, "") or 0)
        except ValueError:
            depth = 0
        return cls(parent_agent=parent, root_agent=h.get(HEADER_ROOT) or None, depth=depth or max(len(chain), 1), chain=chain)

    def to_json(self) -> dict[str, Any]:
        d: dict[str, Any] = {"parent_agent": self.parent_agent, "depth": self.depth}
        if self.root_agent:
            d["root_agent"] = self.root_agent
        if self.chain:
            d["chain"] = list(self.chain)
        return d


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
    delegation: dict[str, Any] | None = None
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def allowed(self) -> bool:
        return self.decision in ("allow", "redact", "transform", "route")

    @classmethod
    def from_json(cls, d: dict[str, Any]) -> "Decision":
        return cls(decision_id=d.get("decision_id", ""), decision=d.get("decision", "deny"), reasons=d.get("reasons") or [],
                   target_model=d.get("target_model"), redacted_content=d.get("redacted_content"), approval=d.get("approval"),
                   retry_after_s=d.get("retry_after_s"), delegation=d.get("delegation"), raw=d)

    def sub_agent_context(self) -> DelegationContext | None:
        """For an allowed ``delegate`` decision: the context to hand to the sub-agent."""
        h = (self.delegation or {}).get("headers")
        return DelegationContext.from_headers(h) if h else None


class Gateway:
    """Runtime decision client.

    ``Gateway(url, agent_key)`` or set ``CT_GATEWAY_URL`` and ``CT_AGENT_KEY``. The key is the
    ``ak_…`` credential issued when the agent was registered; keep it in a secret store.
    ``fail_open`` only applies when the gateway cannot be reached; policy decisions are never
    overridden by the SDK.
    """

    def __init__(self, url: str | None = None, agent_key: str | None = None, *, timeout: float = 5.0,
                 fail_open: bool = False, client: httpx.Client | None = None, delegation: DelegationContext | None = None):
        self.url = (url or os.environ.get("CT_GATEWAY_URL", "")).rstrip("/")
        self.agent_key = agent_key or os.environ.get("CT_AGENT_KEY", "")
        if not self.url or not self.agent_key:
            raise ValueError("gateway url and agent key are required (CT_GATEWAY_URL, CT_AGENT_KEY)")
        self.fail_open = fail_open
        self.timeout = timeout
        self.delegation = delegation
        self._http = client or httpx.Client(timeout=timeout)

    def _headers(self) -> dict[str, str]:
        h = {"x-agent-key": self.agent_key, "content-type": "application/json"}
        if self.delegation:
            h.update(self.delegation.headers())
        return h

    def proxy_headers(self) -> dict[str, str]:
        """Headers for model or MCP calls through the gateway proxy (agent key plus delegation)."""
        h = self._headers()
        h.pop("content-type", None)
        return h

    def mcp_url(self, server: str) -> str:
        """The governed URL of a registered MCP server. Point the agent's MCP client here
        (streamable HTTP) with ``proxy_headers()``; the gateway lets through approved servers and
        tools only."""
        return f"{self.url}/mcp/{quote(server, safe='')}"

    def for_sub_agent(self, agent_key: str, delegation: DelegationContext) -> "Gateway":
        """A client for a sub-agent that runs in this process (an in-process harness), sharing
        the HTTP connection pool. Use the context ``delegate()`` returned for that sub-agent."""
        return Gateway(self.url, agent_key, timeout=self.timeout, fail_open=self.fail_open, client=self._http, delegation=delegation)

    def decide(self, phase: str, *, tool: str | None = None, operation: str | None = None, model: str | None = None,
               content: Iterable[str] | None = None, resource: dict[str, Any] | None = None, trace_id: str | None = None,
               context: dict[str, Any] | None = None, target_agent: str | None = None, mcp_server: str | None = None) -> Decision:
        if phase not in ("model_call", "tool_call", "output", "delegate"):
            raise ValueError("phase must be model_call, tool_call, output or delegate")
        if phase == "delegate" and not target_agent:
            raise ValueError("phase delegate needs target_agent")
        body: dict[str, Any] = {"phase": phase, "action": {k: v for k, v in (("tool", tool), ("operation", operation)) if v}}
        if target_agent:
            body["target_agent"] = target_agent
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
        if mcp_server:
            body["mcp_server"] = mcp_server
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

    def delegate(self, target_agent: str, *, trace_id: str | None = None, wait: bool = True) -> DelegationContext:
        """Ask before handing work to a sub-agent (id or slug).

        Raises ``Blocked`` when the gateway refuses (not a registered member, too deep, too
        many sub-agents in this run, a loop, or a policy), waits for a person when the
        delegation needs approval, and returns the context to pass to the sub-agent.
        """
        d = self.decide("delegate", target_agent=target_agent, trace_id=trace_id)
        if d.decision == "require_approval" and wait:
            d = self.wait_for_approval(d)
        elif d.decision in ("deny", "throttle", "require_approval"):
            raise Blocked(d)
        ctx = d.sub_agent_context()
        if ctx is None:
            raise Blocked(Decision(decision_id=d.decision_id, decision="deny", reasons=["gateway returned no delegation context"], raw=d.raw))
        return ctx

    def check_mcp_tool(self, server: str, tool: str, *, arguments: dict[str, Any] | None = None, operation: str | None = None,
                       trace_id: str | None = None) -> Decision:
        """Check one MCP tool call when the agent talks to the server directly: the registry
        (server and tool approved, read-only when restricted), the agent's tool permissions and
        policies. Raises ``Blocked`` when refused; waits when a person must approve."""
        return self.check("tool_call", tool=f"{server}.{tool}", mcp_server=server, operation=operation, resource=arguments, trace_id=trace_id)

    def guard_mcp_tool(self, server: str, tool: str, *, operation: str | None = None):
        """Decorator: govern a function that calls one MCP tool with keyword arguments."""
        def wrap(fn: Callable[..., Any]) -> Callable[..., Any]:
            @functools.wraps(fn)
            def inner(**kwargs: Any) -> Any:
                self.check_mcp_tool(server, tool, arguments=kwargs, operation=operation)
                return fn(**kwargs)
            return inner
        return wrap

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
