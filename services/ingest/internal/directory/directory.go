// Package directory keeps each tenant's agent directory (links, key prefixes, sampling,
// content capture, model prices) from the control plane and attributes spans to agents.
package directory

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type Link struct {
	Platform        string  `json:"platform"`
	PlatformAgentID *string `json:"platform_agent_id"`
	IdentityID      *string `json:"identity_id"`
	Fingerprint     *string `json:"fingerprint"`
}

type Key struct {
	Prefix string `json:"prefix"`
	SHA256 string `json:"sha256"`
}

type Agent struct {
	AgentID              string  `json:"agent_id"`
	Slug                 string  `json:"slug"`
	Name                 string  `json:"name"`
	Platform             string  `json:"platform"`
	State                string  `json:"lifecycle_state"`
	SamplingRate         flexNum `json:"sampling_rate"`
	ContentCapture       bool    `json:"content_capture"`
	ContentRetentionDays *int    `json:"content_retention_days"`
	VersionID            *string `json:"current_version_id"`
	Links                []Link  `json:"links"`
	Keys                 []Key   `json:"keys"`
	// Members are the sub-agents this agent may delegate to (multi-agent systems).
	Members []string `json:"members"`
}

// flexNum accepts numbers that Postgres numeric columns return as strings.
type flexNum float64

func (f *flexNum) UnmarshalJSON(b []byte) error {
	s := strings.Trim(string(b), `"`)
	if s == "null" || s == "" {
		*f = 1
		return nil
	}
	v, err := strconv.ParseFloat(s, 64)
	*f = flexNum(v)
	return err
}

// flexPrice accepts numeric or string-encoded prices from Postgres, defaulting NULL/empty to 0.
type flexPrice float64

func (f *flexPrice) UnmarshalJSON(b []byte) error {
	s := strings.Trim(string(b), `"`)
	if s == "null" || s == "" {
		*f = 0
		return nil
	}
	v, err := strconv.ParseFloat(s, 64)
	*f = flexPrice(v)
	return err
}

type Model struct {
	Provider    string    `json:"provider"`
	Name        string    `json:"name"`
	InputPer1K  flexPrice `json:"input_price_per_1k"`
	OutputPer1K flexPrice `json:"output_price_per_1k"`
}

type Tenant struct {
	TenantID   string
	Agents     map[string]*Agent // by id
	bySlug     map[string]*Agent
	byPlat     map[string]*Agent // platform agent id
	byIdent    map[string]*Agent
	byFP       map[string]*Agent
	byPrefix   map[string][]*Agent
	models     map[string]Model
	byProvMod  map[string]Model
}

func build(tenantID string, agents []Agent, models []Model) *Tenant {
	t := &Tenant{TenantID: tenantID, Agents: map[string]*Agent{}, bySlug: map[string]*Agent{}, byPlat: map[string]*Agent{}, byIdent: map[string]*Agent{},
		byFP: map[string]*Agent{}, byPrefix: map[string][]*Agent{}, models: map[string]Model{}, byProvMod: map[string]Model{}}
	for i := range agents {
		a := &agents[i]
		t.Agents[a.AgentID] = a
		t.bySlug[a.Slug] = a
		for _, l := range a.Links {
			if l.PlatformAgentID != nil && *l.PlatformAgentID != "" {
				t.byPlat[*l.PlatformAgentID] = a
			}
			if l.IdentityID != nil && *l.IdentityID != "" {
				t.byIdent[*l.IdentityID] = a
			}
			if l.Fingerprint != nil && *l.Fingerprint != "" {
				t.byFP[*l.Fingerprint] = a
			}
		}
		for _, k := range a.Keys {
			t.byPrefix[k.Prefix] = append(t.byPrefix[k.Prefix], a)
		}
	}
	for _, m := range models {
		t.models[m.Name] = m
		if m.Provider != "" {
			t.byProvMod[strings.ToLower(m.Provider)+"|"+m.Name] = m
		}
	}
	return t
}

// NewTenant builds a directory directly (tests).
func NewTenant(tenantID string, agents []Agent, models []Model) *Tenant {
	return build(tenantID, agents, models)
}

// Hints are the span values attribution looks at.
type Hints struct {
	AgentRef, Identity, Endpoint, Service string
}

// Attribute resolves an agent in the order explicit id or slug, platform id, identity,
// endpoint fingerprint (FR-TEL-05). It returns the method used or "unattributed".
func (t *Tenant) Attribute(h Hints) (*Agent, string) {
	if h.AgentRef != "" {
		if a := t.Agents[h.AgentRef]; a != nil {
			return a, "explicit"
		}
		if a := t.bySlug[h.AgentRef]; a != nil {
			return a, "explicit"
		}
		if a := t.byPlat[h.AgentRef]; a != nil {
			return a, "platform_id"
		}
	}
	if h.Identity != "" {
		if a := t.byIdent[h.Identity]; a != nil {
			return a, "identity"
		}
	}
	for _, fp := range []string{h.Endpoint, h.Service} {
		if fp == "" {
			continue
		}
		if a := t.byFP[fp]; a != nil {
			return a, "fingerprint"
		}
	}
	return nil, "unattributed"
}

// Delegates reports whether parent reaches agent through registered member links (directly
// or through nested orchestrators). An agent key may attribute spans only to itself and to
// agents it delegates to, so one agent cannot book its usage to an unrelated agent.
func (t *Tenant) Delegates(parent, agent *Agent) bool {
	if parent == nil || agent == nil {
		return false
	}
	seen := map[string]bool{parent.AgentID: true}
	queue := []string{parent.AgentID}
	for len(queue) > 0 && len(seen) < 10_000 {
		cur := t.Agents[queue[0]]
		queue = queue[1:]
		if cur == nil {
			continue
		}
		for _, m := range cur.Members {
			if m == agent.AgentID {
				return true
			}
			if !seen[m] {
				seen[m] = true
				queue = append(queue, m)
			}
		}
	}
	return false
}

