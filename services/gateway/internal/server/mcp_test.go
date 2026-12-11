package server

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"platform/gateway/internal/bundle"
	"platform/gateway/internal/events"
)

// Tool definitions the fake MCP server lists.
var listedTools = []any{
	map[string]any{"name": "kb.search", "description": "Search the knowledge base", "inputSchema": map[string]any{"type": "object"}},
	map[string]any{"name": "kb.publish", "description": "Publish an article", "inputSchema": map[string]any{"type": "object"}},
	map[string]any{"name": "kb.delete", "description": "Delete an article"},
	map[string]any{"name": "kb.export", "description": "Export everything"},
}

// withRegistry installs the MCP registry in the fixture's bundle and answers MCP calls with
// benign results (the default fake returns an injection, which the output phase blocks).
func withRegistry(t *testing.T, fx *fixture, mode string, servers ...bundle.MCPServer) {
	t.Helper()
	m := *fx.store.Tenant(tenantID).Manifest
	m.MCPEnforcement, m.MCPServers = mode, servers
	m.Agents = append([]bundle.Agent(nil), m.Agents...)
	m.Agents[0].Tools = append(m.Agents[0].Tools, "servicenow.kb.search", "servicenow.kb.publish", "servicenow.kb.delete", "servicenow.kb.export", "servicenow.kb.drafts",
		"wiki.search", "shadow.run_sql", "github.create_issue")
	fx.store.Put(bundle.Compile(context.Background(), 8, "def", &m))
	fx.handle = func(w http.ResponseWriter, r *http.Request, body []byte) {
		var msg map[string]any
		_ = json.Unmarshal(body, &msg)
		if msg["method"] == "tools/list" {
			writeJSON(w, 200, map[string]any{"jsonrpc": "2.0", "id": msg["id"], "result": map[string]any{"tools": listedTools}})
			return
		}
		writeJSON(w, 200, map[string]any{"jsonrpc": "2.0", "id": msg["id"], "result": map[string]any{"content": []any{map[string]any{"type": "text", "text": "3 articles found"}}}})
	}
}

func servicenow(status string, tools ...bundle.MCPTool) bundle.MCPServer {
	return bundle.MCPServer{ServerID: "srv-1", Slug: "servicenow", Name: "ServiceNow", Status: status, RiskTier: 2, UnlistedTools: "deny", PricePerCall: 0.001, Currency: "USD", Tools: tools}
}

var (
	searchTool  = bundle.MCPTool{Name: "kb.search", Status: "Approved", Operation: "read", Risk: "low", PricePerCall: 0.002}
	publishTool = bundle.MCPTool{Name: "kb.publish", Status: "Approved", Operation: "write", Risk: "medium", PricePerCall: 0.001}
	deleteTool  = bundle.MCPTool{Name: "kb.delete", Status: "Blocked", Operation: "write", Risk: "high"}
	exportTool  = bundle.MCPTool{Name: "kb.export", Status: "Pending", Operation: "read", Risk: "high"}
)

func toolCall(id int, name string) map[string]any {
	return map[string]any{"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": map[string]any{"name": name, "arguments": map[string]any{"query": "vpn"}}}
}

func rpcErr(t *testing.T, w *httptest.ResponseRecorder) (float64, string) {
	t.Helper()
	m := decode(t, w)
	e, _ := m["error"].(map[string]any)
	if e == nil {
		return 0, ""
	}
	code, _ := e["code"].(float64)
	msg, _ := e["message"].(string)
	return code, msg
}

func (fx *fixture) upstreamCalled() bool {
	fx.mu.Lock()
	defer fx.mu.Unlock()
	return fx.lastBody != nil
}

