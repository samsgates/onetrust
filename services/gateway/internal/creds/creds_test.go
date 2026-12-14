package creds

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type mapFetcher struct {
	data  map[string]map[string]string
	calls atomic.Int32
	err   error
}

func (m *mapFetcher) Read(_ context.Context, p string) (map[string]string, error) {
	m.calls.Add(1)
	if m.err != nil {
		return nil, m.err
	}
	return m.data[p], nil
}

func TestResolveOrderAndPassthroughOffByDefault(t *testing.T) {
	f := &mapFetcher{data: map[string]map[string]string{
		"p/acme/openai":       {"api_key": "sk-acme"},
		"p/_shared/anthropic": {"api_key": "sk-shared"},
	}}
	r := NewResolver(f, "p", time.Minute, false)
	r.Getenv = func(k string) string { return map[string]string{"AZ_KEY": "az-env"}[k] }
	ctx := context.Background()
	if v, src, err := r.Resolve(ctx, Request{TenantSlug: "acme", Name: "openai", EnvVar: "AZ_KEY"}); err != nil || v != "sk-acme" || src != SourceVault {
		t.Fatalf("tenant key: %q %s %v", v, src, err)
	}
	if v, src, _ := r.Resolve(ctx, Request{TenantSlug: "acme", Name: "anthropic"}); v != "sk-shared" || src != SourceVault {
		t.Fatalf("shared key: %q %s", v, src)
	}
	if v, src, _ := r.Resolve(ctx, Request{TenantSlug: "acme", Name: "azure", EnvVar: "AZ_KEY"}); v != "az-env" || src != SourceEnv {
		t.Fatalf("env key: %q %s", v, src)
	}
	// No credential anywhere: the caller's key is NOT used unless both switches are on.
	_, _, err := r.Resolve(ctx, Request{TenantSlug: "acme", Name: "other", CallerCredential: "Bearer sk-caller", TenantAllowsPassthrough: true})
	if !errors.Is(err, ErrNoCredential) {
		t.Fatalf("passthrough should be off by default: %v", err)
	}
	r.AllowPass = true
	if _, _, err := r.Resolve(ctx, Request{TenantSlug: "acme", Name: "other", CallerCredential: "Bearer sk-caller"}); !errors.Is(err, ErrNoCredential) {
		t.Fatalf("tenant did not opt in: %v", err)
	}
	if v, src, _ := r.Resolve(ctx, Request{TenantSlug: "acme", Name: "other", CallerCredential: "Bearer sk-caller", TenantAllowsPassthrough: true}); v != "sk-caller" || src != SourcePassthrough {
		t.Fatalf("passthrough: %q %s", v, src)
	}
}

func TestVaultCacheAndRotation(t *testing.T) {
	f := &mapFetcher{data: map[string]map[string]string{"p/acme/openai": {"api_key": "old"}}}
	r := NewResolver(f, "p", time.Hour, false)
	ctx := context.Background()
	q := Request{TenantSlug: "acme", Name: "openai"}
	_, _, _ = r.Resolve(ctx, q)
	_, _, _ = r.Resolve(ctx, q)
	if f.calls.Load() != 1 {
		t.Fatalf("expected one vault read, got %d", f.calls.Load())
	}
	f.data["p/acme/openai"] = map[string]string{"api_key": "new"}
	if v, _, _ := r.Resolve(ctx, q); v != "old" {
		t.Fatalf("cached value expected, got %s", v)
	}
	r.Invalidate("acme", "openai") // what the proxy does after a 401
	if v, _, _ := r.Resolve(ctx, q); v != "new" {
		t.Fatalf("rotated value expected, got %s", v)
	}
}

func TestVaultOutageDoesNotFallBackToCaller(t *testing.T) {
	f := &mapFetcher{err: errors.New("down")}
	r := NewResolver(f, "p", time.Minute, true)
	r.Getenv = func(string) string { return "" }
	if _, _, err := r.Resolve(context.Background(), Request{TenantSlug: "a", Name: "openai", CallerCredential: "sk", TenantAllowsPassthrough: true}); err == nil || errors.Is(err, ErrNoCredential) {
		t.Fatalf("expected store error, got %v", err)
	}
}

func TestVaultClientKubernetesLoginAndKVRead(t *testing.T) {
	var logins atomic.Int32
	vs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/auth/kubernetes/login":
			logins.Add(1)
			var b map[string]string
			_ = json.NewDecoder(r.Body).Decode(&b)
			if b["role"] != "gateway" || b["jwt"] != "sa-jwt" {
				w.WriteHeader(400)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"auth": map[string]any{"client_token": "hvs.1", "lease_duration": 3600}})
		case r.URL.Path == "/v1/secret/data/agent-gateway/providers/acme/openai":
			if r.Header.Get("X-Vault-Token") != "hvs.1" || r.Header.Get("X-Vault-Namespace") != "ns1" {
				w.WriteHeader(403)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"data": map[string]any{"api_key": "sk-from-vault"}, "metadata": map[string]any{"version": 3}}})
		default:
			w.WriteHeader(404)
		}
	}))
	defer vs.Close()
	jwt := filepath.Join(t.TempDir(), "token")
	_ = os.WriteFile(jwt, []byte("sa-jwt\n"), 0o600)
	v, err := NewVault(VaultConfig{Addr: vs.URL, Namespace: "ns1", K8sRole: "gateway", JWTPath: jwt})
	if err != nil {
		t.Fatal(err)
	}
	got, err := v.Read(context.Background(), "agent-gateway/providers/acme/openai")
	if err != nil || got["api_key"] != "sk-from-vault" {
		t.Fatalf("read: %v %v", got, err)
	}
	missing, err := v.Read(context.Background(), "agent-gateway/providers/acme/nothing")
	if err != nil || missing != nil {
		t.Fatalf("missing path: %v %v", missing, err)
	}
	if logins.Load() != 1 {
		t.Fatalf("expected a single login, got %d", logins.Load())
	}
}

