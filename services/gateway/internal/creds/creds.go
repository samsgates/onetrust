// Package creds resolves the provider and tool credentials the gateway injects into upstream
// calls. Agents never hold them: an agent sends only its ak_ key, and the gateway looks up the
// tenant's credential for the upstream in this order:
//
//  1. HashiCorp Vault (KV v2), per tenant: <mount>/data/<prefix>/<tenant_slug>/<name>, then the
//     shared path <mount>/data/<prefix>/_shared/<name>. The secret's field is "api_key" (or
//     "token"). Values are cached for VAULT_CACHE_TTL, and dropped at once when the provider
//     answers 401/403, so a key rotated in Vault is picked up without a restart.
//  2. The environment variable named by the upstream (OPENAI_API_KEY, ...), or NAME_FILE.
//
// When neither yields a credential, the caller's own x-provider-authorization header is used
// only if passthrough is allowed by both the gateway (PROVIDER_PASSTHROUGH=true) and the
// tenant's policy (gateway_provider_passthrough). Both default to off.
package creds

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync"
	"time"
)

// Source says where a credential came from; it is logged and exported as a metric label,
// never the value.
type Source string

const (
	SourceVault       Source = "vault"
	SourceEnv         Source = "env"
	SourcePassthrough Source = "passthrough"
	SourceNone        Source = "none"
)

// ErrNoCredential means the gateway holds no credential for the upstream and passthrough is off.
var ErrNoCredential = errors.New("no provider credential is configured for this tenant and upstream, and passthrough of caller credentials is disabled")

// Fetcher reads a secret's fields from a store such as Vault.
type Fetcher interface {
	// Read returns the secret's fields, or (nil, nil) when the path does not exist.
	Read(ctx context.Context, path string) (map[string]string, error)
}

type entry struct {
	val string
	at  time.Time
}

// Resolver looks up credentials. It is safe for concurrent use.
type Resolver struct {
	Vault      Fetcher // nil when Vault is not configured
	VaultPath  string  // prefix under the KV mount, e.g. "agent-gateway/providers"
	TTL        time.Duration
	AllowPass  bool // gateway-wide permission for caller-supplied provider credentials
	Getenv     func(string) string
	Now        func() time.Time
	mu         sync.Mutex
	cache      map[string]entry
	gen        uint64
	negativeTT time.Duration
}

func NewResolver(v Fetcher, path string, ttl time.Duration, allowPassthrough bool) *Resolver {
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	return &Resolver{Vault: v, VaultPath: strings.Trim(path, "/"), TTL: ttl, AllowPass: allowPassthrough, Getenv: getenv, Now: time.Now,
		cache: map[string]entry{}, negativeTT: 30 * time.Second}
}

func getenv(k string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	if f := os.Getenv(k + "_FILE"); f != "" {
		if b, err := os.ReadFile(f); err == nil {
			return strings.TrimRight(string(b), "\r\n")
		}
	}
	return ""
}

// Request describes one lookup.
type Request struct {
	TenantSlug string
	Name       string // upstream name, or "mcp-<server>" for MCP servers
	EnvVar     string // optional environment variable holding a gateway-wide credential
	// CallerCredential is the value of the caller's x-provider-authorization header, if any.
	CallerCredential string
	// TenantAllowsPassthrough comes from the tenant's signed bundle.
	TenantAllowsPassthrough bool
}

// Resolve returns the credential and its source. ErrNoCredential is returned when nothing
// is configured and passthrough is not allowed; other errors mean the store failed.
func (r *Resolver) Resolve(ctx context.Context, q Request) (string, Source, error) {
	if r.Vault != nil {
		v, err := r.fromVault(ctx, q.TenantSlug, q.Name)
		if err != nil {
			// A store outage must not silently fall back to a caller's key.
			if e := r.Getenv(q.EnvVar); q.EnvVar != "" && e != "" {
				return e, SourceEnv, nil
			}
			return "", SourceNone, err
		}
		if v != "" {
			return v, SourceVault, nil
		}
	}
	if q.EnvVar != "" {
		if v := r.Getenv(q.EnvVar); v != "" {
			return v, SourceEnv, nil
		}
	}
	if c := stripBearer(q.CallerCredential); c != "" && r.AllowPass && q.TenantAllowsPassthrough {
		return c, SourcePassthrough, nil
	}
	return "", SourceNone, ErrNoCredential
}

func stripBearer(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) >= 7 && strings.EqualFold(s[:7], "bearer ") {
		return strings.TrimSpace(s[7:])
	}
	return s
}

func safeSegment(s string) bool {
	if s == "." || s == ".." || strings.ContainsAny(s, "/\\") || strings.Contains(s, "..") {
		return false
	}
	return true
}

// PassthroughAllowed reports whether a caller credential may be forwarded for this tenant.
func (r *Resolver) PassthroughAllowed(tenantAllows bool) bool { return r.AllowPass && tenantAllows }

func (r *Resolver) paths(tenant, name string) []string {
	base := r.VaultPath
	join := func(parts ...string) string {
		out := []string{}
		for _, p := range parts {
			if p = strings.Trim(p, "/"); p != "" {
				out = append(out, p)
			}
		}
		return strings.Join(out, "/")
	}
	var ps []string
	if tenant != "" {
		ps = append(ps, join(base, tenant, name))
	}
	return append(ps, join(base, "_shared", name))
}

func (r *Resolver) fromVault(ctx context.Context, tenant, name string) (string, error) {
	if (tenant != "" && !safeSegment(tenant)) || !safeSegment(name) {
		return "", errors.New("invalid vault credential path segment")
	}
	ck := tenant + "|" + name
	now := r.Now()
	r.mu.Lock()
	if e, ok := r.cache[ck]; ok {
		ttl := r.TTL
		if e.val == "" {
			ttl = r.negativeTT
		}
		if now.Sub(e.at) < ttl {
			r.mu.Unlock()
			return e.val, nil
		}
	}
	gen := r.gen
	r.mu.Unlock()
	val := ""
	for _, p := range r.paths(tenant, name) {
		fields, err := r.Vault.Read(ctx, p)
		if err != nil {
			return "", err
		}
		if v := firstField(fields, "api_key", "token", "value", "key"); v != "" {
			val = v
			break
		}
	}
	r.mu.Lock()
	if r.gen == gen {
		if len(r.cache) >= 4096 {
			r.cache = map[string]entry{}
		}
		r.cache[ck] = entry{val: val, at: now}
	}
	r.mu.Unlock()
	return val, nil
}

func firstField(m map[string]string, keys ...string) string {
	for _, k := range keys {
		if v := m[k]; v != "" {
			return v
		}
	}
	return ""
}

// Invalidate drops the cached credential for one tenant and upstream (after a 401 from the
// provider, which is what a rotated key looks like), or every entry when both are empty.
func (r *Resolver) Invalidate(tenant, name string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.gen++
	if tenant == "" && name == "" {
		r.cache = map[string]entry{}
		return
	}
	delete(r.cache, tenant+"|"+name)
}
