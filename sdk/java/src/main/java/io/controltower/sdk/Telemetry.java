package io.controltower.sdk;

import io.opentelemetry.api.GlobalOpenTelemetry;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.api.trace.Tracer;
import io.opentelemetry.context.Scope;
import java.util.concurrent.Callable;

/**
 * OpenTelemetry helpers that follow the GenAI semantic conventions and tag spans with the agent id
 * and the outcome reference. Needs io.opentelemetry:opentelemetry-api on the class path.
 * Attribute names come from CT_BRAND_SLUG and CT_OUTCOME_REF_ATTRIBUTE so a rename needs no code change.
 */
public final class Telemetry {
    private Telemetry() {}

    private static String nonBlank(String value, String fallback) {
        return value != null && !value.isBlank() ? value.trim() : fallback;
    }

    static final String SLUG = nonBlank(System.getenv("CT_BRAND_SLUG"), "onetrust");
    public static final String AGENT_ID_ATTR = SLUG + ".agent.id";
    public static final String PARENT_AGENT_ATTR = SLUG + ".agent.parent.id";
    public static final String OUTCOME_REF_ATTR = nonBlank(System.getenv("CT_OUTCOME_REF_ATTRIBUTE"), SLUG + ".outcome.ref");

    /** Runs fn inside a root span for one agent run. */
    public static <T> T agentRun(String name, String agentId, String outcomeRef, Callable<T> fn) throws Exception {
        return agentRun(name, agentId, outcomeRef, null, fn);
    }

    /** Runs fn inside a span for a sub-agent run delegated by {@code parentAgentId}. */
    public static <T> T subAgentRun(String name, String agentId, Delegation delegation, Callable<T> fn) throws Exception {
        return agentRun(name, agentId, null, delegation != null ? delegation.parentAgent : null, fn);
    }

    /** Runs fn inside an agent run span, optionally tagging its delegating parent agent. */
    public static <T> T agentRun(String name, String agentId, String outcomeRef, String parentAgentId, Callable<T> fn) throws Exception {
        Tracer tracer = GlobalOpenTelemetry.getTracer("controltower");
        Span span = tracer.spanBuilder("invoke_agent " + name)
            .setAttribute("gen_ai.operation.name", "invoke_agent").setAttribute("gen_ai.agent.name", name)
            .setAttribute("gen_ai.agent.id", agentId).setAttribute(AGENT_ID_ATTR, agentId).startSpan();
        if (parentAgentId != null && !parentAgentId.isBlank()) span.setAttribute(PARENT_AGENT_ATTR, parentAgentId);
        if (outcomeRef != null) span.setAttribute(OUTCOME_REF_ATTR, outcomeRef);
        try (Scope ignored = span.makeCurrent()) {
            return fn.call();
        } catch (Throwable t) {
            span.recordException(t);
            span.setStatus(StatusCode.ERROR, t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName());
            throw t;
        } finally {
            span.end();
        }
    }

    /** Tags the current span with the business record the run produced. */
    public static void setOutcome(String ref) { Span.current().setAttribute(OUTCOME_REF_ATTR, ref); }
}
