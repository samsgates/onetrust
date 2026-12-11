// Package config reads the gateway's settings from the environment. No secret has a default.
package config

import (
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

type Upstream struct {
	Name string `json:"name"`
	// Style is the wire format: openai (OpenAI, Azure OpenAI, Vertex and Bedrock OpenAI-compatible endpoints) or anthropic.
	Style   string `json:"style"`
	BaseURL string `json:"base_url"`
	// APIKeyEnv names the environment variable that holds the provider key. When empty the
	// caller's own provider credential (x-provider-authorization header) is forwarded.
	APIKeyEnv string `json:"api_key_env,omitempty"`
	// AuthHeader is the header the provider expects: authorization (Bearer), api-key (Azure) or x-api-key (Anthropic).
	AuthHeader string `json:"auth_header,omitempty"`
}

type Config struct {
	ListenAddr          string
	InternalListenAddr  string
	APIURL              string
	InternalToken       string
	BundlePublicKeyPEM  string
	BundleRefresh       time.Duration
	DirectoryRefresh    time.Duration
	ClickHouseURL       string
	ClickHouseUser      string
	ClickHousePassword  string
	ClickHouseDatabase  string
	OpenFGAURL          string
	OpenFGAStoreID      string
	OpenFGAModelID      string
	OpenFGAToken        string
	FGACacheTTL         time.Duration
	Upstreams           map[string]Upstream
	MCPServers          map[string]string
	MaxBodyBytes        int64
	UpstreamTimeout     time.Duration
	RecordDecisionInput bool
	GatewayID           string
	LogLevel            string
}

// env reads NAME, or the file named by NAME_FILE (Docker and Kubernetes secrets).
func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	if f := os.Getenv(k + "_FILE"); f != "" {
		if b, err := os.ReadFile(f); err == nil {
			return strings.TrimRight(string(b), "\r\n")
		}
	}
	return d
}

func dur(k string, def time.Duration) time.Duration {
	if v := os.Getenv(k); v != "" {
		if d, err := time.ParseDuration(v); err == nil {
			return d
		}
	}
	return def
}

// DefaultUpstreams covers the public provider endpoints. Override with GATEWAY_UPSTREAMS_JSON.
func DefaultUpstreams() map[string]Upstream {
	return map[string]Upstream{
		"openai":    {Name: "openai", Style: "openai", BaseURL: "https://api.openai.com", APIKeyEnv: "OPENAI_API_KEY", AuthHeader: "authorization"},
		"anthropic": {Name: "anthropic", Style: "anthropic", BaseURL: "https://api.anthropic.com", APIKeyEnv: "ANTHROPIC_API_KEY", AuthHeader: "x-api-key"},
	}
}

// Load reads and validates the configuration.
func Load() (*Config, error) {
	c := &Config{
		ListenAddr:          env("GATEWAY_LISTEN_ADDR", ":8443"),
		InternalListenAddr:  env("GATEWAY_INTERNAL_LISTEN_ADDR", ":8081"),
		APIURL:              strings.TrimRight(env("API_INTERNAL_URL", "http://api:8080"), "/"),
		InternalToken:       env("INTERNAL_SERVICE_TOKEN", ""),
		BundlePublicKeyPEM:  os.Getenv("BUNDLE_PUBLIC_KEY_PEM"),
		BundleRefresh:       dur("BUNDLE_REFRESH_INTERVAL", 30*time.Second),
		DirectoryRefresh:    dur("DIRECTORY_REFRESH_INTERVAL", 5*time.Minute),
		ClickHouseURL:       strings.TrimRight(os.Getenv("CLICKHOUSE_URL"), "/"),
		ClickHouseUser:      env("CLICKHOUSE_USER", "default"),
		ClickHousePassword:  env("CLICKHOUSE_PASSWORD", ""),
		ClickHouseDatabase:  env("CLICKHOUSE_DATABASE", "telemetry"),
		OpenFGAURL:          strings.TrimRight(os.Getenv("OPENFGA_API_URL"), "/"),
		OpenFGAStoreID:      os.Getenv("OPENFGA_STORE_ID"),
		OpenFGAModelID:      os.Getenv("OPENFGA_MODEL_ID"),
		OpenFGAToken:        env("OPENFGA_API_TOKEN", ""),
		FGACacheTTL:         dur("FGA_CACHE_TTL", 60*time.Second),
		UpstreamTimeout:     dur("UPSTREAM_TIMEOUT", 300*time.Second),
		RecordDecisionInput: env("RECORD_DECISION_INPUT", "true") == "true",
		GatewayID:           env("GATEWAY_ID", hostname()),
		LogLevel:            env("LOG_LEVEL", "info"),
		Upstreams:           DefaultUpstreams(),
		MCPServers:          map[string]string{},
	}
	if f := os.Getenv("BUNDLE_PUBLIC_KEY_FILE"); f != "" && c.BundlePublicKeyPEM == "" {
		b, err := os.ReadFile(f)
		if err != nil {
			return nil, fmt.Errorf("BUNDLE_PUBLIC_KEY_FILE: %w", err)
		}
		c.BundlePublicKeyPEM = string(b)
	}
	mb, err := strconv.ParseInt(env("MAX_BODY_BYTES", "10485760"), 10, 64)
	if err != nil {
		return nil, fmt.Errorf("MAX_BODY_BYTES: %w", err)
	}
	c.MaxBodyBytes = mb
	if raw := os.Getenv("GATEWAY_UPSTREAMS_JSON"); raw != "" {
		var list []Upstream
		if err := json.Unmarshal([]byte(raw), &list); err != nil {
			return nil, fmt.Errorf("GATEWAY_UPSTREAMS_JSON: %w", err)
		}
		for _, u := range list {
			if u.Name == "" || u.BaseURL == "" || (u.Style != "openai" && u.Style != "anthropic") {
				return nil, fmt.Errorf("GATEWAY_UPSTREAMS_JSON: each upstream needs name, base_url and style openai|anthropic")
			}
			if u.AuthHeader == "" {
				u.AuthHeader = "authorization"
			}
			u.BaseURL = strings.TrimRight(u.BaseURL, "/")
			c.Upstreams[u.Name] = u
		}
	}
	// MCP_SERVERS=servicenow=https://mcp.example.com/sn,jira=https://...
	for _, pair := range strings.Split(os.Getenv("MCP_SERVERS"), ",") {
		pair = strings.TrimSpace(pair)
		if pair == "" {
			continue
		}
		k, v, ok := strings.Cut(pair, "=")
		if !ok {
			return nil, fmt.Errorf("MCP_SERVERS: expected name=url pairs")
		}
		c.MCPServers[strings.TrimSpace(k)] = strings.TrimRight(strings.TrimSpace(v), "/")
	}
	if len(c.InternalToken) < 32 {
		return nil, fmt.Errorf("INTERNAL_SERVICE_TOKEN must be set (at least 32 characters)")
	}
	if c.BundlePublicKeyPEM == "" && env("ALLOW_UNPINNED_BUNDLE_KEY", "false") != "true" {
		return nil, fmt.Errorf("BUNDLE_PUBLIC_KEY_PEM or BUNDLE_PUBLIC_KEY_FILE must be set; the gateway only loads bundles signed by a pinned key")
	}
	return c, nil
}

func hostname() string {
	h, err := os.Hostname()
	if err != nil {
		return "gateway"
	}
	return h
}
