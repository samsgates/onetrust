"""OpenTelemetry helpers. Install with ``pip install controltower-sdk[otel]``.

Spans follow the OpenTelemetry GenAI semantic conventions; these helpers only add the two
attributes the control tower uses for attribution and value: the agent id and the outcome
reference that joins a run to the business record it produced.
"""
from __future__ import annotations

import os
from contextlib import contextmanager
from typing import Any, Iterator

_SLUG = os.environ.get("CT_BRAND_SLUG", "onetrust")
AGENT_ID_ATTR = f"{_SLUG}.agent.id"
OUTCOME_REF_ATTR = os.environ.get("CT_OUTCOME_REF_ATTRIBUTE", f"{_SLUG}.outcome.ref")


def configure(service_name: str, agent_id: str, endpoint: str | None = None, headers: dict[str, str] | None = None) -> Any:
    """Set up a tracer provider that exports OTLP/HTTP to the ingest service."""
    from opentelemetry import trace
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    ep = (endpoint or os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT", "http://localhost:4318")).rstrip("/")
    provider = TracerProvider(resource=Resource.create({"service.name": service_name, AGENT_ID_ATTR: agent_id, "gen_ai.agent.id": agent_id}))
    provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=f"{ep}/v1/traces", headers=headers or {})))
    trace.set_tracer_provider(provider)
    return provider


def set_outcome(ref: str) -> None:
    """Tag the current span with the outcome reference, e.g. the ticket number the run resolved."""
    from opentelemetry import trace
    trace.get_current_span().set_attribute(OUTCOME_REF_ATTR, ref)


@contextmanager
def agent_run(name: str, agent_id: str, *, outcome_ref: str | None = None, **attrs: Any) -> Iterator[Any]:
    """Root span for one agent run (``gen_ai.operation.name = invoke_agent``)."""
    from opentelemetry import trace
    tracer = trace.get_tracer("controltower")
    with tracer.start_as_current_span(f"invoke_agent {name}") as span:
        span.set_attribute("gen_ai.operation.name", "invoke_agent")
        span.set_attribute("gen_ai.agent.name", name)
        span.set_attribute("gen_ai.agent.id", agent_id)
        span.set_attribute(AGENT_ID_ATTR, agent_id)
        if outcome_ref:
            span.set_attribute(OUTCOME_REF_ATTR, outcome_ref)
        for k, v in attrs.items():
            span.set_attribute(k, v)
        yield span
