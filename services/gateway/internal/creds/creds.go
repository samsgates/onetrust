// Package creds resolves the provider and tool credentials the gateway injects into upstream
// calls. Agents never hold them: an agent sends only its ak_ key, and the gateway looks up the
// tenant's credential for the upstream in this order:
//
//  1. Tenant Model API Key Manager (control plane DB, encrypted at rest with AES-256-GCM).
//     Cached per tenant for CPTTL and dropped immediately when /internal/credentials/refresh
//     is called or when an upstream provider answers 401/403.
//  2. HashiCorp Vault (KV v2), per tenant: <mount>/data/<prefix>/<tenant_slug>/<name>, then the
//     shared path <mount>/data/<prefix>/_shared/<name>. The secret's field is "api_key" (or
//     "token").
//  3. Optional legacy environment variable named by the upstream, or NAME_FILE.
//
// When none yields a credential, the caller's own x-provider-authorization header is used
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
	SourceControlPlane Source = "control_plane"
	SourceVault        Source = "vault"
	SourceEnv          Source = "env"
	SourcePassthrough  Source = "passthrough"
	SourceNone         Source = "none"
)

// ErrNoCredential means the gateway holds no credential for the upstream and passthrough is off.
var ErrNoCredential = errors.New("no provider credential is configured for this tenant and upstream, and passthrough of caller credentials is disabled")

// Fetcher reads a secret's fields from a store such as Vault.
type Fetcher interface {
	// Read returns the secret's fields, or (nil, nil) when the path does not exist.
	Read(ctx context.Context, path string) (map[string]string, error)
}

// ControlPlaneCred holds one tenant-managed model API key and optional upstream routing overrides.
type ControlPlaneCred struct {
	Provider     string
	UpstreamName string
	APIKey       string
	Style        string
	BaseURL      string
	Region       string
	AuthHeader   string
}

// ControlPlaneFetcher loads decrypted, enabled model API keys for a tenant from the control plane.
type ControlPlaneFetcher interface {
	Fetch(ctx context.Context, tenantID string) ([]ControlPlaneCred, error)
}

type entry struct {
	val string
	at  time.Time
}

type cpCacheEntry struct {
	items map[string]ControlPlaneCred
	at    time.Time
}

// Resolver looks up credentials. It is safe for concurrent use.
type Resolver struct {
	ControlPlane ControlPlaneFetcher // optional tenant Model API Key Manager source
	CPTTL        time.Duration
	Vault        Fetcher // nil when Vault is not configured
	VaultPath    string  // prefix under the KV mount, e.g. "agent-gateway/providers"
	TTL          time.Duration
	AllowPass    bool // gateway-wide permission for caller-supplied provider credentials
	Getenv       func(string) string
	Now          func() time.Time
	mu           sync.Mutex
	cache        map[string]entry
	cpCache      map[string]cpCacheEntry
	gen          uint64
	negativeTT   time.Duration
}

func NewResolver(v Fetcher, path string, ttl time.Duration, allowPassthrough bool) *Resolver {
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	return &Resolver{
		Vault:      v,
		VaultPath:  strings.Trim(path, "/"),
		TTL:        ttl,
		CPTTL:      60 * time.Second,
		AllowPass:  allowPassthrough,
		Getenv:     getenv,
		Now:        time.Now,
		cache:      map[string]entry{},
		cpCache:    map[string]cpCacheEntry{},
		negativeTT: 30 * time.Second,
	}
}

// SetControlPlane attaches the tenant Model API Key Manager fetcher.
func (r *Resolver) SetControlPlane(cp ControlPlaneFetcher, ttl time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.ControlPlane = cp
	if ttl > 0 {
		r.CPTTL = ttl
	}
	r.cpCache = map[string]cpCacheEntry{}
	r.gen++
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
	TenantID   string
	TenantSlug string
	Name       string // upstream name, or "mcp-<server>" for MCP servers
	EnvVar     string // optional environment variable holding a gateway-wide credential
	// CallerCredential is the value of the caller's x-provider-authorization header, if any.
	CallerCredential string
	// TenantAllowsPassthrough comes from the tenant's signed bundle.
	TenantAllowsPassthrough bool
}

// LookupControlPlane returns the tenant's Model API Key Manager entry for one upstream if present.
func (r *Resolver) LookupControlPlane(ctx context.Context, tenantID, name string) (ControlPlaneCred, bool, error) {
	if r == nil || r.ControlPlane == nil || tenantID == "" || name == "" {
		return ControlPlaneCred{}, false, nil
	}
	now := r.Now()
	r.mu.Lock()
	ttl := r.CPTTL
	if ttl <= 0 {
		ttl = 60 * time.Second
	}
	if ce, ok := r.cpCache[tenantID]; ok && now.Sub(ce.at) < ttl {
		c, found := ce.items[name]
		r.mu.Unlock()
		return c, found, nil
	}
	gen := r.gen
	fetcher := r.ControlPlane
	r.mu.Unlock()

	list, err := fetcher.Fetch(ctx, tenantID)
	if err != nil {
		return ControlPlaneCred{}, false, err
	}
	byName := make(map[string]ControlPlaneCred, len(list))
	for _, it := range list {
		if it.UpstreamName != "" {
			byName[it.UpstreamName] = it
		}
	}
	r.mu.Lock()
	if r.gen == gen {
		if len(r.cpCache) >= 1024 {
			r.cpCache = map[string]cpCacheEntry{}
		}
		r.cpCache[tenantID] = cpCacheEntry{items: byName, at: now}
	}
	r.mu.Unlock()
	c, found := byName[name]
	return c, found, nil
}

// Resolve returns the credential and its source. ErrNoCredential is returned when nothing
// is configured and passthrough is not allowed; other errors mean the store failed.
func (r *Resolver) Resolve(ctx context.Context, q Request) (string, Source, error) {
	var cpErr error
	if r.ControlPlane != nil && q.TenantID != "" {
		c, found, err := r.LookupControlPlane(ctx, q.TenantID, q.Name)
		if err != nil {
			cpErr = err
		} else if found && c.APIKey != "" {
			return c.APIKey, SourceControlPlane, nil
		}
	}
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
	if cpErr != nil {
		// Control plane outage must not silently fall back to a caller's key.
		return "", SourceNone, cpErr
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
		r.cpCache = map[string]cpCacheEntry{}
		return
	}
	delete(r.cache, tenant+"|"+name)
	if tenant != "" {
		delete(r.cpCache, tenant)
	}
}
