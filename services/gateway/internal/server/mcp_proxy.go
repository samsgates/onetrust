package server

import (
	"context"
	"net/http"
	"sort"
	"strings"
	"time"

	"platform/gateway/internal/bundle"
	"platform/gateway/internal/control"
	"platform/gateway/internal/events"
)

// mcpCall is one tools/call in a request, recorded when the request ends.
type mcpCall struct {
	id, tool, operation  string
	decisionID, decision string
	catalogued           bool
	called               bool   // forwarded to the server
	outcome              string // ok | error | blocked; empty until known
}

// mcpRecorder collects the tools/calls of one MCP request and writes them to telemetry.mcp_calls.
type mcpRecorder struct {
	s          *Server
	t          *bundle.Tenant
	a          *bundle.Agent
	server     string
	reg        *bundle.MCPServer
	trace      string
	parent     string
	delegation *Delegation
	reqBytes   int
	calls      []*mcpCall
	began      time.Time
	status     int
	failed     bool
	out        *countingWriter
	registered uint8
}

func (s *Server) newMCPRecorder(r *http.Request, t *bundle.Tenant, a *bundle.Agent, server string, reg *bundle.MCPServer, reqBytes int) *mcpRecorder {
	rec := &mcpRecorder{s: s, t: t, a: a, server: server, reg: reg, trace: traceID(r), reqBytes: reqBytes}
	if d := delegationFrom(r); d.present() {
		rec.parent = d.Parent
		rec.delegation = d
	}
	if reg != nil {
		rec.registered = 1
	}
	return rec
}

func (m *mcpRecorder) add(id any, tool string, o Outcome) *mcpCall {
	c := &mcpCall{id: idKey(id), tool: tool, decisionID: o.DecisionID, decision: o.Decision}
	if m.reg != nil {
		if tt := m.reg.Tool(tool); tt != nil {
			c.catalogued, c.operation = true, tt.Operation
		}
	}
	if c.operation == "" {
		c.operation = InferOperation(tool)
	}
	m.calls = append(m.calls, c)
	return c
}

func (m *mcpRecorder) start() { m.began = time.Now() }
func (m *mcpRecorder) fail()  { m.failed = true }

// flush writes one row per tools/call and accrues MCP cost against the agent's budget.
func (m *mcpRecorder) flush() {
	if len(m.calls) == 0 {
		return
	}
	var latency uint32
	if !m.began.IsZero() {
		latency = uint32(time.Since(m.began).Milliseconds())
	}
	var respBytes uint32
	if m.out != nil {
		respBytes = uint32(min(m.out.n, 1<<32-1))
	}
	now := time.Now().UTC().Format("2006-01-02 15:04:05.000")
	status := ""
	currency := "USD"
	if m.reg != nil {
		status = m.reg.Status
		if m.reg.Currency != "" {
			currency = m.reg.Currency
		}
	}
	n := uint32(len(m.calls))
	rows := make([]events.MCPCall, 0, len(m.calls))
	var totalCost float64
	for _, c := range m.calls {
		outcome := c.outcome
		if outcome == "" {
			switch {
			case m.failed || m.status >= 400:
				outcome = "error"
			default:
				outcome = "ok"
			}
		}
		row := events.MCPCall{TenantID: m.t.Manifest.TenantID, TS: now, DecisionID: c.decisionID, AgentID: m.a.AgentID, AgentSlug: m.a.Slug, ParentAgentID: m.parent,
			Server: m.server, Tool: c.tool, Operation: c.operation, Registered: m.registered, ServerStatus: status, Decision: c.decision, Outcome: outcome,
			RequestBytes: uint32(m.reqBytes) / n, Currency: currency, TraceID: m.trace}
		if c.catalogued {
			row.Catalogued = 1
		}
		if c.called {
			// The server was called: the round trip, response size and price apply.
			row.UpstreamStatus, row.LatencyMS, row.ResponseBytes = uint16(m.status), latency, respBytes/n
			if m.reg != nil && !m.failed {
				row.Cost = m.reg.Price(c.tool)
				totalCost += row.Cost
			}
		}
		rows = append(rows, row)
	}
	if totalCost > 0 && m.s.Store != nil {
		m.s.Store.Accrue(billTo(m.t, m.a, m.delegation).AgentID, totalCost)
	}
	if m.s.MCPCalls.Enabled() {
		m.s.MCPCalls.Add(rows...)
	}
}

// countingWriter counts response bytes and keeps flushing for streamed responses.
type countingWriter struct {
	http.ResponseWriter
	n int64
}

func (c *countingWriter) Write(b []byte) (int, error) {
	k, err := c.ResponseWriter.Write(b)
	c.n += int64(k)
	return k, err
}

