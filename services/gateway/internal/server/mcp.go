package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"

	"platform/gateway/internal/bundle"
	"platform/gateway/internal/policy"
)

// MCP registry checks. A tool call on an MCP server passes only when the server is registered
// and callable (Approved, or Restricted for read tools) and the tool is approved in its catalogue.
// In monitor mode the same findings are recorded as monitored decisions and the call proceeds.

// mcpResult is what the registry says about one tool call.
type mcpResult struct {
	Server     *bundle.MCPServer
	Tool       *bundle.MCPTool
	ToolName   string // the tool's name on its server
	Enforced   []policy.Decision
	Monitored  []policy.Decision
	Input      map[string]any
	Registered bool
}

// resolveMCP fills req.MCPServer for a tool named "<slug>.<tool>" on a registered server when the
// caller did not say, so SDK checks through /v1/decide are governed like proxied calls.
func resolveMCP(t *bundle.Tenant, req *DecideRequest) {
	if req.MCPServer != "" || req.Phase != "tool_call" || t.MCPMode() == bundle.MCPOff {
		return
	}
	if i := strings.IndexByte(req.Action.Tool, '.'); i > 0 && t.MCPServer(req.Action.Tool[:i]) != nil {
		req.MCPServer = req.Action.Tool[:i]
	}
}

// mcpCheck evaluates the registry for a tool call. It sets the operation from the catalogue
// when the caller gave none.
func mcpCheck(t *bundle.Tenant, req *DecideRequest) *mcpResult {
	if req.MCPServer == "" || (req.Phase != "tool_call" && req.Phase != "output") {
		return nil
	}
	mode := t.MCPMode()
	if mode == bundle.MCPOff {
		return nil
	}
	res := &mcpResult{ToolName: strings.TrimPrefix(req.Action.Tool, req.MCPServer+".")}
	s := t.MCPServer(req.MCPServer)
	res.Server = s
	res.Registered = s != nil
	var deny []policy.Decision
	add := func(result, rule, reason string) { deny = append(deny, builtin(result, rule, reason)) }
	if s == nil {
		add("deny", "mcp_server_unregistered", "The MCP server "+req.MCPServer+" is not registered")
	} else {
		res.Tool = s.Tool(res.ToolName)
		if res.Tool != nil && res.Tool.Operation != "" {
			// Always enforce the catalogued operation so caller _meta cannot downgrade a write to read.
			req.Action.Operation = res.Tool.Operation
		}
		if req.Phase == "tool_call" {
			if !s.Callable() {
				add("deny", "mcp_server_"+strings.ToLower(s.Status), "The MCP server "+s.Slug+" is "+strings.ToLower(s.Status)+" in the registry")
			}
			switch {
			case res.Tool == nil && s.UnlistedTools != "allow":
				add("deny", "mcp_tool_not_catalogued", "The tool "+res.ToolName+" is not in the approved catalogue of "+s.Slug)
			case res.Tool != nil && res.Tool.Status == "Blocked":
				add("deny", "mcp_tool_blocked", "The tool "+res.ToolName+" is blocked in the registry")
			case res.Tool != nil && res.Tool.Status != "Approved":
				add("deny", "mcp_tool_not_approved", "The tool "+res.ToolName+" is waiting for approval")
			}
			op := req.Action.Operation
			if op == "" {
				op = InferOperation(res.ToolName)
			}
			if s.Status == "Restricted" && op == "write" {
				add("deny", "mcp_server_restricted", "The MCP server "+s.Slug+" is restricted to read-only tools")
			}
			if res.Tool != nil && res.Tool.RequiresApproval {
				add("require_approval", "mcp_tool_requires_approval", "Every call of "+s.Slug+"."+res.ToolName+" needs a person's approval")
			}
		}
	}
	if mode == bundle.MCPMonitor {
		for i := range deny {
			deny[i].Mode = "monitor"
		}
		res.Monitored = deny
	} else {
		res.Enforced = deny
	}
	in := map[string]any{"server": req.MCPServer, "tool": res.ToolName, "registered": res.Registered, "catalogued": res.Tool != nil, "mode": mode}
	if s != nil {
		in["server_status"] = s.Status
		in["server_risk_tier"] = s.RiskTier
		in["server_data_classes"] = nonNilStrings(s.DataClasses)
	}
	if res.Tool != nil {
		in["tool_status"] = res.Tool.Status
		in["tool_risk"] = res.Tool.Risk
		in["tool_operation"] = res.Tool.Operation
	}
	res.Input = in
	return res
}

// toolDefinitionHash is the digest of a tool definition from tools/list: name, description,
// input schema and annotations. encoding/json sorts map keys, so the digest is stable.
func toolDefinitionHash(tool map[string]any) string {
	def := map[string]any{"name": tool["name"], "description": tool["description"], "inputSchema": tool["inputSchema"], "annotations": tool["annotations"]}
	b, _ := json.Marshal(def)
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// listedToolAllowed reports whether a tool from tools/list may be shown to the agent: approved
// in the catalogue with the approved definition, or uncatalogued on a server that allows that.
func listedToolAllowed(s *bundle.MCPServer, name, digest string) bool {
	tool := s.Tool(name)
	if tool == nil {
		return s.UnlistedTools == "allow"
	}
	if tool.Status != "Approved" {
		return false
	}
	if s.Status == "Restricted" && tool.Operation == "write" {
		return false
	}
	return tool.DefinitionSHA256 == "" || tool.DefinitionSHA256 == digest
}

func shortHash(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:8])
}
