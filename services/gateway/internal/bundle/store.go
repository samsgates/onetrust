package bundle

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"platform/gateway/internal/control"
)

// Store holds the current bundle of every tenant. Readers never block on refreshes: each
// tenant's bundle is swapped atomically.
type Store struct {
	ctl     *control.Client
	pub     ed25519.PublicKey
	log     *slog.Logger
	mu      sync.RWMutex
	tenants map[string]*atomic.Pointer[Tenant]
	priceMu sync.Mutex
	prices  atomic.Pointer[map[string]control.ModelPrice] // key tenantID|model
	// Local month-to-date cost accrued since the bundle was built, per agent.
	costMu       sync.Mutex
	accrued      map[string]float64
	accruedMonth string
	refreshNow   chan struct{}
	OnReload     func(tenantID string, rev int64)
	OnStale      func(tenantID string, age time.Duration)
}

func NewStore(ctl *control.Client, pub ed25519.PublicKey, log *slog.Logger) *Store {
	s := &Store{ctl: ctl, pub: pub, log: log, tenants: map[string]*atomic.Pointer[Tenant]{}, accrued: map[string]float64{}, refreshNow: make(chan struct{}, 1)}
	empty := map[string]control.ModelPrice{}
	s.prices.Store(&empty)
	return s
}

// Put installs a tenant bundle directly (tests and the first load).
func (s *Store) Put(t *Tenant) {
	s.mu.Lock()
	p, ok := s.tenants[t.Manifest.TenantID]
	if !ok {
		p = &atomic.Pointer[Tenant]{}
		s.tenants[t.Manifest.TenantID] = p
	}
	s.mu.Unlock()
	p.Store(t)
}

func (s *Store) Tenant(id string) *Tenant {
	s.mu.RLock()
	p := s.tenants[id]
	s.mu.RUnlock()
	if p == nil {
		return nil
	}
	return p.Load()
}

func (s *Store) All() []*Tenant {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]*Tenant, 0, len(s.tenants))
	for _, p := range s.tenants {
		if t := p.Load(); t != nil {
			out = append(out, t)
		}
	}
	return out
}

// Ready reports whether at least one bundle has been loaded.
func (s *Store) Ready() bool { return len(s.All()) > 0 }

// Authenticate resolves an agent key "<prefix>.<secret>" across tenants. The secret is
// compared by SHA-256 digest in constant time; expired keys are refused.
func (s *Store) Authenticate(key string, now time.Time) (*Tenant, *Agent) {
	prefix, secret, ok := strings.Cut(strings.TrimSpace(key), ".")
	if !ok || prefix == "" || secret == "" {
		return nil, nil
	}
	sum := sha256.Sum256([]byte(secret))
	digest := hex.EncodeToString(sum[:])
	for _, t := range s.All() {
		candidates := t.KeyIndex[prefix]
		if len(candidates) == 0 {
			continue
		}
		for _, a := range candidates {
			for _, k := range a.Keys {
				if k.Prefix != prefix {
					continue
				}
				if subtle.ConstantTimeCompare([]byte(k.SHA256), []byte(digest)) != 1 {
					continue
				}
				if strings.TrimSpace(k.ExpiresAt) != "" {
					exp, err := time.Parse(time.RFC3339Nano, k.ExpiresAt)
					if err != nil || now.After(exp) {
						return nil, nil
					}
				}
				return t, a
			}
		}
	}
	return nil, nil
}

// Refresh asks the poll loop to fetch now (push invalidation from the control plane).
func (s *Store) Refresh() {
	select {
	case s.refreshNow <- struct{}{}:
	default:
	}
}

// Run polls the control plane until ctx is done.
func (s *Store) Run(ctx context.Context, every, dirEvery time.Duration) {
	s.SyncAll(ctx)
	s.syncPrices(ctx)
	t := time.NewTicker(every)
	d := time.NewTicker(dirEvery)
	defer t.Stop()
	defer d.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.SyncAll(ctx)
		case <-s.refreshNow:
			s.SyncAll(ctx)
		case <-d.C:
			s.syncPrices(ctx)
		}
	}
}

// SyncAll fetches every active tenant's bundle when its revision changed.
func (s *Store) SyncAll(ctx context.Context) {
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	refs, err := s.ctl.Tenants(cctx)
	if err != nil {
		s.log.Warn("control plane unreachable; serving cached bundles", "error", err)
		s.checkStaleness()
		return
	}
	for _, r := range refs {
		if err := s.SyncTenant(cctx, r.TenantID); err != nil {
			s.log.Error("bundle refresh failed", "tenant", r.Slug, "error", err)
		}
	}
	s.checkStaleness()
}

func (s *Store) checkStaleness() {
	now := time.Now()
	for _, t := range s.All() {
		if t.Stale(now) && s.OnStale != nil {
			s.OnStale(t.Manifest.TenantID, now.Sub(t.CheckedAt))
		}
	}
}

