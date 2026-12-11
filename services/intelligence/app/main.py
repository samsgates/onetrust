"""Intelligence service: duplicate detection, forecasts, anomaly detection and KPI
suggestions for the control plane. Internal only; authenticated with the shared
service token."""
from __future__ import annotations

import hmac
import logging
import os
import time

from fastapi import Depends, FastAPI, Header, HTTPException, Request, Response
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Histogram, generate_latest
from pydantic import BaseModel, Field

from . import models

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

logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO").upper(), format='{"level":"%(levelname)s","service":"intelligence","msg":"%(message)s"}')
log = logging.getLogger("intelligence")

app = FastAPI(title="Intelligence service", version="1.0.0", docs_url=None, redoc_url=None, openapi_url="/openapi.json")
REQS = Counter("intelligence_requests_total", "Requests by endpoint and status", ["endpoint", "status"])
LAT = Histogram("intelligence_request_seconds", "Request latency", ["endpoint"])


def auth(authorization: str = Header(default="")) -> None:
    token = authorization.removeprefix("Bearer ").strip()
    if not hmac.compare_digest(token.encode(), TOKEN.encode()):
        raise HTTPException(status_code=401, detail="unauthorized")


@app.middleware("http")
async def metrics_mw(request: Request, call_next):
    start = time.perf_counter()
    response = await call_next(request)
    if request.url.path.startswith("/v1/"):
        REQS.labels(request.url.path, str(response.status_code)).inc()
        LAT.labels(request.url.path).observe(time.perf_counter() - start)
    return response


class AgentIn(BaseModel):
    id: str
    name: str = ""
    purpose: str = ""
    description: str = ""
    tools: list[str] = Field(default_factory=list)


class DuplicatesIn(BaseModel):
    agents: list[AgentIn] = Field(max_length=20000)
    threshold: float = Field(default=0.9, ge=0.3, le=1.0)


class Point(BaseModel):
    period: str = Field(pattern=r"^\d{4}-\d{2}(-\d{2})?$")
    value: float


class ForecastIn(BaseModel):
    series: list[Point] = Field(max_length=1000)
    horizon: int = Field(default=3, ge=1, le=24)


class TPoint(BaseModel):
    t: str
    value: float


class AnomaliesIn(BaseModel):
    series: list[TPoint] = Field(max_length=100000)
    sensitivity: float = Field(default=3.5, ge=1.0, le=20.0)


class Template(BaseModel):
    id: str
    text: str


class KpiIn(BaseModel):
    description: str = Field(max_length=10000)
    category: str = ""
    templates: list[Template] = Field(max_length=5000)


@app.get("/healthz")
def healthz():
    return {"status": "ok"}


@app.get("/metrics")
def metrics():
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)


@app.post("/v1/duplicates", dependencies=[Depends(auth)])
def duplicates(body: DuplicatesIn):
    if len(body.agents) > 5000:
        # Pairwise similarity is quadratic; above this size the control plane sends one business unit or platform at a time.
        raise HTTPException(status_code=413, detail="send at most 5000 agents per call")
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
