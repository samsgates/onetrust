from __future__ import annotations

from datetime import datetime, timezone
import json
import os
import re
import time
from typing import Any, Callable, Iterable
from urllib.parse import quote
import uuid

import httpx

_JSON_CT = re.compile(r"^application/(?:[a-z0-9.+-]+\+)?json\b", re.IGNORECASE)


def _iso(ts: datetime | str | None) -> str:
    if ts is None:
        ts = datetime.now(timezone.utc)
    if isinstance(ts, str):
        return ts
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    return ts.isoformat()


class ControlPlane:
    """Control-plane API client for systems of record.

    Authenticate with an API client key (``sk.<client_id>.<secret>``) created under Admin, API clients,
    with the role that holds ``events:ingest``. Set ``CT_API_URL`` and ``CT_API_KEY`` or pass them in.
    """

    def __init__(self, url: str | None = None, api_key: str | None = None, *, timeout: float = 30.0, client: httpx.Client | None = None):
        self.url = (url or os.environ.get("CT_API_URL", "")).strip().rstrip("/")
        self.api_key = (api_key or os.environ.get("CT_API_KEY", "")).strip()
        if not self.url or not self.api_key:
            raise ValueError("api url and key are required (CT_API_URL, CT_API_KEY)")
        self._owns_http = client is None
        self._http = client or httpx.Client(timeout=timeout)

    def __enter__(self) -> "ControlPlane":
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()

    def _req(self, method: str, path: str, **kw: Any) -> Any:
        headers = dict(kw.pop("headers", None) or {})
        headers.setdefault("authorization", f"Bearer {self.api_key}")
        if method.upper() == "POST" and not any(k.lower() == "idempotency-key" for k in headers):
            headers["idempotency-key"] = str(uuid.uuid4())
        r = self._http.request(method, f"{self.url}{path}", headers=headers, **kw)
        if r.status_code >= 400:
            try:
                detail = r.json()
            except ValueError:
                detail = r.text
            raise httpx.HTTPStatusError(f"{r.status_code} {detail}", request=r.request, response=r)
        ct = r.headers.get("content-type", "")
        is_json = bool(_JSON_CT.match(ct)) and not re.search(r"ndjson|jsonl|json-seq", ct, re.IGNORECASE)
        if not r.content:
            return None
        if is_json:
            return r.json()
        if re.search(r"text/html", ct, re.IGNORECASE) or (ct and not re.search(r"ndjson|jsonl|json-seq|text/csv|text/plain", ct, re.IGNORECASE)):
            raise ValueError(f"Expected JSON response from {method} {path}, got {ct}")
        return r.text

    def send_events(self, events: Iterable[dict[str, Any]], *, batch: int = 5000) -> int:
        """Send business events (outcome evidence). Each needs system, object, record_id, event_type and ts."""
        if not isinstance(batch, int) or batch < 1 or batch > 10000:
            raise ValueError("batch must be an integer between 1 and 10000")
        sent, buf = 0, []
        for e in events:
            buf.append({**e, "ts": _iso(e.get("ts"))})
            if len(buf) >= batch:
                self._req("POST", "/v1/events", json={"events": buf})
                sent += len(buf)
                buf = []
        if buf:
            self._req("POST", "/v1/events", json={"events": buf})
            sent += len(buf)
        return sent

    def outcome(self, *, system: str, object: str, record_id: str, event_type: str, outcome_ref: str | None = None,
                agent_id: str | None = None, fields: dict[str, Any] | None = None, ts: datetime | str | None = None) -> None:
        e: dict[str, Any] = {"system": system, "object": object, "record_id": record_id, "event_type": event_type, "ts": _iso(ts), "fields": fields or {}}
        if outcome_ref:
            e["outcome_ref"] = outcome_ref
        if agent_id:
            e["agent_id"] = agent_id
        self.send_events([e])

    def hitl(self, *, person_id: str, agent_id: str, kind: str, minutes: float, occurred_at: datetime | str | None = None,
             run_id: str | None = None, rate_key: str | None = None, external_id: str | None = None, source: str = "api") -> None:
        rec = {"person_id": person_id, "agent_id": agent_id, "kind": kind, "minutes": minutes, "occurred_at": _iso(occurred_at), "source": source}
        for k, v in (("run_id", run_id), ("rate_key", rate_key), ("external_id", external_id)):
            if v:
                rec[k] = v
        self._req("POST", "/v1/hitl-records", json={"records": [rec]})

    def feedback(self, *, trace_id: str | None = None, span_id: str | None = None, session_id: str | None = None,
                 positive: bool | None = None, label: str | None = None, score: float | None = None, comment: str | None = None,
                 user_id: str | None = None, agent_id: str | None = None, name: str = "user_feedback",
                 metadata: dict[str, Any] | None = None) -> dict[str, Any]:
        """Record end-user feedback (thumbs up or down, a label or a score) on a trace, span or session.

        ``positive=True`` sends ``thumbs_up`` and ``False`` sends ``thumbs_down``. With ``user_id`` a user's later
        vote on the same target replaces their earlier one. The trace id is the OpenTelemetry trace id (32 hex
        characters) of the agent run, e.g. ``format(span.get_span_context().trace_id, "032x")``.
        """
        if not (trace_id or session_id):
            raise ValueError("trace_id or session_id is required")
        if positive is not None:
            label = "thumbs_up" if positive else "thumbs_down"
        body: dict[str, Any] = {"name": name}
        for k, v in (("trace_id", trace_id), ("span_id", span_id), ("session_id", session_id), ("label", label), ("score", score),
                     ("comment", comment), ("user_id", user_id), ("agent_id", agent_id), ("metadata", metadata)):
            if v is not None:
                body[k] = v
        return self._req("POST", "/v1/feedback", json=body)

    # ---- Datasets and experiments ----

    def create_dataset(self, name: str, examples: Iterable[dict[str, Any]] = (), *, description: str = "",
                       agent_id: str | None = None) -> dict[str, Any]:
        """Create a dataset. Each example has ``input`` and optional ``expected_output`` and ``metadata``."""
        return self._req("POST", "/v1/datasets", json={"name": name, "description": description, "agent_id": agent_id,
                                                         "examples": list(examples)})

    def add_examples(self, dataset: str, examples: Iterable[dict[str, Any]]) -> dict[str, Any]:
        """Add examples to a dataset (by id or name). Each call makes a new dataset version."""
        return self._req("POST", f"/v1/datasets/{quote(dataset, safe='')}/examples", json={"examples": list(examples)})

    def run_experiment(self, dataset: str, task: Callable[[dict[str, Any]], Any], *, name: str,
                       evaluators: Iterable[dict[str, Any] | str] = ("contains_expected",), agent_id: str | None = None,
                       agent_version: int | None = None, required_pass_rate: float = 0.8,
                       baseline_experiment_id: str | None = None, source: str = "sdk",
                       metadata: dict[str, Any] | None = None, batch: int = 100) -> dict[str, Any]:
        """Run ``task`` over every example of a dataset and let the control plane score the outputs.

        ``task`` gets the example (``input``, ``expected_output``, ``metadata``) and returns the agent's output as
        text (anything else is sent as JSON). An exception is recorded as a failed example. ``evaluators`` are
        built-in template names, saved evaluator names (``{"evaluator": "pii"}``) or full specs. Returns the
        completed experiment, whose ``passed`` says whether it met ``required_pass_rate``; a passing experiment for
        the agent's current version on its regression dataset satisfies the quality gate.
        """
        specs = [{"template": e} if isinstance(e, str) else e for e in evaluators]
        body: dict[str, Any] = {"name": name, "evaluators": specs, "required_pass_rate": required_pass_rate, "source": source,
                                "metadata": metadata or {}}
        for k, v in (("agent_id", agent_id), ("agent_version", agent_version), ("baseline_experiment_id", baseline_experiment_id)):
            if v is not None:
                body[k] = v
        x = self._req("POST", f"/v1/datasets/{quote(dataset, safe='')}/experiments", json=body)
        pending: list[dict[str, Any]] = []

        def flush() -> None:
            if pending:
                self._req("POST", f"/v1/dataset-experiments/{x['experiment_id']}/results", json={"results": pending[:]})
                pending.clear()

        for ex in x["examples"]:
            started = time.monotonic()
            r: dict[str, Any] = {"example_id": ex["example_id"]}
            try:
                out = task(ex)
                r["output"] = out if isinstance(out, str) or out is None else json.dumps(out)
            except Exception as e:  # noqa: BLE001 - a failing example is a result, not a crash
                r["error"] = f"{type(e).__name__}: {e}"[:4000]
            r["latency_ms"] = int((time.monotonic() - started) * 1000)
            pending.append(r)
            if len(pending) >= min(max(1, batch), 500):
                flush()
        flush()
        return self._req("POST", f"/v1/dataset-experiments/{x['experiment_id']}/complete")

    def quality_gate(self, agent_id: str) -> dict[str, Any]:
        """Whether an agent's current version has passed the quality gate."""
        return self._req("GET", f"/v1/agents/{agent_id}/quality-gate")

    def agents(self, q: str | None = None, *, limit: int | None = None) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        page_size = min(max(1, limit or 500), 500)
        cursor: str | None = None
        for _ in range(50):
            params: dict[str, Any] = {"limit": page_size}
            if q:
                params["q"] = q
            if cursor:
                params["cursor"] = cursor
            r = self._req("GET", "/v1/agents", params=params)
            page = r.get("items") or []
            items.extend(page)
            cursor = r.get("next_cursor")
            if not cursor or not page or (limit is not None and len(items) >= limit):
                break
        return items[:limit] if limit is not None else items

    # ---- MCP server registry ----

    def mcp_servers(self, status: str | None = None) -> list[dict[str, Any]]:
        """Registered MCP servers, optionally filtered by status."""
        return self._req("GET", "/v1/mcp-servers", params={"status": status} if status else None)["items"]

    def register_mcp_server(self, *, name: str, tools: Iterable[dict[str, Any] | str] = (), submit: bool = False, note: str | None = None,
                            **fields: Any) -> dict[str, Any]:
        """Register an MCP server with its tool catalogue (names or dicts). ``submit=True`` sends
        it for approval at once, which needs ``owner_id``."""
        body: dict[str, Any] = {"name": name, **fields, "tools": [t if isinstance(t, dict) else {"name": t} for t in tools]}
        if submit:
            body["submit"] = True
        if note:
            body["note"] = note
        return self._req("POST", "/v1/mcp-servers", json=body)

    def submit_mcp_server(self, server: str, *, tools: Iterable[str] | None = None, note: str | None = None) -> dict[str, Any]:
        """Submit a server for approval; the tools named (default: all not blocked) are approved with it."""
        body: dict[str, Any] = {}
        if tools is not None:
            body["tools"] = list(tools)
        if note:
            body["note"] = note
        return self._req("POST", f"/v1/mcp-servers/{quote(server, safe='')}/submit", json=body)

    def mcp_usage(self, server: str, hours: int = 168) -> dict[str, Any]:
        """Calls, blocks, errors, latency and cost per tool and agent for one server."""
        return self._req("GET", f"/v1/mcp-servers/{quote(server, safe='')}/usage", params={"hours": hours})

    def close(self) -> None:
        if self._owns_http:
            self._http.close()
