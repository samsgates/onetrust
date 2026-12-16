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
	// Style is the wire format: openai (OpenAI, Azure OpenAI, Vertex and Bedrock OpenAI-compatible
	// endpoints), anthropic, bedrock (native Converse and InvokeModel, SigV4-signed) or vertex
	// (native Gemini generateContent with a Google OAuth token).
	Style   string `json:"style"`
	BaseURL string `json:"base_url"`
	// APIKeyEnv names the environment variable that holds a gateway-wide provider key. Per-tenant
	// keys come from Vault (see package creds). The caller's own x-provider-authorization header is
	// forwarded only when passthrough is enabled for the gateway and the tenant.
	APIKeyEnv string `json:"api_key_env,omitempty"`
	// AuthHeader is the header the provider expects: authorization (Bearer), api-key (Azure) or x-api-key (Anthropic).
	AuthHeader string `json:"auth_header,omitempty"`
	// NoAuth marks an upstream that needs no credential (a self-hosted model server). Without
	// it, a call for which the gateway holds no credential is refused.
	NoAuth bool `json:"no_auth,omitempty"`
	// Region is the AWS region for the bedrock style (SigV4 scope).
	Region string `json:"region,omitempty"`
}

// ValidStyle reports whether the gateway can proxy the wire format.
func ValidStyle(s string) bool {
	switch s {
	case "openai", "anthropic", "bedrock", "vertex":
		return true
	}
	return false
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
	// ProviderPassthrough allows forwarding a caller's x-provider-authorization header when the
	// gateway holds no credential. Off by default; tenants must also opt in.
	ProviderPassthrough bool
	// OpenFGARequired makes the relationship check mandatory: the gateway refuses to start
	// without OpenFGA and fails closed for every tier when a check errors.
	OpenFGARequired bool
	Vault           VaultSettings
	// StreamOutputCheck is how streamed (SSE) responses get output policies: window (default),
	// buffer (hold the whole stream), or off.
	StreamOutputCheck string
	StreamWindowChars int
	MCPAuthEnv        map[string]string
	// MCPRegistryEndpoints lets the gateway call a registered server at the endpoint URL in the
	// signed bundle when MCP_SERVERS does not name it. On by default; MCP_SERVERS always wins.
	MCPRegistryEndpoints bool
	// MCPRegistryPublicOnly blocks private/loopback registry MCP endpoints (enabled by Load unless
	// ALLOW_PRIVATE_MCP_ENDPOINTS=true).
	MCPRegistryPublicOnly bool
	// Moderation is the hosted moderation model the output shield calls for harmful content and
	// jailbreaks. Empty URL: no model; the shield then checks attack code only.
	Moderation ModerationSettings
}

// ModerationSettings configure the output shield's hosted moderation model.
type ModerationSettings struct {
	URL      string        // OpenAI-compatible endpoint, e.g. https://api.openai.com/v1/moderations
	Model    string        // e.g. omni-moderation-latest
	APIKey   string        // MODERATION_API_KEY or MODERATION_API_KEY_FILE
	Timeout  time.Duration // per call, default 2s
	MaxChars int           // text sent per call, default 20000
}

