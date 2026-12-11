from __future__ import annotations

import os
from datetime import datetime, timezone
from typing import Any, Iterable

import httpx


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
        self.url = (url or os.environ.get("CT_API_URL", "")).rstrip("/")
        self.api_key = api_key or os.environ.get("CT_API_KEY", "")
        if not self.url or not self.api_key:
            raise ValueError("api url and key are required (CT_API_URL, CT_API_KEY)")
        self._http = client or httpx.Client(timeout=timeout, headers={"authorization": f"Bearer {self.api_key}"})

    def _req(self, method: str, path: str, **kw: Any) -> Any:
        r = self._http.request(method, f"{self.url}{path}", **kw)
        if r.status_code >= 400:
            try:
                detail = r.json()
            except ValueError:
                detail = r.text
            raise httpx.HTTPStatusError(f"{r.status_code} {detail}", request=r.request, response=r)
        return r.json() if r.content and "json" in r.headers.get("content-type", "") else None

    def send_events(self, events: Iterable[dict[str, Any]], *, batch: int = 5000) -> int:
        """Send business events (outcome evidence). Each needs system, object, record_id, event_type and ts."""
        sent, buf = 0, []
        for e in events:
            buf.append({**e, "ts": _iso(e.get("ts"))})
            if len(buf) >= batch:
                self._req("POST", "/v1/events", json={"events": buf}); sent += len(buf); buf = []
        if buf:
            self._req("POST", "/v1/events", json={"events": buf}); sent += len(buf)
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

    def agents(self, q: str | None = None) -> list[dict[str, Any]]:
        return self._req("GET", "/v1/agents", params={"q": q} if q else None)["items"]

    def close(self) -> None:
        self._http.close()