// SyncTenant fetches, verifies and installs one tenant's bundle.
func (s *Store) SyncTenant(ctx context.Context, tenantID string) error {
	cur := s.Tenant(tenantID)
	since := int64(0)
	if cur != nil {
		since = cur.Revision
	}
	var env Envelope
	code, err := s.ctl.Do(ctx, http.MethodGet, "/internal/bundle?since="+itoa(since), tenantID, nil, &env)
	if err != nil {
		return err
	}
	if code == http.StatusNoContent {
		if cur != nil {
			// Same revision: record the successful contact without reallocating.
			next := *cur
			next.CheckedAt = time.Now()
			s.Put(&next)
		}
		return nil
	}
	m, err := Verify(s.pub, env)
	if err != nil {
		return err // keep serving the previous verified bundle
	}
	if m.TenantID != tenantID {
		return errTenantMismatch
	}
	if cur != nil && env.Revision < cur.Revision {
		return errRevisionRollback
	}
	t := Compile(ctx, env.Revision, env.SHA256, m)
	for k, e := range t.Policies.Errors {
		s.log.Error("policy failed to compile; excluded from bundle", "tenant", m.TenantSlug, "policy", k, "error", e)
	}
	s.Put(t)
	s.resetAccrualFor(t)
	if s.OnReload != nil {
		s.OnReload(tenantID, env.Revision)
	}
	s.log.Info("bundle loaded", "tenant", m.TenantSlug, "revision", env.Revision, "policies", len(m.Policies), "agents", len(m.Agents))
	return nil
}

type bundleError string

func (e bundleError) Error() string { return string(e) }

const (
	errTenantMismatch   = bundleError("bundle tenant does not match the requested tenant")
	errRevisionRollback = bundleError("bundle revision is older than the currently loaded revision")
)

func itoa(i int64) string {
	const digits = "0123456789"
	if i == 0 {
		return "0"
	}
	var b [20]byte
	n := len(b)
	for i > 0 {
		n--
		b[n] = digits[i%10]
		i /= 10
	}
	return string(b[n:])
}

func (s *Store) syncPrices(ctx context.Context) {
	fetched := map[string][]control.ModelPrice{}
	for _, t := range s.All() {
		var dir struct {
			Models []control.ModelPrice `json:"models"`
		}
		if _, err := s.ctl.Do(ctx, http.MethodGet, "/internal/directory", t.Manifest.TenantID, nil, &dir); err != nil {
			s.log.Warn("model price refresh failed", "tenant", t.Manifest.TenantSlug, "error", err)
			continue
		}
		fetched[t.Manifest.TenantID] = dir.Models
	}
	if len(fetched) == 0 {
		return
	}
	s.priceMu.Lock()
	defer s.priceMu.Unlock()
	// Start from previous prices so a transient failure on one tenant keeps its cached prices.
	all := map[string]control.ModelPrice{}
	for k, v := range *s.prices.Load() {
		tid, _, _ := strings.Cut(k, "|")
		if _, updated := fetched[tid]; !updated {
			all[k] = v
		}
	}
	for tid, models := range fetched {
		for _, m := range models {
			all[tid+"|"+m.Name] = m
		}
	}
	s.prices.Store(&all)
}

// SetPrice sets one model price (tests and manual overrides); the next refresh replaces it.
func (s *Store) SetPrice(tenantID, model string, p control.ModelPrice) {
	s.priceMu.Lock()
	defer s.priceMu.Unlock()
	all := map[string]control.ModelPrice{}
	for k, v := range *s.prices.Load() {
		all[k] = v
	}
	all[tenantID+"|"+model] = p
	s.prices.Store(&all)
}

// Price returns the model price for a tenant, if known.
func (s *Store) Price(tenantID, model string) (control.ModelPrice, bool) {
	m := *s.prices.Load()
	p, ok := m[tenantID+"|"+model]
	return p, ok
}

func (s *Store) resetAccrualFor(t *Tenant) {
	s.costMu.Lock()
	for id := range t.Agents {
		delete(s.accrued, id)
	}
	s.costMu.Unlock()
}

// Accrue adds metered cost for an agent until the next bundle carries an updated cost_mtd.
func (s *Store) Accrue(agentID string, cost float64) {
	if cost <= 0 {
		return
	}
	month := time.Now().UTC().Format("2006-01")
	s.costMu.Lock()
	if month != s.accruedMonth {
		s.accrued = map[string]float64{}
		s.accruedMonth = month
	}
	s.accrued[agentID] += cost
	s.costMu.Unlock()
}

// CostMTD is the bundle's month-to-date cost plus what this replica metered since.
func (s *Store) CostMTD(a *Agent) float64 {
	month := time.Now().UTC().Format("2006-01")
	s.costMu.Lock()
	defer s.costMu.Unlock()
	if s.accruedMonth != "" && month != s.accruedMonth {
		s.accrued = map[string]float64{}
		s.accruedMonth = month
	}
	return a.CostMTD + s.accrued[a.AgentID]
}