func (fx *fixture) resetUpstream() {
	fx.mu.Lock()
	fx.lastBody = nil
	fx.mu.Unlock()
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for i := 0; i < 100; i++ {
		if ok() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func TestMCPUnregisteredServerBlockedAndReported(t *testing.T) {
	fx := setup(t, 0)
	withRegistry(t, fx, bundle.MCPEnforce) // servicenow is configured on the gateway but not registered
	w := call(fx.public, "POST", "/mcp/servicenow", key, toolCall(1, "kb.search"))
	if w.Code != 403 || w.Header().Get("x-guardrail-rule") != "mcp_server_unregistered" {
		t.Fatalf("status %d %v %s", w.Code, w.Header(), w.Body.String())
	}
	if code, msg := rpcErr(t, w); code != -32002 || !strings.Contains(msg, "not registered") {
		t.Fatalf("error %v %q", code, msg)
	}
	if fx.upstreamCalled() {
		t.Fatal("unregistered server was called")
	}
	// Even initialize is refused.
	if w := call(fx.public, "POST", "/mcp/servicenow", key, map[string]any{"jsonrpc": "2.0", "id": 0, "method": "initialize"}); w.Code != 403 {
		t.Fatalf("initialize: %d", w.Code)
	}
	waitFor(t, "sighting", func() bool {
		fx.ctl.mu.Lock()
		defer fx.ctl.mu.Unlock()
		for _, s := range fx.ctl.sightings {
			if s.Server == "servicenow" && s.Tool != nil && *s.Tool == "kb.search" && s.AgentID != nil && *s.AgentID == agentID {
				return true
			}
		}
		return false
	})
}

func TestMCPMonitorModeAllowsAndRecords(t *testing.T) {
	fx := setup(t, 0)
	withRegistry(t, fx, bundle.MCPMonitor)
	w := call(fx.public, "POST", "/mcp/servicenow", key, toolCall(1, "kb.search"))
	if code, msg := rpcErr(t, w); w.Code != 200 || code != 0 {
		t.Fatalf("monitor mode blocked: %d %v %s", w.Code, code, msg)
	}
	if !fx.upstreamCalled() {
		t.Fatal("upstream not called in monitor mode")
	}
	// The decision API shows the would-be block as a monitored decision.
	out := decode(t, call(fx.public, "POST", "/v1/decide", key, map[string]any{"phase": "tool_call", "action": map[string]any{"tool": "servicenow.kb.search"}, "mcp_server": "servicenow"}))
	mon, _ := out["monitored"].([]any)
	if out["decision"] != "allow" || len(mon) == 0 || mon[0].(map[string]any)["rule"] != "mcp_server_unregistered" {
		t.Fatalf("decide in monitor mode: %v", out)
	}
}

func TestMCPCatalogueEnforcement(t *testing.T) {
	fx := setup(t, 0)
	withRegistry(t, fx, bundle.MCPEnforce, servicenow("Approved", searchTool, publishTool, deleteTool, exportTool))
	if code, msg := rpcErr(t, call(fx.public, "POST", "/mcp/servicenow", key, toolCall(1, "kb.search"))); code != 0 {
		t.Fatalf("approved tool blocked: %v %s", code, msg)
	}
	for tool, want := range map[string]string{"kb.delete": "blocked in the registry", "kb.export": "waiting for approval", "kb.drafts": "not in the approved catalogue"} {
		fx.resetUpstream()
		code, msg := rpcErr(t, call(fx.public, "POST", "/mcp/servicenow", key, toolCall(2, tool)))
		if code != -32001 || !strings.Contains(msg, want) {
			t.Errorf("%s: %v %q", tool, code, msg)
		}
		if fx.upstreamCalled() {
			t.Errorf("%s reached the server", tool)
		}
	}
	// The uncatalogued tool is reported so it can be reviewed.
	waitFor(t, "tool sighting", func() bool {
		fx.ctl.mu.Lock()
		defer fx.ctl.mu.Unlock()
		for _, s := range fx.ctl.sightings {
			if s.Tool != nil && *s.Tool == "kb.drafts" {
				return true
			}
		}
		return false
	})
	// A server that allows unlisted tools lets them through.
	open := servicenow("Approved", searchTool)
	open.UnlistedTools = "allow"
	withRegistry(t, fx, bundle.MCPEnforce, open)
	if code, msg := rpcErr(t, call(fx.public, "POST", "/mcp/servicenow", key, toolCall(3, "kb.drafts"))); code != 0 {
		t.Fatalf("unlisted tool on an open server: %v %s", code, msg)
	}
}

func TestMCPServerStatusGates(t *testing.T) {
	fx := setup(t, 0)
	withRegistry(t, fx, bundle.MCPEnforce, servicenow("Restricted", searchTool, publishTool))
	if code, _ := rpcErr(t, call(fx.public, "POST", "/mcp/servicenow", key, toolCall(1, "kb.search"))); code != 0 {
		t.Fatal("read tool blocked on a restricted server")
	}
	if code, msg := rpcErr(t, call(fx.public, "POST", "/mcp/servicenow", key, toolCall(2, "kb.publish"))); code != -32001 || !strings.Contains(msg, "read-only") {
		t.Fatalf("write on restricted server: %v %q", code, msg)
	}
	for _, status := range []string{"Suspended", "Intake", "Rejected", "Discovered"} {
		withRegistry(t, fx, bundle.MCPEnforce, servicenow(status, searchTool))
		fx.resetUpstream()
		w := call(fx.public, "POST", "/mcp/servicenow", key, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
		if w.Code != 403 || !strings.Contains(w.Body.String(), strings.ToLower(status)) || fx.upstreamCalled() {
			t.Errorf("%s: %d %s", status, w.Code, w.Body.String())
		}
	}
}

func TestMCPToolsListFilteredAndCatalogued(t *testing.T) {
	fx := setup(t, 0)
	// kb.publish was approved with a different definition: it changed since and is hidden.
	changed := publishTool
	changed.DefinitionSHA256 = strings.Repeat("0", 64)
	withRegistry(t, fx, bundle.MCPEnforce, servicenow("Approved", searchTool, changed, deleteTool, exportTool))
	out := decode(t, call(fx.public, "POST", "/mcp/servicenow", key, map[string]any{"jsonrpc": "2.0", "id": 9, "method": "tools/list"}))
	var names []string
	for _, it := range out["result"].(map[string]any)["tools"].([]any) {
		names = append(names, it.(map[string]any)["name"].(string))
	}
	if strings.Join(names, ",") != "kb.search" {
		t.Fatalf("listed tools %v", names)
	}
	waitFor(t, "tools-seen report", func() bool {
		fx.ctl.mu.Lock()
		defer fx.ctl.mu.Unlock()
		seen := fx.ctl.toolsSeen["servicenow"]
		return len(seen) == 4 && len(seen[0].SHA256) == 64 && seen[0].Description != ""
	})
	// The digest is stable: the same definition hashes the same way.
	tool := listedTools[0].(map[string]any)
	if toolDefinitionHash(tool) != toolDefinitionHash(map[string]any{"inputSchema": map[string]any{"type": "object"}, "description": "Search the knowledge base", "name": "kb.search"}) {
		t.Fatal("definition digest depends on key order")
	}
}

func TestMCPToolRequiringApprovalIsHeld(t *testing.T) {
	fx := setup(t, 0)
	held := publishTool
	held.RequiresApproval = true
	withRegistry(t, fx, bundle.MCPEnforce, servicenow("Approved", held))
	if code, msg := rpcErr(t, call(fx.public, "POST", "/mcp/servicenow", key, toolCall(1, "kb.publish"))); code != 0 {
		t.Fatalf("approved hold still blocked: %v %s", code, msg)
	}
	fx.ctl.mu.Lock()
	holds := fx.ctl.holds
	fx.ctl.mu.Unlock()
	if holds != 1 || !fx.upstreamCalled() {
		t.Fatalf("holds %d, upstream called %v", holds, fx.upstreamCalled())
	}
}

func TestMCPRegistryEndpointAndDecideAPI(t *testing.T) {
	fx := setup(t, 0)
	fx.srv.Cfg.MCPRegistryEndpoints = true
	wiki := bundle.MCPServer{Slug: "wiki", Status: "Approved", Endpoint: fx.upstream.URL + "/mcp-wiki", UnlistedTools: "deny", Tools: []bundle.MCPTool{{Name: "search", Status: "Approved", Operation: "read"}}}
	gh := bundle.MCPServer{Slug: "github", Status: "Approved", UnlistedTools: "deny", Tools: []bundle.MCPTool{{Name: "create_issue", Status: "Pending", Operation: "write"}}}
	withRegistry(t, fx, bundle.MCPEnforce, wiki, gh)
	if code, msg := rpcErr(t, call(fx.public, "POST", "/mcp/wiki", key, toolCall(1, "search"))); code != 0 {
		t.Fatalf("registry endpoint: %v %s", code, msg)
	}
	fx.mu.Lock()
	path := fx.lastPath
	fx.mu.Unlock()
	if path != "/mcp-wiki" {
		t.Fatalf("called %q", path)
	}
	fx.srv.Cfg.MCPRegistryEndpoints = false
	if w := call(fx.public, "POST", "/mcp/wiki", key, toolCall(1, "search")); w.Code != 404 {
		t.Fatalf("registry endpoints off: %d", w.Code)
	}
	// SDK checks: a tool named <slug>.<tool> on a registered server gets the registry checks.
	out := decode(t, call(fx.public, "POST", "/v1/decide", key, map[string]any{"phase": "tool_call", "action": map[string]any{"tool": "github.create_issue"}}))
	if out["decision"] != "deny" || !strings.Contains(strings.Join(anyStrings(out["reasons"]), ";"), "waiting for approval") {
		t.Fatalf("decide: %v", out)
	}
}

func anyStrings(v any) []string {
	var out []string
	for _, x := range v.([]any) {
		out = append(out, x.(string))
	}
	return out
}

// fakeClickHouse collects rows inserted with INSERT ... FORMAT JSONEachRow.
type fakeClickHouse struct {
	mu   sync.Mutex
	rows []map[string]any
}

func (c *fakeClickHouse) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	sc := bufio.NewScanner(r.Body)
	c.mu.Lock()
	for sc.Scan() {
		var m map[string]any
		if json.Unmarshal(sc.Bytes(), &m) == nil {
			c.rows = append(c.rows, m)
		}
	}
	c.mu.Unlock()
	_, _ = io.WriteString(w, "")
}

func TestMCPCallsRecordedWithCost(t *testing.T) {
	fx := setup(t, 0)
	ch := &fakeClickHouse{}
	cs := httptest.NewServer(ch)
	t.Cleanup(cs.Close)
	fx.srv.MCPCalls = events.NewMCPSink(cs.URL, "u", "p", "telemetry", slog.New(slog.NewTextHandler(io.Discard, nil)))
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go fx.srv.MCPCalls.Run(ctx)
	withRegistry(t, fx, bundle.MCPEnforce, servicenow("Approved", searchTool, deleteTool))
	call(fx.public, "POST", "/mcp/servicenow", key, toolCall(1, "kb.search"))
	call(fx.public, "POST", "/mcp/servicenow", key, toolCall(2, "kb.delete"))
	waitFor(t, "mcp_calls rows", func() bool { ch.mu.Lock(); defer ch.mu.Unlock(); return len(ch.rows) >= 2 })
	ch.mu.Lock()
	defer ch.mu.Unlock()
	byTool := map[string]map[string]any{}
	for _, r := range ch.rows {
		byTool[r["tool"].(string)] = r
	}
	ok, blocked := byTool["kb.search"], byTool["kb.delete"]
	if ok["outcome"] != "ok" || ok["cost"] != 0.002 || ok["upstream_status"] != float64(200) || ok["registered"] != float64(1) || ok["server"] != "servicenow" || ok["agent_id"] != agentID {
		t.Fatalf("allowed call row %v", ok)
	}
	if blocked["outcome"] != "blocked" || blocked["decision"] != "deny" || blocked["cost"] != float64(0) || blocked["upstream_status"] != float64(0) {
		t.Fatalf("blocked call row %v", blocked)
	}
}
