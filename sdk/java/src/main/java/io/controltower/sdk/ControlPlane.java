package io.controltower.sdk;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * Control-plane API client for systems of record: business outcome events and human-in-the-loop
 * time. Authenticate with an API client key ({@code sk.<client_id>.<secret>}); set CT_API_URL and CT_API_KEY.
 */
public final class ControlPlane {
    private final String url;
    private final String apiKey;
    private final HttpClient http;

    public ControlPlane(String url, String apiKey, HttpClient http) {
        this.url = Objects.requireNonNullElse(url, "").replaceAll("/+$", "");
        this.apiKey = Objects.requireNonNullElse(apiKey, "");
        if (this.url.isEmpty() || this.apiKey.isEmpty()) throw new IllegalArgumentException("api url and key are required (CT_API_URL, CT_API_KEY)");
        this.http = http != null ? http : HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    }

    public static ControlPlane fromEnv() { return new ControlPlane(System.getenv("CT_API_URL"), System.getenv("CT_API_KEY"), null); }

    String post(String path, Object body) {
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(url + path)).timeout(Duration.ofSeconds(30))
                .header("authorization", "Bearer " + apiKey).header("content-type", "application/json")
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

    /** Sends business events (system, object, record_id, event_type, ts, fields). Returns how many were sent. */
    public int sendEvents(List<Map<String, Object>> events) {
        int sent = 0;
        for (int i = 0; i < events.size(); i += 5000) {
            List<Map<String, Object>> chunk = new ArrayList<>();
            for (Map<String, Object> e : events.subList(i, Math.min(events.size(), i + 5000))) {
                Map<String, Object> c = new LinkedHashMap<>(e);
                c.putIfAbsent("ts", Instant.now().toString());
                c.putIfAbsent("fields", Map.of());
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

    /** Human-in-the-loop time: kind is approval, correction, takeover or review. */
    public void hitl(String personId, String agentId, String kind, double minutes) {
        Map<String, Object> r = new LinkedHashMap<>();
        r.put("person_id", personId); r.put("agent_id", agentId); r.put("kind", kind); r.put("minutes", minutes);
        r.put("occurred_at", Instant.now().toString()); r.put("source", "api");
        post("/v1/hitl-records", Map.of("records", List.of(r)));
    }
}
