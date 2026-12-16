// Package bundle fetches, verifies and caches the signed policy bundle of every tenant.
// A bundle is loaded only after its Ed25519 signature verifies against the pinned public
// key; the signature covers the exact payload bytes, which are parsed only afterwards.
package bundle

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"strings"
	"time"

	"platform/gateway/internal/policy"
)

type Key struct {
	Prefix    string `json:"prefix"`
	SHA256    string `json:"sha256"`
	ExpiresAt string `json:"expires_at"`
}

type Contract struct {
	CostCapMonthly float64 `json:"cost_cap_monthly"`
	Currency       string  `json:"currency"`
}

type Agent struct {
	AgentID        string   `json:"agent_id"`
	Slug           string   `json:"slug"`
	Name           string   `json:"name"`
	State          string   `json:"state"`
	RiskTier       int      `json:"risk_tier"`
	AutonomyLevel  int      `json:"autonomy_level"`
	Category       string   `json:"category"`
	BuID           *string  `json:"bu_id"`
	Platform       string   `json:"platform"`
	Tools          []string `json:"tools"`
	Models         []string `json:"models"`
	VersionID      *string  `json:"version_id"`
	Policies       []string `json:"policies"`
	FallbackModel  string   `json:"fallback_model"`
	ApprovalChan   string   `json:"approval_channel"`
	Timezone       string   `json:"timezone"`
	Depth          any      `json:"depth"`
	DataClasses    []string `json:"data_classes"`
	SamplingRate   float64  `json:"sampling_rate"`
	ContentCapture bool     `json:"content_capture"`
	Contract       Contract `json:"contract"`
	CostMTD        float64  `json:"cost_mtd"`
	Keys           []Key    `json:"keys"`
	// Multi-agent systems: sub-agents this agent may delegate to, agents that delegate to it,
	// and its delegation limits (ids, from the registry).
	Members       []string   `json:"members"`
	Orchestrators []string   `json:"orchestrators"`
	Delegation    Delegation `json:"delegation"`
}

// Delegation limits of an orchestrator. Zero values mean the platform defaults.
type Delegation struct {
	MaxDepth      int  `json:"max_depth"`
	MaxFanOut     int  `json:"max_fan_out"`
	AllowUnlisted bool `json:"allow_unlisted"`
}

// Platform defaults, matching the control plane's.
const (
	DefaultMaxDepth  = 3
	DefaultMaxFanOut = 10
)

func (d Delegation) Depth() int {
	if d.MaxDepth <= 0 {
		return DefaultMaxDepth
	}
	return d.MaxDepth
}

func (d Delegation) FanOut() int {
	if d.MaxFanOut <= 0 {
		return DefaultMaxFanOut
	}
	return d.MaxFanOut
}

type Policy struct {
	Key      string         `json:"key"`
	Version  int            `json:"version"`
	Mode     string         `json:"mode"`
	FailMode string         `json:"fail_mode"`
	Phases   []string       `json:"phases"`
	Scope    map[string]any `json:"scope"`
	Rego     string         `json:"rego"`
}

type ExperimentVariant struct {
	Key       string  `json:"key"`
	Model     string  `json:"model,omitempty"`
	PromptRef string  `json:"prompt_ref,omitempty"`
	Weight    float64 `json:"weight"`
}

type Experiment struct {
	ExperimentID string              `json:"experiment_id"`
	AgentID      string              `json:"agent_id"`
	Variants     []ExperimentVariant `json:"variants"`
	Guard        map[string]any      `json:"guard,omitempty"`
}

type Manifest struct {
	TenantID              string `json:"tenant_id"`
	TenantSlug            string `json:"tenant_slug"`
	OutcomeRefAttribute   string `json:"outcome_ref_attribute"`
	StalenessLimitSeconds int    `json:"staleness_limit_seconds"`
	HoldTimeoutSeconds    int    `json:"hold_timeout_seconds"`
	// ProviderPassthrough lets the gateway forward an agent's own provider credential when the
	// gateway holds none for the upstream. Tenant setting gateway_provider_passthrough; off by default.
	ProviderPassthrough bool         `json:"provider_passthrough,omitempty"`
	Policies            []Policy     `json:"policies"`
	Agents              []Agent      `json:"agents"`
	Experiments         []Experiment `json:"experiments"`
	// MCP server registry and the tenant's enforcement mode (enforce, monitor, off).
	MCPEnforcement string      `json:"mcp_enforcement,omitempty"`
	MCPServers     []MCPServer `json:"mcp_servers,omitempty"`
	// OutputShield: built-in checks on agent output, applied before any of it is released.
	OutputShield OutputShield `json:"output_shield"`
}

// OutputShield modes are enforce (block), monitor (allow and record) or off. Empty modes take
// the defaults below, so a bundle built before the shield existed still gets them.
type OutputShield struct {
	// Harmful: harmful content and jailbreaks, classified by the hosted moderation model.
	Harmful string `json:"harmful,omitempty"`
	// AttackCode: XSS and SQL injection in the output (libinjection).
	AttackCode string `json:"attack_code,omitempty"`
	// FailMode when the moderation model cannot be reached: open (allow, record) or closed (deny).
	FailMode string `json:"fail_mode,omitempty"`
	// ExemptAgents (ids or slugs) produce code or queries by design; attack-code checks skip
	// them. The moderation model still applies.
	ExemptAgents []string `json:"exempt_agents,omitempty"`
}

const (
	DefaultShieldHarmful    = "enforce"
	DefaultShieldAttackCode = "monitor"
	DefaultShieldFailMode   = "open"
)