func (c *countingWriter) Flush() {
	if f, ok := c.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func toolCallName(c map[string]any) (string, map[string]any) {
	params, _ := c["params"].(map[string]any)
	name, _ := params["name"].(string)
	return name, params
}

func firstID(calls []map[string]any) any {
	if len(calls) == 1 {
		return calls[0]["id"]
	}
	return nil
}

// reportMCPServer tells the control plane an agent used an unregistered server (rate limited).
func (s *Server) reportMCPServer(t *bundle.Tenant, a *bundle.Agent, server string, calls []map[string]any) {
	if s.Engine.Ctl == nil || !s.Engine.allowRelay("mcp_server:"+t.Manifest.TenantID+":"+server+":"+a.AgentID, 10*time.Minute) {
		return
	}
	agent := a.AgentID
	items := []control.MCPSighting{{Server: server, AgentID: &agent, Calls: len(calls)}}
	if ep, ok := s.Cfg.MCPServers[server]; ok {
		items[0].Endpoint = &ep
	}
	for _, c := range calls {
		if c["method"] == "tools/call" {
			if name, _ := toolCallName(c); name != "" && len(items) < 50 {
				n := name
				items = append(items, control.MCPSighting{Server: server, AgentID: &agent, Tool: &n})
			}
		}
	}
	tenantID := t.Manifest.TenantID
	go s.Engine.post(func(ctx context.Context) error { return s.Engine.Ctl.MCPSightings(ctx, tenantID, items) })
}

// reportMCPTool tells the control plane a registered server was asked for an uncatalogued tool.
func (s *Server) reportMCPTool(t *bundle.Tenant, a *bundle.Agent, server, tool string) {
	if s.Engine.Ctl == nil || tool == "" || !s.Engine.allowRelay("mcp_tool:"+t.Manifest.TenantID+":"+server+":"+tool, time.Hour) {
		return
	}
	agent, name, tenantID := a.AgentID, tool, t.Manifest.TenantID
	go s.Engine.post(func(ctx context.Context) error {
		return s.Engine.Ctl.MCPSightings(ctx, tenantID, []control.MCPSighting{{Server: server, AgentID: &agent, Tool: &name, Calls: 1}})
	})
}

// mcpToolsList catalogues a tools/list result in the registry (when its definitions changed or
// at most hourly) and, in enforce mode, hides tools the agent may not call. It reports whether
// it changed the message.
func (s *Server) mcpToolsList(t *bundle.Tenant, a *bundle.Agent, server string, reg *bundle.MCPServer, mode string, rm map[string]any) bool {
	result, _ := rm["result"].(map[string]any)
	list, _ := result["tools"].([]any)
	if result == nil || list == nil {
		return false
	}
	seen := make([]control.MCPToolSeen, 0, len(list))
	digests := make([]string, 0, len(list))
	kept := make([]any, 0, len(list))
	for _, it := range list {
		tool, ok := it.(map[string]any)
		if !ok {
			continue
		}
		name, _ := tool["name"].(string)
		if name == "" {
			continue
		}
		d := toolDefinitionHash(tool)
		desc, _ := tool["description"].(string)
		schema, _ := tool["inputSchema"].(map[string]any)
		ann, _ := tool["annotations"].(map[string]any)
		seen = append(seen, control.MCPToolSeen{Name: name, Description: desc, InputSchema: schema, Annotations: ann, SHA256: d})
		digests = append(digests, name+"="+d)
		if mode != bundle.MCPEnforce || reg == nil || listedToolAllowed(reg, name, d) {
			kept = append(kept, it)
		}
	}
	if s.Engine.Ctl != nil && len(seen) > 0 {
		sort.Strings(digests)
		key := "mcp_list:" + t.Manifest.TenantID + ":" + server + ":" + shortHash(strings.Join(digests, ","))
		if s.Engine.allowRelay(key, time.Hour) {
			tenantID := t.Manifest.TenantID
			if reg != nil {
				go s.Engine.post(func(ctx context.Context) error { return s.Engine.Ctl.MCPToolsSeen(ctx, tenantID, server, seen) })
			} else {
				// Unregistered server (monitor mode): its tools become part of the sighting.
				agent := a.AgentID
				items := make([]control.MCPSighting, 0, min(len(seen), 100))
				for i := range seen[:min(len(seen), 100)] {
					n := seen[i].Name
					items = append(items, control.MCPSighting{Server: server, AgentID: &agent, Tool: &n})
				}
				go s.Engine.post(func(ctx context.Context) error { return s.Engine.Ctl.MCPSightings(ctx, tenantID, items) })
			}
		}
	}
	if len(kept) == len(list) {
		return false
	}
	result["tools"] = kept
	return true
}
