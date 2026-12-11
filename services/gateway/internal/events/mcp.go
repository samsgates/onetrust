package events

import "log/slog"

// MCPCall matches telemetry.mcp_calls: one row per MCP tools/call through the gateway, allowed
// or not, with the upstream outcome, latency, payload sizes and the per-call price from the registry.
type MCPCall struct {
	TenantID       string  `json:"tenant_id"`
	TS             string  `json:"ts"`
	DecisionID     string  `json:"decision_id"`
	AgentID        string  `json:"agent_id"`
	AgentSlug      string  `json:"agent_slug"`
	ParentAgentID  string  `json:"parent_agent_id"`
	Server         string  `json:"server"`
	Tool           string  `json:"tool"`
	Operation      string  `json:"operation"`
	Registered     uint8   `json:"registered"`      // server is in the registry
	Catalogued     uint8   `json:"catalogued"`      // tool is in the server's catalogue
	ServerStatus   string  `json:"server_status"`   // registry status at call time ('' when unregistered)
	Decision       string  `json:"decision"`        // final gateway decision for the call
	Outcome        string  `json:"outcome"`         // ok | error | blocked
	UpstreamStatus uint16  `json:"upstream_status"` // HTTP status from the MCP server (0 when not called)
	LatencyMS      uint32  `json:"latency_ms"`      // upstream round trip including the output check
	RequestBytes   uint32  `json:"request_bytes"`
	ResponseBytes  uint32  `json:"response_bytes"`
	Cost           float64 `json:"cost"`
	Currency       string  `json:"currency"`
	TraceID        string  `json:"trace_id"`
}

// MCPSink writes MCP call records.
type MCPSink = Queue[MCPCall]

func NewMCPSink(chURL, user, password, database string, log *slog.Logger) *MCPSink {
	return NewQueue[MCPCall](chURL, user, password, database, "mcp_calls", log)
}
