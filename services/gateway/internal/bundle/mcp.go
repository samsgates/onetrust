package bundle

// MCP server registry carried in the signed bundle. The gateway lets calls through only to
// servers whose status is Approved or Restricted, and only to tools whose own status is Approved
// (Restricted servers: read tools only). Tools not in the catalogue are refused unless the server
// allows unlisted tools.

// MCPServer is one registered MCP server. Slug is the gateway path name (/mcp/<slug>).
type MCPServer struct {
	ServerID      string    `json:"server_id"`
	Slug          string    `json:"slug"`
	Name          string    `json:"name"`
	Status        string    `json:"status"`
	RiskTier      int       `json:"risk_tier"`
	Endpoint      string    `json:"endpoint"`
	AuthMode      string    `json:"auth_mode"`
	UnlistedTools string    `json:"unlisted_tools"`
	PricePerCall  float64   `json:"price_per_call"`
	Currency      string    `json:"currency"`
	DataClasses   []string  `json:"data_classes"`
	Tools         []MCPTool `json:"tools"`

	byName map[string]*MCPTool
}

// MCPTool is one catalogued tool of a server.
type MCPTool struct {
	Name             string  `json:"name"`
	Status           string  `json:"status"`
	Operation        string  `json:"operation"`
	Risk             string  `json:"risk"`
	RequiresApproval bool    `json:"requires_approval"`
	PricePerCall     float64 `json:"price_per_call"`
	DefinitionSHA256 string  `json:"definition_sha256"`
}

// MCP enforcement modes (tenant setting mcp_enforcement).
const (
	MCPEnforce = "enforce" // only approved servers and tools
	MCPMonitor = "monitor" // allow, record and discover
	MCPOff     = "off"     // registry not consulted
)

// Callable reports whether the gateway may forward calls to the server.
func (s *MCPServer) Callable() bool { return s.Status == "Approved" || s.Status == "Restricted" }

// Tool finds a catalogued tool by its name on the server.
func (s *MCPServer) Tool(name string) *MCPTool {
	if s.byName == nil {
		return nil
	}
	return s.byName[name]
}

// Price is the per-call price of a tool on this server (catalogued or not).
func (s *MCPServer) Price(tool string) float64 {
	if t := s.Tool(tool); t != nil {
		return t.PricePerCall
	}
	return s.PricePerCall
}

func (s *MCPServer) index() {
	s.byName = make(map[string]*MCPTool, len(s.Tools))
	for i := range s.Tools {
		s.byName[s.Tools[i].Name] = &s.Tools[i]
	}
}

// MCPMode is the tenant's MCP enforcement mode. A bundle from a control plane without the MCP
// registry carries none, and then the registry is not consulted.
func (t *Tenant) MCPMode() string {
	switch t.Manifest.MCPEnforcement {
	case MCPEnforce, MCPMonitor:
		return t.Manifest.MCPEnforcement
	}
	return MCPOff
}

// MCPServer finds a registered server by slug.
func (t *Tenant) MCPServer(slug string) *MCPServer {
	if t.MCP == nil {
		return nil
	}
	return t.MCP[slug]
}