func isModelBoundary(b byte) bool {
	return b == '-' || b == ':' || b == '@' || b == '.' || b == '/'
}

// CostFor prices tokens with the tenant's model table, preferring an exact (provider, model)
// match before falling back to model name and delimiter-bounded dated prefixes.
func (t *Tenant) CostFor(provider, model string, in, out uint64) float64 {
	if provider != "" {
		if m, ok := t.byProvMod[strings.ToLower(provider)+"|"+model]; ok {
			return float64(in)/1000*float64(m.InputPer1K) + float64(out)/1000*float64(m.OutputPer1K)
		}
	}
	return t.Cost(model, in, out)
}

// Cost prices tokens with the tenant's model table (USD per 1,000 tokens).
func (t *Tenant) Cost(model string, in, out uint64) float64 {
	m, ok := t.models[model]
	if !ok {
		// Providers often return dated model names (gpt-4.1-2025-04-14): try the longest
		// delimiter-bounded prefix so "gpt-4" never matches "gpt-4o".
		best := ""
		for name := range t.models {
			if len(model) > len(name) && strings.HasPrefix(model, name) && isModelBoundary(model[len(name)]) && len(name) > len(best) {
				best = name
			}
		}
		if best == "" {
			return 0
		}
		m = t.models[best]
	}
	return float64(in)/1000*float64(m.InputPer1K) + float64(out)/1000*float64(m.OutputPer1K)
}

// Directory holds all tenants and refreshes them from the control plane.
type Directory struct {
	api, token string
	http       *http.Client
	log        *slog.Logger
	tenants    atomic.Pointer[map[string]*Tenant]
	mu         sync.Mutex
}

func New(api, token string, log *slog.Logger) *Directory {
	d := &Directory{
		api:   api,
		token: token,
		http: &http.Client{
			Timeout:       20 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		log: log,
	}
	empty := map[string]*Tenant{}
	d.tenants.Store(&empty)
	return d
}

// Set installs tenants directly (tests).
func (d *Directory) Set(ts ...*Tenant) {
	m := map[string]*Tenant{}
	for _, t := range ts {
		m[t.TenantID] = t
	}
	d.tenants.Store(&m)
}

func (d *Directory) Tenant(id string) *Tenant { return (*d.tenants.Load())[id] }

func (d *Directory) Ready() bool { return len(*d.tenants.Load()) > 0 }

// AuthenticateKey resolves an agent key "<prefix>.<secret>".
func (d *Directory) AuthenticateKey(key string) (*Tenant, *Agent) {
	prefix, secret, ok := strings.Cut(strings.TrimSpace(key), ".")
	if !ok {
		return nil, nil
	}
	sum := sha256.Sum256([]byte(secret))
	dig := hex.EncodeToString(sum[:])
	for _, t := range *d.tenants.Load() {
		candidates := t.byPrefix[prefix]
		if len(candidates) == 0 {
			continue
		}
		for _, a := range candidates {
			for _, k := range a.Keys {
				if k.Prefix == prefix && subtle.ConstantTimeCompare([]byte(k.SHA256), []byte(dig)) == 1 {
					return t, a
				}
			}
		}
	}
	return nil, nil
}

func (d *Directory) get(ctx context.Context, path, tenant string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, d.api+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("authorization", "Bearer "+d.token)
	if tenant != "" {
		req.Header.Set("x-tenant-id", tenant)
	}
	res, err := d.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(res.Body, 512<<20))
	if res.StatusCode != 200 {
		return fmt.Errorf("%s: %d %s", path, res.StatusCode, string(b[:min(len(b), 200)]))
	}
	return json.Unmarshal(b, out)
}

// Post sends a JSON body to the control plane.
func (d *Directory) Post(ctx context.Context, path, tenant string, body any) error {
	b, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, d.api+path, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("authorization", "Bearer "+d.token)
	req.Header.Set("content-type", "application/json")
	req.Header.Set("x-tenant-id", tenant)
	res, err := d.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(res.Body, 300))
		return fmt.Errorf("%s: %d %s", path, res.StatusCode, msg)
	}
	return nil
}

// Refresh reloads every tenant. Failures keep the previous copy of that tenant.
func (d *Directory) Refresh(ctx context.Context) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	var list struct {
		Items []struct {
			TenantID string `json:"tenant_id"`
			Slug     string `json:"slug"`
		} `json:"items"`
	}
	if err := d.get(ctx, "/internal/tenants", "", &list); err != nil {
		return err
	}
	prev := *d.tenants.Load()
	next := map[string]*Tenant{}
	for _, it := range list.Items {
		var dir struct {
			Agents []Agent `json:"agents"`
			Models []Model `json:"models"`
		}
		if err := d.get(ctx, "/internal/directory", it.TenantID, &dir); err != nil {
			d.log.Warn("directory refresh failed; keeping previous copy", "tenant", it.Slug, "error", err)
			if p := prev[it.TenantID]; p != nil {
				next[it.TenantID] = p
			}
			continue
		}
		next[it.TenantID] = build(it.TenantID, dir.Agents, dir.Models)
	}
	d.tenants.Store(&next)
	return nil
}

// Run refreshes on an interval until ctx ends.
func (d *Directory) Run(ctx context.Context, every time.Duration) {
	for {
		if err := d.Refresh(ctx); err != nil {
			d.log.Warn("directory refresh failed", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(every):
		}
	}
}
