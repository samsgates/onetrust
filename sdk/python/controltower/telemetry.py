"""OpenTelemetry helpers. Install with ``pip install controltower-sdk[otel]``.

Spans follow the OpenTelemetry GenAI semantic conventions; these helpers only add the two
attributes the control tower uses for attribution and value: the agent id and the outcome
reference that joins a run to the business record it produced.
"""
from __future__ import annotations

import os
from contextlib import contextmanager
from typing import Any, Iterator

_SLUG = (os.environ.get("CT_BRAND_SLUG", "onetrust") or "").strip() or "onetrust"
AGENT_ID_ATTR = f"{_SLUG}.agent.id"
PARENT_AGENT_ATTR = f"{_SLUG}.agent.parent.id"
OUTCOME_REF_ATTR = (os.environ.get("CT_OUTCOME_REF_ATTRIBUTE", f"{_SLUG}.outcome.ref") or "").strip() or f"{_SLUG}.outcome.ref"


def configure(service_name: str, agent_id: str, endpoint: str | None = None, headers: dict[str, str] | None = None) -> Any:
    """Set up a tracer provider that exports OTLP/HTTP to the ingest service."""
    from opentelemetry import trace
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    ep = (endpoint or os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT", "") or "http://localhost:4318").strip().rstrip("/")
    traces_url = ep if ep.endswith("/v1/traces") else f"{ep}/v1/traces"
    provider = TracerProvider(resource=Resource.create({"service.name": service_name, AGENT_ID_ATTR: agent_id, "gen_ai.agent.id": agent_id}))
    # Pass headers as None when omitted so OTLPSpanExporter honors OTEL_EXPORTER_OTLP_HEADERS.
    provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=traces_url, headers=headers)))
    trace.set_tracer_provider(provider)
    return provider


def set_outcome(ref: str) -> None:
    """Tag the current span with the outcome reference, e.g. the ticket number the run resolved."""
    from opentelemetry import trace
    trace.get_current_span().set_attribute(OUTCOME_REF_ATTR, ref)


@contextmanager
def agent_run(name: str, agent_id: str, *, outcome_ref: str | None = None, parent_agent_id: str | None = None, **attrs: Any) -> Iterator[Any]:
    """Root span for one agent run (``gen_ai.operation.name = invoke_agent``).

    Nest ``agent_run`` (or ``sub_agent_run``) spans for the sub-agents of a multi-agent
    system: every span below a sub-agent's span is attributed to that sub-agent, so its
    tokens and cost are reported separately from the orchestrator's.
    """
    from opentelemetry import trace
    tracer = trace.get_tracer("controltower")
    with tracer.start_as_current_span(f"invoke_agent {name}") as span:
        span.set_attribute("gen_ai.operation.name", "invoke_agent")
        span.set_attribute("gen_ai.agent.name", name)
        span.set_attribute("gen_ai.agent.id", agent_id)
        span.set_attribute(AGENT_ID_ATTR, agent_id)
        if parent_agent_id:
            span.set_attribute(PARENT_AGENT_ATTR, parent_agent_id)
        if outcome_ref:
            span.set_attribute(OUTCOME_REF_ATTR, outcome_ref)
        for k, v in attrs.items():
            span.set_attribute(k, v)
        yield span


@contextmanager
def sub_agent_run(name: str, agent_id: str, delegation: Any = None, *, parent_agent_id: str | None = None, **attrs: Any) -> Iterator[Any]:
    """Span for work an orchestrator delegated to a sub-agent.

    ``delegation`` is the ``DelegationContext`` from ``Gateway.delegate()``; its parent agent
    is recorded on the span, so the call graph links the two agents even when the
    orchestrator's own span is not exported.
    """
    parent = parent_agent_id or (getattr(delegation, "parent_agent", None) if delegation is not None else None)
    with agent_run(name, agent_id, parent_agent_id=parent, **attrs) as span:
        yield span
