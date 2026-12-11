// Package fga checks relationship-based access (agent can_invoke tool) against OpenFGA with
// a local TTL cache, as in PRD 7.2. When OpenFGA is not configured the check falls back to
// the agent's declared tool list from the signed bundle.
package fga

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"time"
)

type Checker interface {
	Configured() bool
	Check(ctx context.Context, user, relation, object string) (bool, error)
}

type entry struct {
	allowed bool
	until   time.Time
}

type OpenFGA struct {
	URL, StoreID, ModelID, Token string
	TTL                          time.Duration
	HTTP                         *http.Client
	mu                           sync.Mutex
	cache                        map[string]entry
}

func New(url, store, model, token string, ttl time.Duration) *OpenFGA {
	return &OpenFGA{URL: url, StoreID: store, ModelID: model, Token: token, TTL: ttl, HTTP: &http.Client{Timeout: 2 * time.Second}, cache: map[string]entry{}}
}

func (f *OpenFGA) Configured() bool { return f != nil && f.URL != "" && f.StoreID != "" }

func (f *OpenFGA) Check(ctx context.Context, user, relation, object string) (bool, error) {
	key := user + "#" + relation + "@" + object
	now := time.Now()
	f.mu.Lock()
	if e, ok := f.cache[key]; ok && now.Before(e.until) {
		f.mu.Unlock()
		return e.allowed, nil
	}
	f.mu.Unlock()
	body := map[string]any{"tuple_key": map[string]string{"user": user, "relation": relation, "object": object}}
	if f.ModelID != "" {
		body["authorization_model_id"] = f.ModelID
	}
	b, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, fmt.Sprintf("%s/stores/%s/check", f.URL, f.StoreID), bytes.NewReader(b))
	if err != nil {
		return false, err
	}
	req.Header.Set("content-type", "application/json")
	if f.Token != "" {
		req.Header.Set("authorization", "Bearer "+f.Token)
	}
	res, err := f.HTTP.Do(req)
	if err != nil {
		return false, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return false, fmt.Errorf("openfga check: status %d", res.StatusCode)
	}
	var out struct {
		Allowed bool `json:"allowed"`
	}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		return false, err
	}
	f.mu.Lock()
	if len(f.cache) > 200_000 {
		f.cache = map[string]entry{}
	}
	f.cache[key] = entry{allowed: out.Allowed, until: now.Add(f.TTL)}
	f.mu.Unlock()
	return out.Allowed, nil
}

// Invalidate drops cached answers (called on bundle reload so revocations apply quickly).
func (f *OpenFGA) Invalidate() {
	if f == nil {
		return
	}
	f.mu.Lock()
	f.cache = map[string]entry{}
	f.mu.Unlock()
}
