package io.controltower.sdk;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.Callable;
import java.util.function.Function;

/**
 * Runtime decision client for the governed gateway.
 *
 * <pre>{@code
 * Gateway gw = Gateway.fromEnv();   // CT_GATEWAY_URL, CT_AGENT_KEY
 * gw.check(DecideRequest.toolCall("servicenow.update_incident").operation("write").resource(Map.of("priority", 1)));
 * }</pre>
 *
 * {@code failOpen} applies only when the gateway cannot be reached; policy answers are never
 * overridden by the SDK.
 */
public final class Gateway {
    static final ObjectMapper JSON = new ObjectMapper();

    private final String url;
    private final String agentKey;
    private final Duration timeout;
    private final boolean failOpen;
    private final HttpClient http;
    private final Sleeper sleeper;
    private final Delegation delegation;

    /** Waits between approval polls; replaced in tests. */
    interface Sleeper { void sleep(Duration d) throws InterruptedException; }

    private Gateway(Builder b) {
        this.url = Objects.requireNonNullElse(b.url, "").replaceAll("/+$", "");
        this.agentKey = Objects.requireNonNullElse(b.agentKey, "");
        if (url.isEmpty() || agentKey.isEmpty()) throw new IllegalArgumentException("gateway url and agent key are required (CT_GATEWAY_URL, CT_AGENT_KEY)");
        this.timeout = b.timeout;
        this.failOpen = b.failOpen;
        this.http = b.http != null ? b.http : HttpClient.newBuilder().connectTimeout(b.timeout).build();
        this.sleeper = b.sleeper != null ? b.sleeper : d -> Thread.sleep(d.toMillis());
        this.delegation = b.delegation;
        this.builder = b;
    }

    private final Builder builder;

    public static Builder builder() { return new Builder(); }

    /** Reads CT_GATEWAY_URL and CT_AGENT_KEY. */
    public static Gateway fromEnv() { return builder().build(); }

    public String url() { return url; }

