package io.controltower.sdk;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Function;

/**
 * Who delegated the current work to this agent (multi-agent systems). An orchestrator gets one per
 * sub-agent from {@link Gateway#delegate}; a sub-agent service reads it from the incoming request
 * with {@link #fromHeaders} and passes it on, so its calls are checked against the orchestrator's
 * limits and billed to the orchestrator.
 */
public final class Delegation {
    public static final String PARENT = "x-agent-parent";
    public static final String ROOT = "x-agent-root";
    public static final String DEPTH = "x-agent-delegation-depth";
    public static final String CHAIN = "x-agent-delegation-chain";

    public final String parentAgent;
    public final String rootAgent;
    public final int depth;
    public final List<String> chain;

    public Delegation(String parentAgent, String rootAgent, int depth, List<String> chain) {
        if (parentAgent == null || parentAgent.isBlank()) throw new IllegalArgumentException("parentAgent is required");
        this.parentAgent = parentAgent.trim();
        this.rootAgent = rootAgent == null || rootAgent.isBlank() ? null : rootAgent.trim();
        this.depth = depth > 0 && depth < 256 ? depth : 1;
        this.chain = chain == null ? List.of() : List.copyOf(chain);
    }

    /** Headers to send with gateway calls made on behalf of the parent agent. */
    public Map<String, String> headers() {
        Map<String, String> h = new LinkedHashMap<>();
        h.put(PARENT, parentAgent);
        h.put(DEPTH, String.valueOf(depth));
        if (rootAgent != null && !rootAgent.isEmpty()) h.put(ROOT, rootAgent);
        if (!chain.isEmpty()) h.put(CHAIN, String.join(",", chain));
        return h;
    }

    /** Reads the delegation headers of an incoming request; null when the call is not delegated. */
    public static Delegation fromHeaders(Function<String, String> get) {
        String rawChain = get.apply(CHAIN);
        List<String> chain = new ArrayList<>();
        if (rawChain != null) for (String c : Arrays.asList(rawChain.split(","))) if (!c.isBlank()) chain.add(c.trim());
        String parent = get.apply(PARENT);
        if (parent == null || parent.isBlank()) parent = chain.isEmpty() ? "" : chain.get(chain.size() - 1);
        if (parent.isBlank()) return null;
        int depth;
        String rawDepth = get.apply(DEPTH);
        try { depth = rawDepth == null ? 0 : Integer.parseInt(rawDepth.trim()); } catch (NumberFormatException e) { depth = 0; }
        if (depth <= 0 || depth >= 256) depth = Math.max(chain.size(), 1);
        String root = get.apply(ROOT);
        return new Delegation(parent.trim(), root == null || root.isBlank() ? null : root.trim(), depth, chain);
    }

    /** Reads the delegation headers from a map (case-insensitive names). */
    public static Delegation fromHeaders(Map<String, String> headers) {
        if (headers == null) return null;
        return fromHeaders(k -> headers.entrySet().stream().filter(e -> e.getKey() != null && e.getKey().equalsIgnoreCase(k)).map(Map.Entry::getValue).findFirst().orElse(null));
    }
}
