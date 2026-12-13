"""Intelligence service: duplicate detection, forecasts, anomaly detection and KPI
suggestions for the control plane. Internal only; authenticated with the shared
service token."""
from __future__ import annotations

from datetime import date
import hmac
import json
import logging
import os
import time

from fastapi import Depends, FastAPI, Header, HTTPException, Request, Response
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Histogram, generate_latest
from pydantic import BaseModel, Field, field_validator, model_validator

from . import models

MAX_BODY_BYTES = 16 * 1024 * 1024


def _secret(name: str) -> str:
    """NAME, or the contents of the file named by NAME_FILE (Docker and Kubernetes secrets)."""
    v = os.environ.get(name, "")
    if not v and os.environ.get(f"{name}_FILE"):
        with open(os.environ[f"{name}_FILE"], encoding="utf-8") as f:
            v = f.read().rstrip("\r\n")
    return v


TOKEN = _secret("INTERNAL_SERVICE_TOKEN")
if len(TOKEN) < 32:
    raise RuntimeError("INTERNAL_SERVICE_TOKEN must be set (at least 32 characters)")


class _JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        return json.dumps({
            "level": record.levelname,
            "service": "intelligence",
            "msg": record.getMessage(),
        })


_handler = logging.StreamHandler()
_handler.setFormatter(_JsonFormatter())
logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO").upper(), handlers=[_handler], force=True)
log = logging.getLogger("intelligence")

app = FastAPI(title="Intelligence service", version="1.0.0", docs_url=None, redoc_url=None, openapi_url=None)
REQS = Counter("intelligence_requests_total", "Requests by endpoint and status", ["endpoint", "status"])
LAT = Histogram("intelligence_request_seconds", "Request latency", ["endpoint"])


def auth(authorization: str = Header(default="")) -> None:
    parts = authorization.strip().split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        raise HTTPException(status_code=401, detail="unauthorized")
    token = parts[1].strip()
    if not hmac.compare_digest(token.encode(), TOKEN.encode()):
        raise HTTPException(status_code=401, detail="unauthorized")


@app.middleware("http")
async def request_guard_and_metrics(request: Request, call_next):
    cl = request.headers.get("content-length")
    if cl:
        try:
            if int(cl) > MAX_BODY_BYTES:
                return Response(content='{"detail":"request body too large"}', status_code=413, media_type="application/json")
        except ValueError:
            return Response(content='{"detail":"invalid content-length"}', status_code=400, media_type="application/json")
    start = time.perf_counter()
    response = await call_next(request)
    if request.url.path.startswith("/v1/"):
        route = request.scope.get("route")
        label = route.path if route is not None else "/v1/_unmatched"
        REQS.labels(label, str(response.status_code)).inc()
        LAT.labels(label).observe(time.perf_counter() - start)
    return response


class AgentIn(BaseModel):
    id: str = Field(max_length=256)
    name: str = Field(default="", max_length=512)
    purpose: str = Field(default="", max_length=4000)
    description: str = Field(default="", max_length=8000)
    tools: list[str] = Field(default_factory=list, max_length=200)


class DuplicatesIn(BaseModel):
    agents: list[AgentIn] = Field(max_length=5000)
    threshold: float = Field(default=0.9, ge=0.3, le=1.0, allow_inf_nan=False)


class Point(BaseModel):
    period: str = Field(pattern=r"^\d{4}-\d{2}(-\d{2})?$")
    value: float = Field(allow_inf_nan=False, ge=-1e15, le=1e15)

    @field_validator("period")
    @classmethod
    def _validate_period(cls, v: str) -> str:
        year = int(v[:4])
        month = int(v[5:7])
        if year < 1900 or year > 9900 or month < 1 or month > 12:
            raise ValueError("period year/month out of range")
        if len(v) == 10:
            date.fromisoformat(v)  # raises ValueError on invalid calendar dates like 2026-02-31
        return v


class ForecastIn(BaseModel):
    series: list[Point] = Field(max_length=1000)
    horizon: int = Field(default=3, ge=1, le=24)

    @model_validator(mode="after")
    def _consistent_granularity(self) -> "ForecastIn":
        if self.series:
            lens = {len(p.period) for p in self.series}
            if len(lens) > 1:
                raise ValueError("series cannot mix monthly (YYYY-MM) and daily (YYYY-MM-DD) periods")
        return self


class TPoint(BaseModel):
    t: str = Field(min_length=1, max_length=64)
    value: float = Field(allow_inf_nan=False, ge=-1e15, le=1e15)


class AnomaliesIn(BaseModel):
    series: list[TPoint] = Field(max_length=100000)
    sensitivity: float = Field(default=3.5, ge=1.0, le=20.0, allow_inf_nan=False)


class Template(BaseModel):
    id: str = Field(min_length=1, max_length=256)
    text: str = Field(max_length=4000)


class KpiIn(BaseModel):
    description: str = Field(max_length=10000)
    category: str = Field(default="", max_length=128)
    templates: list[Template] = Field(max_length=5000)


@app.get("/healthz")
def healthz():
    return {"status": "ok"}


@app.get("/metrics")
def metrics():
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)


@app.post("/v1/duplicates", dependencies=[Depends(auth)])
def duplicates(body: DuplicatesIn):
    return {"clusters": models.duplicate_clusters([a.model_dump() for a in body.agents], body.threshold)}


@app.post("/v1/forecast", dependencies=[Depends(auth)])
def forecast(body: ForecastIn):
    return models.forecast([p.model_dump() for p in body.series], body.horizon)


@app.post("/v1/anomalies", dependencies=[Depends(auth)])
def anomalies(body: AnomaliesIn):
    return {"anomalies": models.anomalies([p.model_dump() for p in body.series], body.sensitivity)}


@app.post("/v1/kpi-suggest", dependencies=[Depends(auth)])
def kpi_suggest(body: KpiIn):
    return {"suggestions": models.suggest_kpis(body.description, body.category, [t.model_dump() for t in body.templates])}