    private HttpRequest.Builder req(String path) {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(url + path)).timeout(timeout).header("content-type", "application/json");
        proxyHeaders().forEach(b::header);
        return b;
    }

    /** The delegation this client works under, or null. */
    public Delegation delegation() { return delegation; }

    /** Headers for model or MCP calls through the gateway proxy: the agent key plus delegation. */
    public Map<String, String> proxyHeaders() {
        Map<String, String> h = new java.util.LinkedHashMap<>();
        h.put("x-agent-key", agentKey);
        if (delegation != null) h.putAll(delegation.headers());
        return h;
    }

    /**
     * The governed URL of a registered MCP server: point the agent's MCP client here (streamable
     * HTTP) with {@link #proxyHeaders()}. The gateway lets through approved servers and tools only.
     */
    public String mcpUrl(String server) { return url + "/mcp/" + URLEncoder.encode(server, StandardCharsets.UTF_8).replace("+", "%20"); }

    /** Checks one MCP tool call made directly to the server; throws {@link Blocked} when refused. */
    public Decision checkMcpTool(String server, String tool, Map<String, Object> arguments, String operation) {
        DecideRequest r = DecideRequest.mcpToolCall(server, tool);
        if (arguments != null) r.resource(arguments);
        if (operation != null) r.operation(operation);
        return check(r);
    }

    /** A client for a sub-agent running in this process, with the context {@link #delegate} returned. */
    public Gateway forSubAgent(String subAgentKey, Delegation ctx) {
        Builder b = new Builder();
        b.url = url; b.agentKey = subAgentKey; b.timeout = timeout; b.failOpen = failOpen; b.http = http; b.sleeper = builder.sleeper; b.delegation = ctx;
        return b.build();
    }

    /**
     * Asks before handing work to a sub-agent (id or slug). Throws {@link Blocked} when the gateway
     * refuses (not a registered member, too deep, too many sub-agents in this run, a loop or a policy),
     * waits for a person when approval is needed, and returns the sub-agent's context.
     */
    public Delegation delegate(String targetAgent, String traceId) {
        DecideRequest r = DecideRequest.delegate(targetAgent);
        if (traceId != null) r.traceId(traceId);
        Decision d = check(r);
        Delegation ctx = d.delegation != null && d.delegation.headers != null ? Delegation.fromHeaders(d.delegation.headers) : null;
        if (ctx == null) throw new Blocked(d.copyWith("deny", List.of("gateway returned no delegation context")));
        return ctx;
    }

    /** Asks for a decision without enforcing it. */
    public Decision decide(DecideRequest r) {
        HttpResponse<String> res;
        try {
            String body = JSON.writeValueAsString(r.toJson());
            res = http.send(req("/v1/decide").POST(HttpRequest.BodyPublishers.ofString(body)).build(), HttpResponse.BodyHandlers.ofString());
        } catch (IOException e) {
            if (failOpen) return Decision.allowBecause("gateway unreachable; failing open by caller choice");
            throw new GatewayException("gateway unreachable: " + e.getMessage(), 0, e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new GatewayException("interrupted", 0, e);
        }
        if (res.statusCode() >= 500 && failOpen) return Decision.allowBecause("gateway error " + res.statusCode() + "; failing open by caller choice");
        if (res.statusCode() >= 300) throw new GatewayException("gateway " + res.statusCode() + ": " + res.body(), res.statusCode(), null);
        try {
            Decision d = JSON.readValue(res.body(), Decision.class);
            if (d.reasons == null) d.reasons = List.of();
            return d;
        } catch (IOException e) {
            throw new GatewayException("gateway answer could not be read", res.statusCode(), e);
        }
    }

    /** Status of an approval hold: pending, approved, rejected, expired or cancelled. */
    public String holdStatus(String requestId) {
        try {
            HttpResponse<String> res = http.send(req("/v1/holds/" + URLEncoder.encode(requestId, StandardCharsets.UTF_8)).GET().build(), HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() >= 300) throw new GatewayException("gateway " + res.statusCode(), res.statusCode(), null);
            Map<?, ?> m = JSON.readValue(res.body(), Map.class);
            Object st = m.get("status");
            return st == null ? "pending" : st.toString();
        } catch (IOException e) {
            throw new GatewayException("gateway unreachable: " + e.getMessage(), 0, e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new GatewayException("interrupted", 0, e);
        }
    }

    /** Blocks until a person decides a held call. Returns an allow decision or throws {@link Blocked}. */
    public Decision waitForApproval(Decision d, Duration poll, Duration maxWait) {
        if (!"require_approval".equals(d.decision) || d.approval == null || d.approval.requestId == null) return d;
        Duration limit = maxWait != null ? maxWait : Duration.ofSeconds(d.approval.timeoutS != null ? d.approval.timeoutS : 900);
        long deadline = System.nanoTime() + limit.toNanos();
        while (System.nanoTime() < deadline) {
            String st = holdStatus(d.approval.requestId);
            switch (st) {
                case "approved":
                    d.approval.status = st;
                    return d.copyWith("allow", List.of("approved by a person"));
                case "rejected": case "expired": case "cancelled":
                    d.approval.status = st;
                    throw new Blocked(d.copyWith("deny", List.of("approval " + st)));
                default:
                    try { sleeper.sleep(poll); } catch (InterruptedException e) { Thread.currentThread().interrupt(); throw new Blocked(d.copyWith("deny", List.of("interrupted while waiting for approval"))); }
            }
        }
        if ("allow".equals(d.approval.onTimeout)) return d.copyWith("allow", List.of("approval timed out; policy allows on timeout"));
        throw new ApprovalTimeout(d.copyWith("deny", List.of("approval timed out")));
    }

    /** decide() plus enforcement: waits for approvals and throws {@link Blocked} on deny or throttle. */
    public Decision check(DecideRequest r) {
        Decision d = decide(r);
        if ("require_approval".equals(d.decision)) return waitForApproval(d, Duration.ofSeconds(3), null);
        if (!d.allowed()) throw new Blocked(d);
        return d;
    }

    /** Governs a tool: every call is checked first. {@code resource} maps the argument to resource attributes. */
    public <A, R> Function<A, R> guardTool(String tool, String operation, Function<A, Map<String, Object>> resource, Function<A, R> fn) {
        return a -> {
            DecideRequest r = DecideRequest.toolCall(tool).operation(operation);
            if (resource != null) r.resource(resource.apply(a));
            check(r);
            return fn.apply(a);
        };
    }

    /** Governs a no-argument tool call. */
    public <R> R guarded(String tool, String operation, Callable<R> fn) throws Exception {
        check(DecideRequest.toolCall(tool).operation(operation));
        return fn.call();
    }

    public static final class Builder {
        private String url = System.getenv("CT_GATEWAY_URL");
        private String agentKey = System.getenv("CT_AGENT_KEY");
        private Duration timeout = Duration.ofSeconds(5);
        private boolean failOpen;
        private HttpClient http;
        private Sleeper sleeper;
        private Delegation delegation;

        public Builder url(String u) { this.url = u; return this; }
        public Builder agentKey(String k) { this.agentKey = k; return this; }
        public Builder timeout(Duration t) { this.timeout = t; return this; }
        /** Only when the gateway cannot be reached. */
        public Builder failOpen(boolean f) { this.failOpen = f; return this; }
        public Builder httpClient(HttpClient c) { this.http = c; return this; }
        Builder sleeper(Sleeper s) { this.sleeper = s; return this; }
        /** Set when this agent works for another agent (multi-agent systems). */
        public Builder delegation(Delegation d) { this.delegation = d; return this; }
        public Gateway build() { return new Gateway(this); }
    }
}