// AWS SigV4 test suite vector "get-vanilla".
func TestSignV4Vector(t *testing.T) {
	req, _ := http.NewRequest("GET", "https://example.amazonaws.com/", nil)
	SignV4(req, nil, AWSCredentials{AccessKeyID: "AKIDEXAMPLE", SecretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY"}, "us-east-1", "service",
		time.Date(2015, 8, 30, 12, 36, 0, 0, time.UTC))
	want := "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
	if got := req.Header.Get("authorization"); got != want {
		t.Fatalf("signature\n got %s\nwant %s", got, want)
	}
}

func TestParseAWS(t *testing.T) {
	if c, ok := ParseAWS("AKIAEXAMPLE:secret:tok"); !ok || c.SessionToken != "tok" {
		t.Fatalf("colon form: %v %v", c, ok)
	}
	if _, ok := ParseAWS(`{"access_key_id":"A","secret_access_key":"B"}`); !ok {
		t.Fatal("json form")
	}
	if _, ok := ParseAWS("bedrock-api-key-abc"); ok {
		t.Fatal("api key must not parse as SigV4 credentials")
	}
}

func TestGoogleTokenPassthroughForAccessTokens(t *testing.T) {
	g := NewGoogleTokens()
	if tok, err := g.AccessToken(context.Background(), "ya29.token"); err != nil || tok != "ya29.token" {
		t.Fatalf("%v %v", tok, err)
	}
	if _, err := g.AccessToken(context.Background(), `{"type":"x"}`); err == nil || !strings.Contains(err.Error(), "service account") {
		t.Fatalf("expected error, got %v", err)
	}
}

type mapCPFetcher struct {
	data  map[string][]ControlPlaneCred
	calls atomic.Int32
	err   error
}

func (m *mapCPFetcher) Fetch(_ context.Context, tenantID string) ([]ControlPlaneCred, error) {
	m.calls.Add(1)
	if m.err != nil {
		return nil, m.err
	}
	return m.data[tenantID], nil
}

func TestControlPlanePrecedenceCacheAndRotation(t *testing.T) {
	cp := &mapCPFetcher{data: map[string][]ControlPlaneCred{
		"tid-1": {{Provider: "openai", UpstreamName: "openai", APIKey: "sk-db-v1", Style: "openai", BaseURL: "https://api.openai.com", AuthHeader: "authorization"}},
	}}
	vf := &mapFetcher{data: map[string]map[string]string{
		"p/acme/openai":    {"api_key": "sk-vault"},
		"p/acme/anthropic": {"api_key": "sk-vault-anth"},
	}}
	r := NewResolver(vf, "p", time.Hour, false)
	r.SetControlPlane(cp, time.Hour)
	r.Getenv = func(string) string { return "sk-env" }
	ctx := context.Background()

	// Control plane key takes precedence over Vault and env.
	v, src, err := r.Resolve(ctx, Request{TenantID: "tid-1", TenantSlug: "acme", Name: "openai", EnvVar: "OPENAI_API_KEY"})
	if err != nil || v != "sk-db-v1" || src != SourceControlPlane {
		t.Fatalf("expected control_plane key, got %q %s %v", v, src, err)
	}
	// Cached hit: second lookup does not re-fetch.
	_, _, _ = r.Resolve(ctx, Request{TenantID: "tid-1", TenantSlug: "acme", Name: "openai"})
	if cp.calls.Load() != 1 {
		t.Fatalf("expected 1 control plane fetch, got %d", cp.calls.Load())
	}
	// Missing upstream in control plane falls through to Vault.
	v2, src2, err2 := r.Resolve(ctx, Request{TenantID: "tid-1", TenantSlug: "acme", Name: "anthropic"})
	if err2 != nil || v2 != "sk-vault-anth" || src2 != SourceVault {
		t.Fatalf("expected vault fallback, got %q %s %v", v2, src2, err2)
	}
	// Rotate and invalidate.
	cp.data["tid-1"][0].APIKey = "sk-db-v2"
	r.Invalidate("tid-1", "openai")
	v3, src3, err3 := r.Resolve(ctx, Request{TenantID: "tid-1", TenantSlug: "acme", Name: "openai"})
	if err3 != nil || v3 != "sk-db-v2" || src3 != SourceControlPlane {
		t.Fatalf("expected rotated key, got %q %s %v", v3, src3, err3)
	}
}

func TestControlPlaneOutageDoesNotFallBackToCaller(t *testing.T) {
	cp := &mapCPFetcher{err: errors.New("api unreachable")}
	r := NewResolver(nil, "", time.Minute, true)
	r.SetControlPlane(cp, time.Minute)
	r.Getenv = func(string) string { return "" }
	if _, _, err := r.Resolve(context.Background(), Request{TenantID: "tid-1", TenantSlug: "acme", Name: "openai", CallerCredential: "sk-caller", TenantAllowsPassthrough: true}); err == nil || errors.Is(err, ErrNoCredential) {
		t.Fatalf("expected control plane store error, got %v", err)
	}
}
