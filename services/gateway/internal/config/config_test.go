package config

import (
	"strings"
	"testing"
)

func base(t *testing.T) {
	t.Setenv("INTERNAL_SERVICE_TOKEN", strings.Repeat("x", 40))
	t.Setenv("ALLOW_UNPINNED_BUNDLE_KEY", "true")
}

func TestSecureDefaults(t *testing.T) {
	base(t)
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.ProviderPassthrough || c.OpenFGARequired || c.StreamOutputCheck != "window" || c.StreamWindowChars != 400 {
		t.Fatalf("defaults: passthrough=%v fga=%v stream=%s/%d", c.ProviderPassthrough, c.OpenFGARequired, c.StreamOutputCheck, c.StreamWindowChars)
	}
}

func TestNativeUpstreamsAndMCPAuth(t *testing.T) {
	base(t)
	t.Setenv("GATEWAY_UPSTREAMS_JSON", `[{"name":"bedrock","style":"bedrock","base_url":"https://bedrock-runtime.eu-west-1.amazonaws.com/","region":"eu-west-1"},{"name":"vertex","style":"vertex","base_url":"https://europe-west4-aiplatform.googleapis.com"}]`)
	t.Setenv("MCP_SERVERS", "service-now=https://mcp.example.com/sn")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.Upstreams["bedrock"].BaseURL != "https://bedrock-runtime.eu-west-1.amazonaws.com" || c.Upstreams["vertex"].Style != "vertex" {
		t.Fatalf("upstreams %+v", c.Upstreams)
	}
	if c.MCPAuthEnv["service-now"] != "MCP_AUTH_SERVICE_NOW" {
		t.Fatalf("mcp auth env %v", c.MCPAuthEnv)
	}
}

func TestRejectsInvalidSettings(t *testing.T) {
	for name, kv := range map[string][2]string{
		"bedrock without region": {"GATEWAY_UPSTREAMS_JSON", `[{"name":"b","style":"bedrock","base_url":"https://x"}]`},
		"unknown style":          {"GATEWAY_UPSTREAMS_JSON", `[{"name":"b","style":"grpc","base_url":"https://x"}]`},
		"fga required, no url":   {"OPENFGA_REQUIRED", "true"},
		"vault without auth":     {"VAULT_ADDR", "https://vault:8200"},
		"bad stream mode":        {"STREAM_OUTPUT_CHECK", "sometimes"},
	} {
		t.Run(name, func(t *testing.T) {
			base(t)
			t.Setenv(kv[0], kv[1])
			if _, err := Load(); err == nil {
				t.Fatal("expected an error")
			}
		})
	}
}
