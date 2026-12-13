package io.controltower.sdk;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** What to ask the gateway about. Build with {@link #modelCall}, {@link #toolCall} or {@link #output}. */
public final class DecideRequest {
    final String phase;
    String tool;
    String operation;
    String model;
    List<String> content;
    Map<String, Object> resource;
    String traceId;
    Map<String, Object> context;
    String targetAgent;
    String mcpServer;

    private DecideRequest(String phase) { this.phase = phase; }

    public static DecideRequest modelCall(String model) { DecideRequest r = new DecideRequest("model_call"); r.model = model; return r; }
    public static DecideRequest toolCall(String tool) { DecideRequest r = new DecideRequest("tool_call"); r.tool = tool; return r; }
    public static DecideRequest output() { return new DecideRequest("output"); }
    /** Before handing work to a sub-agent (id or slug). */
    public static DecideRequest delegate(String targetAgent) {
        if (targetAgent == null || targetAgent.isBlank()) throw new IllegalArgumentException("phase delegate needs a target agent");
        DecideRequest r = new DecideRequest("delegate"); r.targetAgent = targetAgent; return r;
    }

    /**
     * A call to one tool of a registered MCP server, checked against the registry (server and tool
     * approved, read-only when restricted) as well as the agent's permissions and policies.
     */
    public static DecideRequest mcpToolCall(String server, String tool) {
        if (server == null || server.isBlank() || tool == null || tool.isBlank()) throw new IllegalArgumentException("an MCP tool call needs a server and a tool");
        DecideRequest r = toolCall(server + "." + tool); r.mcpServer = server; return r;
    }

    /** read or write; inferred from the tool name by the gateway when omitted. */
    public DecideRequest operation(String op) { this.operation = op; return this; }
    public DecideRequest model(String m) { this.model = m; return this; }
    /** Text the detectors scan (PII, secrets, prompt injection). It is not stored. */
    public DecideRequest content(String... text) {
        if (text == null) return this;
        if (content == null) content = new ArrayList<>();
        for (String t : text) if (t != null) content.add(t);
        return this;
    }
    public DecideRequest content(List<String> text) {
        if (text == null) return this;
        if (content == null) content = new ArrayList<>();
        for (String t : text) if (t != null) content.add(t);
        return this;
    }

    static void collectStrings(Object v, List<String> out) {
        if (v instanceof String s) {
            if (!s.isEmpty()) out.add(s);
        } else if (v instanceof Map<?, ?> m) {
            for (Object val : m.values()) collectStrings(val, out);
        } else if (v instanceof Iterable<?> it) {
            for (Object item : it) collectStrings(item, out);
        }
    }
    public DecideRequest resource(Map<String, Object> r) { this.resource = r; return this; }
    public DecideRequest traceId(String id) { this.traceId = id; return this; }
    public DecideRequest context(Map<String, Object> c) { this.context = c; return this; }

    Map<String, Object> toJson() {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("phase", phase);
        Map<String, Object> action = new LinkedHashMap<>();
        if (tool != null) action.put("tool", tool);
        if (operation != null) action.put("operation", operation);
        body.put("action", action);
        if (model != null) body.put("model", model);
        if (content != null) body.put("content", content);
        if (resource != null) body.put("resource", resource);
        if (traceId != null) body.put("trace_id", traceId);
        if (context != null) body.put("context", context);
        if (targetAgent != null) body.put("target_agent", targetAgent);
        if (mcpServer != null) body.put("mcp_server", mcpServer);
        return body;
    }
}
