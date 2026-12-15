package io.controltower.sdk;

import static org.junit.jupiter.api.Assertions.*;

import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Deque;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentLinkedDeque;
import java.util.function.Function;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class GatewayTest {
    HttpServer server;
    final List<String> bodies = Collections.synchronizedList(new ArrayList<>());
    final List<String> keys = Collections.synchronizedList(new ArrayList<>());
    final List<String> parents = Collections.synchronizedList(new ArrayList<>());
    final Deque<String> decideAnswers = new ConcurrentLinkedDeque<>();
    final Deque<String> holdAnswers = new ConcurrentLinkedDeque<>();
    String base;

    @BeforeEach
    void start() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", ex -> {
            String body = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            bodies.add(ex.getRequestURI().getPath() + " " + body);
            keys.add(String.valueOf(ex.getRequestHeaders().getFirst("x-agent-key")) + "|" + ex.getRequestHeaders().getFirst("authorization"));
            parents.add(String.valueOf(ex.getRequestHeaders().getFirst("x-agent-parent")) + "|" + ex.getRequestHeaders().getFirst("x-agent-delegation-depth"));
            String path = ex.getRequestURI().getPath();
            String out;
            int code = 200;
            if (path.equals("/v1/decide")) out = decideAnswers.isEmpty() ? "{\"decision\":\"allow\",\"decision_id\":\"d0\",\"reasons\":[]}" : decideAnswers.poll();
            else if (path.startsWith("/v1/holds/")) out = "{\"status\":\"" + (holdAnswers.isEmpty() ? "pending" : holdAnswers.poll()) + "\"}";
            else if (path.equals("/v1/events") || path.equals("/v1/hitl-records")) { out = "{\"accepted\":1}"; code = 202; }
            else if (path.equals("/v1/feedback")) { out = "{\"annotation_id\":\"a1\",\"score\":0}"; code = 201; }
            else { out = "{}"; code = 404; }
            if (out.startsWith("!")) { code = Integer.parseInt(out.substring(1, 4)); out = out.substring(4); }
            byte[] b = out.getBytes(StandardCharsets.UTF_8);
            ex.getResponseHeaders().add("content-type", "application/json");
            ex.sendResponseHeaders(code, b.length);
            ex.getResponseBody().write(b);
            ex.close();
        });
        server.start();
        base = "http://127.0.0.1:" + server.getAddress().getPort();
    }

    @AfterEach
    void stop() { server.stop(0); }

    Gateway gw() { return Gateway.builder().url(base + "/").agentKey("ak_x.secret").sleeper(d -> {}).build(); }

    @Test
    void sendsTheDecisionRequestWithTheAgentKey() {
        Decision d = gw().decide(DecideRequest.toolCall("servicenow.incident.update").operation("write").resource(Map.of("priority", 1)).content("hello"));
        assertEquals("allow", d.decision);
        assertTrue(d.allowed());
        String sent = bodies.get(0);
        assertTrue(sent.startsWith("/v1/decide "), sent);
        assertTrue(sent.contains("\"phase\":\"tool_call\""), sent);
        assertTrue(sent.contains("\"action\":{\"tool\":\"servicenow.incident.update\",\"operation\":\"write\"}"), sent);
        assertTrue(sent.contains("\"resource\":{\"priority\":1}"), sent);
        assertEquals("ak_x.secret|null", keys.get(0));
    }

    @Test
    void checksMcpToolCallsAgainstTheRegistry() {
        decideAnswers.add("{\"decision\":\"deny\",\"decision_id\":\"d1\",\"reasons\":[\"MCP tool not approved\"]}");
        Gateway g = gw();
        assertEquals(base + "/mcp/github%20tools", g.mcpUrl("github tools"));
        assertThrows(Blocked.class, () -> g.checkMcpTool("github", "create_issue", Map.of("repo", "a/b"), "write"));
        String sent = bodies.get(0);
        assertTrue(sent.contains("\"action\":{\"tool\":\"github.create_issue\",\"operation\":\"write\"}"), sent);
        assertTrue(sent.contains("\"mcp_server\":\"github\""), sent);
        assertThrows(IllegalArgumentException.class, () -> DecideRequest.mcpToolCall("", "x"));
    }

    @Test
    void checkThrowsBlockedOnDeny() {
        decideAnswers.add("{\"decision\":\"deny\",\"decision_id\":\"d1\",\"reasons\":[\"The tool is not declared\"]}");
        Blocked b = assertThrows(Blocked.class, () -> gw().check(DecideRequest.toolCall("x.delete")));
        assertEquals("deny", b.decision().decision);
        assertTrue(b.getMessage().contains("not declared"));
    }

    @Test
    void checkWaitsForApproval() {
        decideAnswers.add("{\"decision\":\"require_approval\",\"decision_id\":\"d2\",\"reasons\":[],\"approval\":{\"required\":true,\"request_id\":\"req-9\",\"timeout_s\":60}}");
        holdAnswers.add("pending");
        holdAnswers.add("approved");
        Decision d = gw().check(DecideRequest.toolCall("servicenow.incident.update"));
        assertEquals("allow", d.decision);
        assertEquals("approved", d.approval.status);
        assertTrue(bodies.stream().anyMatch(s -> s.startsWith("/v1/holds/req-9")));
    }

    @Test
    void rejectedApprovalBlocks() {
        decideAnswers.add("{\"decision\":\"require_approval\",\"decision_id\":\"d3\",\"approval\":{\"request_id\":\"r\",\"timeout_s\":60}}");
        holdAnswers.add("rejected");
        assertThrows(Blocked.class, () -> gw().check(DecideRequest.toolCall("t")));
    }

    @Test
    void approvalTimeoutHonoursOnTimeout() {
        Gateway g = gw();
        Decision held = new Decision();
        held.decision = "require_approval";
        held.approval = new Decision.Approval();
        held.approval.requestId = "r";
        held.approval.onTimeout = "deny";
        assertThrows(ApprovalTimeout.class, () -> g.waitForApproval(held, Duration.ZERO, Duration.ofMillis(5)));
        held.approval.onTimeout = "allow";
        assertEquals("allow", g.waitForApproval(held, Duration.ZERO, Duration.ofMillis(5)).decision);
    }

    @Test
    void guardToolChecksBeforeRunning() {
        decideAnswers.add("{\"decision\":\"deny\",\"reasons\":[\"no\"]}");
        List<Integer> ran = new ArrayList<>();
        Function<Integer, String> tool = gw().guardTool("jira.issue.create", "write", p -> Map.of("priority", p), p -> { ran.add(p); return "ok"; });
        assertThrows(Blocked.class, () -> tool.apply(1));
        assertTrue(ran.isEmpty());
        assertEquals("ok", tool.apply(2));
        assertEquals(List.of(2), ran);
    }

    @Test
    void failOpenOnlyWhenUnreachable() {
        Gateway down = Gateway.builder().url("http://127.0.0.1:1").agentKey("ak_x.y").failOpen(true).build();
        assertEquals("allow", down.decide(DecideRequest.modelCall("gpt-4.1")).decision);
        Gateway closed = Gateway.builder().url("http://127.0.0.1:1").agentKey("ak_x.y").build();
        assertThrows(GatewayException.class, () -> closed.decide(DecideRequest.modelCall("gpt-4.1")));
        // A policy deny is never overridden by failOpen.
        decideAnswers.add("{\"decision\":\"deny\",\"reasons\":[]}");
        Gateway open = Gateway.builder().url(base).agentKey("ak_x.y").failOpen(true).build();
        assertThrows(Blocked.class, () -> open.check(DecideRequest.modelCall("m")));
    }

    @Test
    void controlPlaneSendsEventsAndHitl() {
        ControlPlane cp = new ControlPlane(base, "sk.c.s", null);
        cp.outcome("servicenow", "incident", "INC1", "resolved", "run-1", null, Map.of("minutes", 4));
        cp.hitl("p1", "a1", "review", 2.5);
        assertTrue(bodies.get(0).startsWith("/v1/events ") && bodies.get(0).contains("\"outcome_ref\":\"run-1\""), bodies.get(0));
        assertTrue(bodies.get(1).startsWith("/v1/hitl-records ") && bodies.get(1).contains("\"kind\":\"review\""), bodies.get(1));
        assertEquals("null|Bearer sk.c.s", keys.get(0));
        cp.feedback("ab".repeat(16), false, "wrong account", "u-1");
        assertTrue(bodies.get(2).startsWith("/v1/feedback ") && bodies.get(2).contains("\"label\":\"thumbs_down\"") && bodies.get(2).contains("\"user_id\":\"u-1\""), bodies.get(2));
        assertThrows(IllegalArgumentException.class, () -> cp.feedback(Map.of("label", "thumbs_up")));
    }

    @Test
    void delegatesAndSubAgentCarriesTheContext() {
        decideAnswers.add("{\"decision\":\"allow\",\"reasons\":[],\"delegation\":{\"parent_agent\":\"orch\",\"root_agent\":\"orch\",\"target_agent\":\"researcher\",\"depth\":1,\"declared\":true,"
            + "\"headers\":{\"x-agent-parent\":\"orch\",\"x-agent-root\":\"orch\",\"x-agent-delegation-depth\":\"1\",\"x-agent-delegation-chain\":\"orch\"}}}");
        Delegation ctx = gw().delegate("researcher", "run-1");
        assertTrue(bodies.get(0).contains("\"phase\":\"delegate\"") && bodies.get(0).contains("\"target_agent\":\"researcher\""), bodies.get(0));
        assertEquals("orch", ctx.parentAgent);
        assertEquals(1, ctx.depth);
        Gateway sub = gw().forSubAgent("ak_sub.secret", ctx);
        sub.decide(DecideRequest.modelCall("gpt-4.1"));
        assertEquals("ak_sub.secret|null", keys.get(1));
        assertEquals("orch|1", parents.get(1));
        assertEquals("orch", sub.proxyHeaders().get("x-agent-parent"));
        decideAnswers.add("{\"decision\":\"deny\",\"reasons\":[\"delegation_depth_exceeded\"]}");
        assertThrows(Blocked.class, () -> gw().delegate("deep", null));
        assertNull(Delegation.fromHeaders(Map.of()));
        assertEquals("b", Delegation.fromHeaders(Map.of("X-Agent-Delegation-Chain", "a,b")).parentAgent);
    }

    @Test
    void requiresUrlAndKey() {
        assertThrows(IllegalArgumentException.class, () -> Gateway.builder().url("").agentKey("").build());
    }
}
