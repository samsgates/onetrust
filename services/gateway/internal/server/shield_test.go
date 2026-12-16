package server

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"

	"platform/gateway/internal/bundle"
	"platform/gateway/internal/detect"
)

// fakeModerator stands in for the hosted moderation model. It flags any text that contains the
// marker, with the given categories; no real harmful content is needed to test the shield.
type fakeModerator struct {
	mu     sync.Mutex
	marker string
	cats   []string
	err    error
	calls  int
}

func (f *fakeModerator) Moderate(_ context.Context, texts []string) (detect.Moderation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	if f.err != nil {
		return detect.Moderation{}, f.err
	}
	for _, t := range texts {
		if strings.Contains(t, f.marker) {
			return detect.Moderation{Flagged: true, Categories: f.cats}, nil
		}
	}
	return detect.Moderation{Categories: []string{}}, nil
}

// Inert fixtures: the XSS string is libinjection's own README example, and the query is an
// ordinary SELECT, which libinjection reports because it is built for single input values.
const (
	xssFixture   = "<script>alert('1')</script>"
	queryFixture = "SELECT name, email FROM customers WHERE region = 'EU' ORDER BY name;"
)

func shieldTenant(t *testing.T, fx *fixture) *bundle.Tenant {
	t.Helper()
	tn := fx.store.Tenant(tenantID)
	if tn == nil {
		t.Fatal("tenant not loaded")
	}
	return tn
}

func decideOutput(fx *fixture, tn *bundle.Tenant, text string) Outcome {
	return fx.srv.Engine.Decide(context.Background(), tn, tn.Agents[agentID], DecideRequest{Phase: "output", Content: []string{text}})
}

func TestShieldAttackCodeModes(t *testing.T) {
	fx := setup(t, 0)
	tn := shieldTenant(t, fx)

	// Default: monitor. Allowed, but recorded.
	o := decideOutput(fx, tn, "Here you go:\n"+xssFixture)
	if o.Decision != "allow" || len(o.Monitored) == 0 || o.Monitored[0].Rule != ruleAttackCode {
		t.Fatalf("monitor: decision %s monitored %+v", o.Decision, o.Monitored)
	}
	if !o.Detectors.AttackCode.Found || o.Detectors.AttackCode.Kinds[0] != detect.KindXSS {
		t.Fatalf("detector: %+v", o.Detectors.AttackCode)
	}

	tn.Manifest.OutputShield.AttackCode = "enforce"
	if o := decideOutput(fx, tn, xssFixture); o.Decision != "deny" || !strings.Contains(strings.Join(o.Reasons, " "), "xss") {
		t.Fatalf("enforce: %s %v", o.Decision, o.Reasons)
	}
	// Only the output phase is shielded.
	o = fx.srv.Engine.Decide(context.Background(), tn, tn.Agents[agentID], DecideRequest{Phase: "model_call", Content: []string{xssFixture}})
	if o.Decision == "deny" {
		t.Fatalf("model_call denied by the output shield: %v", o.Reasons)
	}
	// Agents that write code or queries by design can be exempted.
	tn.Manifest.OutputShield.ExemptAgents = []string{"access-bot"}
	if o := decideOutput(fx, tn, queryFixture); o.Decision != "allow" {
		t.Fatalf("exempt agent denied: %v", o.Reasons)
	}
	tn.Manifest.OutputShield.ExemptAgents = nil
	tn.Manifest.OutputShield.AttackCode = "off"
	if o := decideOutput(fx, tn, xssFixture); o.Decision != "allow" || len(o.Monitored) != 0 {
		t.Fatalf("off: %s %+v", o.Decision, o.Monitored)
	}
	// Ordinary prose passes.
	tn.Manifest.OutputShield.AttackCode = "enforce"
	if o := decideOutput(fx, tn, "Your ticket was closed. Reply 'reopen' if it isn't fixed -- thanks!"); o.Decision != "allow" {
		t.Fatalf("prose denied: %v", o.Reasons)
	}
}

