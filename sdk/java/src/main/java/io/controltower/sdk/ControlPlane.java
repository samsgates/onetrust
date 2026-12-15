package io.controltower.sdk;

import com.fasterxml.jackson.core.type.TypeReference;
import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

/**
 * Control-plane API client for systems of record: business outcome events, human-in-the-loop
 * time, agent discovery and MCP server registry. Authenticate with an API client key
 * ({@code sk.<client_id>.<secret>}); set CT_API_URL and CT_API_KEY.
 */
public final class ControlPlane {
    private final String url;
    private final String apiKey;
    private final HttpClient http;

    public ControlPlane(String url, String apiKey, HttpClient http) {
        this.url = Objects.requireNonNullElse(url, "").trim().replaceAll("/+$", "");
        this.apiKey = Objects.requireNonNullElse(apiKey, "").trim();
        if (this.url.isBlank() || this.apiKey.isBlank()) throw new IllegalArgumentException("api url and key are required (CT_API_URL, CT_API_KEY)");
        this.http = http != null ? http : Gateway.DEFAULT_HTTP;
    }

    public static ControlPlane fromEnv() { return new ControlPlane(System.getenv("CT_API_URL"), System.getenv("CT_API_KEY"), null); }

    String get(String path) {
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(url + path)).timeout(Duration.ofSeconds(30))
                .header("authorization", "Bearer " + apiKey).GET().build();
            HttpResponse<String> res = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() >= 300) throw new GatewayException("GET " + path + " failed with " + res.statusCode() + ": " + res.body(), res.statusCode(), null);
            return res.body();
        } catch (IOException e) {
            throw new GatewayException("control plane unreachable: " + e.getMessage(), 0, e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new GatewayException("interrupted", 0, e);
        }
    }

    String post(String path, Object body) {
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(url + path)).timeout(Duration.ofSeconds(30))
                .header("authorization", "Bearer " + apiKey)
                .header("content-type", "application/json")
                .header("idempotency-key", UUID.randomUUID().toString())
                .POST(HttpRequest.BodyPublishers.ofString(Gateway.JSON.writeValueAsString(body))).build();
            HttpResponse<String> res = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() >= 300) throw new GatewayException("POST " + path + " failed with " + res.statusCode() + ": " + res.body(), res.statusCode(), null);
            return res.body();
        } catch (IOException e) {
            throw new GatewayException("control plane unreachable: " + e.getMessage(), 0, e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new GatewayException("interrupted", 0, e);
        }
    }

    private Map<String, Object> parseObject(String json) {
        try {
            return Gateway.JSON.readValue(json, new TypeReference<>() {});
        } catch (IOException e) {
            throw new GatewayException("control plane response could not be read", 0, e);
        }
    }

    private static String normalizeTs(Object v) {
        if (v == null) return Instant.now().toString();
        if (v instanceof Instant inst) return inst.toString();
        return v.toString();
    }

    /** Sends business events (system, object, record_id, event_type, ts, fields). Returns how many were sent. */
    public int sendEvents(List<Map<String, Object>> events) {
        int sent = 0;
        for (int i = 0; i < events.size(); i += 5000) {
            List<Map<String, Object>> chunk = new ArrayList<>();
            for (Map<String, Object> e : events.subList(i, Math.min(events.size(), i + 5000))) {
                Map<String, Object> c = new LinkedHashMap<>(e);
                c.put("ts", normalizeTs(c.get("ts")));
                if (c.get("fields") == null) c.put("fields", Map.of());
                chunk.add(c);
            }
            post("/v1/events", Map.of("events", chunk));
            sent += chunk.size();
        }
        return sent;
    }

    /** One outcome event tied to an agent run by its outcome reference. */
    public void outcome(String system, String object, String recordId, String eventType, String outcomeRef, String agentId, Map<String, Object> fields) {
        Map<String, Object> e = new LinkedHashMap<>();
        e.put("system", system); e.put("object", object); e.put("record_id", recordId); e.put("event_type", eventType);
        e.put("ts", Instant.now().toString()); e.put("fields", fields == null ? Map.of() : fields);
        if (outcomeRef != null) e.put("outcome_ref", outcomeRef);
        if (agentId != null) e.put("agent_id", agentId);
        sendEvents(List.of(e));
    }

    /**
     * End-user feedback on a trace (thumbs up or down). The trace id is the OpenTelemetry trace id (32 hex characters).
     * With a user id, a user's later vote on the same trace replaces their earlier one.
     */
    public Map<String, Object> feedback(String traceId, boolean positive, String comment, String userId) {
        Map<String, Object> f = new LinkedHashMap<>();
        f.put("trace_id", traceId);
        f.put("label", positive ? "thumbs_up" : "thumbs_down");
        if (comment != null) f.put("comment", comment);
        if (userId != null) f.put("user_id", userId);
        return feedback(f);
    }

    /** Feedback with any fields of POST /v1/feedback: trace_id, span_id, session_id, name, label, score, comment, user_id, agent_id. */
    public Map<String, Object> feedback(Map<String, Object> body) {
        if (body == null || (body.get("trace_id") == null && body.get("session_id") == null)) throw new IllegalArgumentException("trace_id or session_id is required");
        Map<String, Object> b = new LinkedHashMap<>(body);
        b.putIfAbsent("name", "user_feedback");
        return parseObject(post("/v1/feedback", b));
    }

    /** Human-in-the-loop time: kind is approval, correction, takeover or review. */
    public void hitl(String personId, String agentId, String kind, double minutes) {
        Map<String, Object> r = new LinkedHashMap<>();
        r.put("person_id", personId); r.put("agent_id", agentId); r.put("kind", kind); r.put("minutes", minutes);
        r.put("occurred_at", Instant.now().toString()); r.put("source", "api");
        hitlBatch(List.of(r));
    }

    /** Sends a batch of human-in-the-loop records in chunks of 5,000. */
    public void hitlBatch(List<Map<String, Object>> records) {
        if (records == null || records.isEmpty()) return;
        for (int i = 0; i < records.size(); i += 5000) {
            List<Map<String, Object>> chunk = new ArrayList<>();
            for (Map<String, Object> r : records.subList(i, Math.min(records.size(), i + 5000))) {
                Map<String, Object> c = new LinkedHashMap<>(r);
                c.put("occurred_at", normalizeTs(c.get("occurred_at")));
                c.putIfAbsent("source", "api");
                chunk.add(c);
            }
            post("/v1/hitl-records", Map.of("records", chunk));
        }
    }

    /** Lists registered agents (follows pagination automatically). */
    @SuppressWarnings("unchecked")
    public List<Map<String, Object>> agents(String query) {
        List<Map<String, Object>> out = new ArrayList<>();
        String cursor = null;
        for (int page = 0; page < 50; page++) {
            StringBuilder p = new StringBuilder("/v1/agents?limit=500");
            if (query != null && !query.isBlank()) p.append("&q=").append(URLEncoder.encode(query, StandardCharsets.UTF_8));
            if (cursor != null) p.append("&cursor=").append(URLEncoder.encode(cursor, StandardCharsets.UTF_8));
            Map<String, Object> resp = parseObject(get(p.toString()));
            List<Map<String, Object>> items = (List<Map<String, Object>>) resp.get("items");
            if (items == null || items.isEmpty()) break;
            out.addAll(items);
            Object next = resp.get("next_cursor");
            if (!(next instanceof String s) || s.isBlank()) break;
            cursor = s;
        }
        return out;
    }

    /** Registered MCP servers, optionally filtered by status. */
    @SuppressWarnings("unchecked")
    public List<Map<String, Object>> mcpServers(String status) {
        String path = "/v1/mcp-servers" + (status != null && !status.isBlank() ? "?status=" + URLEncoder.encode(status, StandardCharsets.UTF_8) : "");
        Map<String, Object> resp = parseObject(get(path));
        List<Map<String, Object>> items = (List<Map<String, Object>>) resp.get("items");
        return items != null ? items : List.of();
    }

    /** Registers an MCP server with its tool catalogue. */
    public Map<String, Object> registerMcpServer(Map<String, Object> server) {
        return parseObject(post("/v1/mcp-servers", server));
    }

    /** Submits an MCP server for approval. */
    public Map<String, Object> submitMcpServer(String idOrSlug, List<String> tools, String note) {
        Map<String, Object> body = new LinkedHashMap<>();
        if (tools != null) body.put("tools", tools);
        if (note != null) body.put("note", note);
        return parseObject(post("/v1/mcp-servers/" + Gateway.pathEscape(idOrSlug) + "/submit", body));
    }

    /** Usage metrics (calls, blocks, errors, latency, cost) per tool and agent for one MCP server. */
    public Map<String, Object> mcpUsage(String idOrSlug, int hours) {
        return parseObject(get("/v1/mcp-servers/" + Gateway.pathEscape(idOrSlug) + "/usage?hours=" + Math.max(1, hours)));
    }
}