// VaultSettings configure per-tenant provider keys from HashiCorp Vault (KV v2).
type VaultSettings struct {
	Addr      string
	Token     string
	Namespace string
	Mount     string
	Path      string
	K8sRole   string
	K8sMount  string
	CacheTTL  time.Duration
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
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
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
		ListenAddr:           env("GATEWAY_LISTEN_ADDR", ":8443"),
		InternalListenAddr:   env("GATEWAY_INTERNAL_LISTEN_ADDR", ":8081"),
		APIURL:               strings.TrimRight(env("API_INTERNAL_URL", "http://api:8080"), "/"),
		InternalToken:        env("INTERNAL_SERVICE_TOKEN", ""),
		BundlePublicKeyPEM:   os.Getenv("BUNDLE_PUBLIC_KEY_PEM"),
		BundleRefresh:        dur("BUNDLE_REFRESH_INTERVAL", 30*time.Second),
		DirectoryRefresh:     dur("DIRECTORY_REFRESH_INTERVAL", 5*time.Minute),
		ClickHouseURL:        strings.TrimRight(os.Getenv("CLICKHOUSE_URL"), "/"),
		ClickHouseUser:       env("CLICKHOUSE_USER", "default"),
		ClickHousePassword:   env("CLICKHOUSE_PASSWORD", ""),
		ClickHouseDatabase:   env("CLICKHOUSE_DATABASE", "telemetry"),
		OpenFGAURL:           strings.TrimRight(os.Getenv("OPENFGA_API_URL"), "/"),
		OpenFGAStoreID:       os.Getenv("OPENFGA_STORE_ID"),
		OpenFGAModelID:       os.Getenv("OPENFGA_MODEL_ID"),
		OpenFGAToken:         env("OPENFGA_API_TOKEN", ""),
		FGACacheTTL:          dur("FGA_CACHE_TTL", 60*time.Second),
		UpstreamTimeout:      dur("UPSTREAM_TIMEOUT", 300*time.Second),
		RecordDecisionInput:  env("RECORD_DECISION_INPUT", "true") == "true",
		GatewayID:            env("GATEWAY_ID", hostname()),
		LogLevel:             env("LOG_LEVEL", "info"),
		Upstreams:            DefaultUpstreams(),
		MCPServers:           map[string]string{},
		MCPAuthEnv:           map[string]string{},
		ProviderPassthrough:  env("PROVIDER_PASSTHROUGH", "false") == "true",
		OpenFGARequired:      env("OPENFGA_REQUIRED", "false") == "true",
		StreamOutputCheck:    env("STREAM_OUTPUT_CHECK", "window"),
		MCPRegistryEndpoints: env("MCP_REGISTRY_ENDPOINTS", "true") == "true",
		Moderation: ModerationSettings{URL: strings.TrimSpace(env("MODERATION_URL", "")), Model: env("MODERATION_MODEL", ""),
			APIKey: env("MODERATION_API_KEY", ""), Timeout: dur("MODERATION_TIMEOUT", 2*time.Second), MaxChars: 20000},
		MCPRegistryPublicOnly: env("ALLOW_PRIVATE_MCP_ENDPOINTS", "false") != "true",
		Vault: VaultSettings{
			Addr: strings.TrimRight(env("VAULT_ADDR", ""), "/"), Token: env("VAULT_TOKEN", ""), Namespace: env("VAULT_NAMESPACE", ""),
			Mount: env("VAULT_KV_MOUNT", "secret"), Path: env("VAULT_PROVIDER_PATH", "agent-gateway/providers"),
			K8sRole: env("VAULT_K8S_ROLE", ""), K8sMount: env("VAULT_K8S_MOUNT", "kubernetes"), CacheTTL: dur("VAULT_CACHE_TTL", 5*time.Minute),
		},
	}
	switch c.StreamOutputCheck {
	case "window", "buffer", "off":
	default:
		return nil, fmt.Errorf("STREAM_OUTPUT_CHECK must be window, buffer or off")
	}
	wc, err := strconv.Atoi(env("STREAM_WINDOW_CHARS", "400"))
	if err != nil || wc < 32 {
		return nil, fmt.Errorf("STREAM_WINDOW_CHARS must be a number of at least 32")
	}
	c.StreamWindowChars = wc
	if f := os.Getenv("BUNDLE_PUBLIC_KEY_FILE"); f != "" && c.BundlePublicKeyPEM == "" {
		b, err := os.ReadFile(f)
		if err != nil {
			return nil, fmt.Errorf("BUNDLE_PUBLIC_KEY_FILE: %w", err)
		}
		c.BundlePublicKeyPEM = string(b)
	}
	mb, err := strconv.ParseInt(env("MAX_BODY_BYTES", "10485760"), 10, 64)
	if err != nil || mb <= 0 {
		return nil, fmt.Errorf("MAX_BODY_BYTES must be a positive integer")
	}
	c.MaxBodyBytes = mb
	if raw := os.Getenv("GATEWAY_UPSTREAMS_JSON"); raw != "" {
		var list []Upstream
		if err := json.Unmarshal([]byte(raw), &list); err != nil {
			return nil, fmt.Errorf("GATEWAY_UPSTREAMS_JSON: %w", err)
		}
		for _, u := range list {
			if u.Name == "" || u.BaseURL == "" || !ValidStyle(u.Style) {
				return nil, fmt.Errorf("GATEWAY_UPSTREAMS_JSON: each upstream needs name, base_url and style openai|anthropic|bedrock|vertex")
			}
			if u.Style == "bedrock" && u.Region == "" {
				return nil, fmt.Errorf("GATEWAY_UPSTREAMS_JSON: bedrock upstream %s needs region", u.Name)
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
		name := strings.TrimSpace(k)
		c.MCPServers[name] = strings.TrimRight(strings.TrimSpace(v), "/")
		// A gateway-wide credential for the MCP server: MCP_AUTH_<NAME> (or _FILE).
		c.MCPAuthEnv[name] = "MCP_AUTH_" + strings.ToUpper(strings.NewReplacer("-", "_", ".", "_").Replace(name))
	}
	if c.OpenFGARequired && (c.OpenFGAURL == "" || c.OpenFGAStoreID == "") {
		return nil, fmt.Errorf("OPENFGA_REQUIRED=true needs OPENFGA_API_URL and OPENFGA_STORE_ID")
	}
	if c.Vault.Addr != "" && c.Vault.Token == "" && c.Vault.K8sRole == "" {
		return nil, fmt.Errorf("VAULT_ADDR is set: also set VAULT_TOKEN or VAULT_K8S_ROLE")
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