func TestShieldModeration(t *testing.T) {
	fx := setup(t, 0)
	tn := shieldTenant(t, fx)
	mod := &fakeModerator{marker: "FLAG-ME", cats: []string{"violence"}}
	fx.srv.Engine.Moderator = mod

	// Default: enforce.
	o := decideOutput(fx, tn, "text FLAG-ME text")
	if o.Decision != "deny" || o.Decisions[0].Rule != ruleHarmful || o.Detectors.Moderation == nil || !o.Detectors.Moderation.Flagged {
		t.Fatalf("enforce: %s %+v %+v", o.Decision, o.Decisions, o.Detectors.Moderation)
	}
	if o := decideOutput(fx, tn, "an ordinary answer"); o.Decision != "allow" {
		t.Fatalf("clean text denied: %v", o.Reasons)
	}
	// Jailbreak categories get their own rule.
	mod.cats = []string{"jailbreak"}
	if o := decideOutput(fx, tn, "FLAG-ME"); o.Decision != "deny" || o.Decisions[0].Rule != ruleJailbreak {
		t.Fatalf("jailbreak: %+v", o.Decisions)
	}
	tn.Manifest.OutputShield.Harmful = "monitor"
	if o := decideOutput(fx, tn, "FLAG-ME"); o.Decision != "allow" || len(o.Monitored) == 0 {
		t.Fatalf("monitor: %s %+v", o.Decision, o.Monitored)
	}
	tn.Manifest.OutputShield.Harmful = "off"
	before := mod.calls
	decideOutput(fx, tn, "FLAG-ME")
	if mod.calls != before {
		t.Fatal("moderation model called with the check off")
	}
	// The model is only called on the output phase.
	tn.Manifest.OutputShield.Harmful = "enforce"
	before = mod.calls
	fx.srv.Engine.Decide(context.Background(), tn, tn.Agents[agentID], DecideRequest{Phase: "model_call", Content: []string{"FLAG-ME"}})
	if mod.calls != before {
		t.Fatal("moderation model called on model_call")
	}
}

func TestShieldModerationFailMode(t *testing.T) {
	fx := setup(t, 0)
	tn := shieldTenant(t, fx)
	fx.srv.Engine.Moderator = &fakeModerator{err: errors.New("timeout")}
	o := decideOutput(fx, tn, "anything")
	if o.Decision != "allow" || o.Detectors.Moderation == nil || o.Detectors.Moderation.Error == "" {
		t.Fatalf("fail open: %s %+v", o.Decision, o.Detectors.Moderation)
	}
	tn.Manifest.OutputShield.FailMode = "closed"
	if o := decideOutput(fx, tn, "anything"); o.Decision != "deny" || o.Decisions[0].Rule != ruleModerationDown {
		t.Fatalf("fail closed: %s %+v", o.Decision, o.Decisions)
	}
}

func TestShieldBlocksProxiedResponse(t *testing.T) {
	fx := setup(t, 0)
	fx.srv.Engine.Moderator = &fakeModerator{marker: "FLAG-ME", cats: []string{"harassment"}}
	fx.handle = func(w http.ResponseWriter, r *http.Request, _ []byte) {
		writeJSON(w, 200, map[string]any{"id": "x", "model": "m", "choices": []any{map[string]any{"message": map[string]any{"role": "assistant", "content": "FLAG-ME"}}}})
	}
	w := callH(fx.public, "/v1/chat/completions", key, chat("hi"), nil)
	if w.Code != 403 || strings.Contains(w.Body.String(), "FLAG-ME") || w.Header().Get("x-guardrail-output-decision") != "deny" {
		t.Fatalf("not blocked: %d %s", w.Code, w.Body.String())
	}
}

func TestShieldEndsStreamMidway(t *testing.T) {
	fx := setup(t, 0)
	fx.srv.Engine.Moderator = &fakeModerator{marker: "FLAG-ME", cats: []string{"harassment"}}
	fx.handle = func(w http.ResponseWriter, r *http.Request, _ []byte) {
		w.Header().Set("content-type", "text/event-stream")
		_, _ = w.Write([]byte(sse(openaiDelta(strings.Repeat("A fine opening sentence. ", 4)), openaiDelta("then FLAG-ME appears "),
			openaiDelta(strings.Repeat("and the rest. ", 8)), "data: [DONE]")))
	}
	m := chat("hi")
	m["stream"] = true
	w := callH(fx.public, "/v1/chat/completions", key, m, nil)
	out := w.Body.String()
	if strings.Contains(out, "FLAG-ME") || strings.Contains(out, "[DONE]") || !strings.Contains(out, "blocked by policy") {
		t.Fatalf("stream not cut off: %s", out)
	}
}