func shieldMode(v, def string) string {
	switch v {
	case "enforce", "monitor", "off":
		return v
	}
	return def
}

func (o OutputShield) HarmfulMode() string { return shieldMode(o.Harmful, DefaultShieldHarmful) }
func (o OutputShield) AttackCodeMode() string {
	return shieldMode(o.AttackCode, DefaultShieldAttackCode)
}
func (o OutputShield) FailClosed() bool { return o.FailMode == "closed" }

// Exempt reports whether the agent is exempt from attack-code checks.
func (o OutputShield) Exempt(a *Agent) bool {
	for _, x := range o.ExemptAgents {
		if x == a.AgentID || x == a.Slug {
			return true
		}
	}
	return false
}

// Envelope is the control plane's response for GET /internal/bundle.
type Envelope struct {
	Revision  int64  `json:"revision"`
	SHA256    string `json:"sha256"`
	Signature string `json:"signature"`
	KeyID     string `json:"key_id"`
	BuiltAt   string `json:"built_at"`
	Payload   string `json:"payload"`
}

// ParsePublicKey reads an Ed25519 public key in PEM (SPKI) form.
func ParsePublicKey(pemText string) (ed25519.PublicKey, error) {
	block, _ := pem.Decode([]byte(strings.TrimSpace(pemText)))
	if block == nil {
		return nil, errors.New("bundle public key: no PEM block")
	}
	k, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("bundle public key: %w", err)
	}
	pk, ok := k.(ed25519.PublicKey)
	if !ok {
		return nil, errors.New("bundle public key is not Ed25519")
	}
	return pk, nil
}

// Verify checks the digest and signature over the exact payload bytes, then parses them.
func Verify(pub ed25519.PublicKey, env Envelope) (*Manifest, error) {
	sum := sha256.Sum256([]byte(env.Payload))
	if hex.EncodeToString(sum[:]) != strings.ToLower(env.SHA256) {
		return nil, errors.New("bundle digest mismatch")
	}
	sig, err := base64.StdEncoding.DecodeString(env.Signature)
	if err != nil {
		return nil, fmt.Errorf("bundle signature encoding: %w", err)
	}
	if !ed25519.Verify(pub, []byte(env.Payload), sig) {
		return nil, errors.New("bundle signature does not verify against the pinned key")
	}
	var m Manifest
	if err := json.Unmarshal([]byte(env.Payload), &m); err != nil {
		return nil, fmt.Errorf("bundle payload: %w", err)
	}
	return &m, nil
}

// Tenant is a loaded, compiled bundle for one tenant.
type Tenant struct {
	Revision    int64
	SHA256      string
	Manifest    *Manifest
	Policies    *policy.Set
	PolicyMeta  map[string]Policy
	Agents      map[string]*Agent // by agent_id
	BySlug      map[string]*Agent
	KeyIndex    map[string][]*Agent    // by key prefix (slice handles prefix collisions safely)
	MCP         map[string]*MCPServer  // registered MCP servers by slug
	Experiments map[string]*Experiment // running experiments by agent_id
	LoadedAt    time.Time              // when this revision was verified and loaded
	CheckedAt   time.Time              // last successful contact with the control plane
}

// Compile builds the in-memory structures for a verified manifest.
func Compile(ctx context.Context, rev int64, digest string, m *Manifest) *Tenant {
	mods := make([]policy.Module, 0, len(m.Policies))
	meta := map[string]Policy{}
	for _, p := range m.Policies {
		mods = append(mods, policy.Module{Key: p.Key, Version: p.Version, Mode: p.Mode, FailMode: p.FailMode, Phases: p.Phases, Rego: p.Rego})
		meta[p.Key] = p
	}
	t := &Tenant{Revision: rev, SHA256: digest, Manifest: m, Policies: policy.NewSet(ctx, mods), PolicyMeta: meta,
		Agents: map[string]*Agent{}, BySlug: map[string]*Agent{}, KeyIndex: map[string][]*Agent{}, MCP: map[string]*MCPServer{},
		Experiments: map[string]*Experiment{}, LoadedAt: time.Now(), CheckedAt: time.Now()}
	for i := range m.MCPServers {
		s := &m.MCPServers[i]
		s.index()
		t.MCP[s.Slug] = s
	}
	for i := range m.Experiments {
		e := &m.Experiments[i]
		if e.AgentID != "" && len(e.Variants) > 0 {
			if _, exists := t.Experiments[e.AgentID]; !exists {
				t.Experiments[e.AgentID] = e
			}
		}
	}
	for i := range m.Agents {
		a := &m.Agents[i]
		t.Agents[a.AgentID] = a
		t.BySlug[a.Slug] = a
		for _, k := range a.Keys {
			t.KeyIndex[k.Prefix] = append(t.KeyIndex[k.Prefix], a)
		}
	}
	return t
}

// ExperimentFor returns the active experiment for an agent, if any.
func (t *Tenant) ExperimentFor(agentID string) *Experiment {
	if t.Experiments == nil {
		return nil
	}
	return t.Experiments[agentID]
}

// Lookup finds an agent of this tenant by id or slug.
func (t *Tenant) Lookup(ref string) *Agent {
	if a := t.Agents[ref]; a != nil {
		return a
	}
	return t.BySlug[ref]
}

// Stale reports whether the bundle is older than the tenant's staleness limit.
func (t *Tenant) Stale(now time.Time) bool {
	limit := time.Duration(t.Manifest.StalenessLimitSeconds) * time.Second
	if limit <= 0 {
		limit = 24 * time.Hour
	}
	return now.Sub(t.CheckedAt) > limit
}
