package server

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"platform/gateway/internal/bundle"
	"platform/gateway/internal/config"
	"platform/gateway/internal/control"
	"platform/gateway/internal/fga"
)

const (
	orchID    = "00000000-0000-4000-8000-0000000000c1"
	w1ID      = "00000000-0000-4000-8000-0000000000c2"
	w2ID      = "00000000-0000-4000-8000-0000000000c3"
	w3ID      = "00000000-0000-4000-8000-0000000000c4"
	strangeID = "00000000-0000-4000-8000-0000000000c5"
	pausedOID = "00000000-0000-4000-8000-0000000000c6"
)

func teamKey(n string) string { return "ak_team000" + n + "." + secret }

// Orchestrator (MAS) delegates to w1 and w2; w1 delegates to w3. w2 is more autonomous than
// the orchestrator. stranger belongs to no team; paused-orch is a paused orchestrator of w2.
func setupTeam(t *testing.T, d bundle.Delegation) *fixture {
	t.Helper()
	fx := &fixture{ctl: &fakeControl{approve: "approved"}}
	cs := httptest.NewServer(fx.ctl.handler())
	t.Cleanup(cs.Close)
	fx.upstream = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"id": "x", "model": "gpt-4.1", "choices": []any{map[string]any{"message": map[string]any{"role": "assistant", "content": "ok"}}},
			"usage": map[string]any{"prompt_tokens": 1000, "completion_tokens": 1000}})
	}))
	t.Cleanup(fx.upstream.Close)
	k := func(n string) []bundle.Key {
		return []bundle.Key{{Prefix: "ak_team000" + n, SHA256: digest(secret), ExpiresAt: time.Now().Add(time.Hour).Format(time.RFC3339Nano)}}
	}
	pol := []string{"delegation-tracking"}
	m := &bundle.Manifest{TenantID: tenantID, TenantSlug: "acme", StalenessLimitSeconds: 86400, HoldTimeoutSeconds: 30,
		Policies: []bundle.Policy{{Key: "delegation-tracking", Version: 1, Mode: "enforce", FailMode: "closed", Phases: []string{"delegate", "model_call", "tool_call"}, Rego: refPolicy(t, "delegation_tracking")}},
		Agents: []bundle.Agent{
			{AgentID: orchID, Slug: "orchestrator", Name: "Orchestrator", State: "Active", RiskTier: 2, AutonomyLevel: 2, Category: "MAS", Policies: pol, Members: []string{w1ID, w2ID}, Delegation: d, Keys: k("1")},
			{AgentID: w1ID, Slug: "researcher", Name: "Researcher", State: "Active", RiskTier: 3, AutonomyLevel: 1, Category: "TASK", Policies: pol, Members: []string{w3ID}, Orchestrators: []string{orchID}, Keys: k("2")},
			{AgentID: w2ID, Slug: "executor", Name: "Executor", State: "Active", RiskTier: 3, AutonomyLevel: 3, Category: "AUTO", Policies: pol, Orchestrators: []string{orchID, pausedOID}, Keys: k("3")},
			{AgentID: w3ID, Slug: "checker", Name: "Checker", State: "Active", RiskTier: 3, AutonomyLevel: 1, Category: "TASK", Policies: pol, Orchestrators: []string{w1ID}, Keys: k("4")},
			{AgentID: strangeID, Slug: "stranger", Name: "Stranger", State: "Active", RiskTier: 3, AutonomyLevel: 1, Category: "TASK", Keys: k("5")},
			{AgentID: pausedOID, Slug: "paused-orch", Name: "Paused orchestrator", State: "Paused", RiskTier: 3, AutonomyLevel: 3, Category: "MAS", Members: []string{w2ID}, Keys: k("6")},
		}}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	ctl := control.New(cs.URL, strings.Repeat("t", 40))
	fx.store = bundle.NewStore(ctl, nil, log)
	tn := bundle.Compile(context.Background(), 9, "abc", m)
	if len(tn.Policies.Errors) != 0 {
		t.Fatalf("policy errors: %v", tn.Policies.Errors)
	}
	fx.store.Put(tn)
	cfg := &config.Config{InternalToken: strings.Repeat("t", 40), MaxBodyBytes: 1 << 20, UpstreamTimeout: 10 * time.Second,
		Upstreams:         map[string]config.Upstream{"openai": {Name: "openai", Style: "openai", BaseURL: fx.upstream.URL, APIKeyEnv: "TEST_OPENAI_KEY"}},
		StreamOutputCheck: "window", StreamWindowChars: 64}
	eng := NewEngine(fx.store, fga.New("", "", "", "", time.Minute), nil, ctl, log, true)
	eng.Now = func() time.Time { return time.Date(2026, 12, 9, 10, 0, 0, 0, time.UTC) }
	fx.srv = New(cfg, eng, fx.store, fga.New("", "", "", "", time.Minute), log)
	// The gateway holds the provider key; agents never send one.
	fx.srv.Creds.Getenv = func(k string) string { return map[string]string{"TEST_OPENAI_KEY": "sk-gateway-openai"}[k] }
	fx.public = fx.srv.Public()
	return fx
}

func decideWith(t *testing.T, fx *fixture, key string, body map[string]any, headers map[string]string) map[string]any {
	t.Helper()
	b := strings.NewReader(mustJSON(body))
	req := httptest.NewRequest("POST", "/v1/decide", b)
	req.Header.Set("x-agent-key", key)
	req.Header.Set("content-type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	fx.public.ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	return decode(t, w)
}

func rules(out map[string]any) []string {
	var r []string
	for _, d := range out["decisions"].([]any) {
		r = append(r, d.(map[string]any)["rule"].(string))
	}
	return r
}

func hasRule(out map[string]any, rule string) bool {
	for _, r := range rules(out) {
		if r == rule {
			return true
		}
	}
	return false
}

func TestOrchestratorAsksBeforeDelegating(t *testing.T) {
	fx := setupTeam(t, bundle.Delegation{MaxDepth: 2, MaxFanOut: 5})
	out := decideWith(t, fx, teamKey("1"), map[string]any{"phase": "delegate", "target_agent": "researcher", "trace_id": "t1"}, nil)
	if out["decision"] != "allow" {
		t.Fatalf("member: %v", out)
	}
	d := out["delegation"].(map[string]any)
	h := d["headers"].(map[string]any)
	if d["target_agent"] != w1ID || d["declared"] != true || d["depth"] != float64(1) || h[HeaderParent] != orchID || h[HeaderRoot] != orchID || h[HeaderDepth] != "1" || h[HeaderChain] != orchID {
		t.Fatalf("delegation outcome: %v", d)
	}
	if out := decideWith(t, fx, teamKey("1"), map[string]any{"phase": "delegate", "target_agent": "stranger"}, nil); out["decision"] != "deny" || !hasRule(out, "delegation_not_member") {
		t.Fatalf("stranger: %v", out)
	}
	if out := decideWith(t, fx, teamKey("1"), map[string]any{"phase": "delegate", "target_agent": "nobody"}, nil); out["decision"] != "deny" || !hasRule(out, "delegation_unknown_target") {
		t.Fatalf("unknown: %v", out)
	}
	// Delegating to a more autonomous member needs a person (delegation-tracking policy).
	if out := decideWith(t, fx, teamKey("1"), map[string]any{"phase": "delegate", "target_agent": "executor"}, nil); out["decision"] != "require_approval" || !hasRule(out, "autonomy_escalation") {
		t.Fatalf("escalation: %v", out)
	}
	if w := call(fx.public, "POST", "/v1/decide", teamKey("1"), map[string]any{"phase": "delegate"}); w.Code != 400 {
		t.Fatalf("missing target: %d", w.Code)
	}
}

func TestSubAgentCallsAreCheckedAgainstTheirOrchestrator(t *testing.T) {
	fx := setupTeam(t, bundle.Delegation{MaxDepth: 2, MaxFanOut: 5})
	ok := decideWith(t, fx, teamKey("2"), map[string]any{"phase": "model_call", "model": "gpt-4.1"}, map[string]string{HeaderParent: "orchestrator"})
	if ok["decision"] != "allow" || ok["delegation"].(map[string]any)["parent_agent"] != orchID {
		t.Fatalf("member call: %v", ok)
	}
	// The same headers can come in the decide body.
	body := decideWith(t, fx, teamKey("2"), map[string]any{"phase": "tool_call", "action": map[string]any{"tool": "web.search"}, "delegation": map[string]any{"parent_agent": orchID}}, nil)
	if body["decision"] != "allow" {
		t.Fatalf("body delegation: %v", body)
	}
	if out := decideWith(t, fx, teamKey("5"), map[string]any{"phase": "model_call"}, map[string]string{HeaderParent: "orchestrator"}); !hasRule(out, "delegation_not_member") {
		t.Fatalf("stranger claims a parent: %v", out)
	}
	if out := decideWith(t, fx, teamKey("3"), map[string]any{"phase": "model_call"}, map[string]string{HeaderParent: "paused-orch"}); out["decision"] != "deny" || !hasRule(out, "delegation_parent_paused") {
		t.Fatalf("paused orchestrator: %v", out)
	}
	if out := decideWith(t, fx, teamKey("2"), map[string]any{"phase": "model_call"}, map[string]string{HeaderParent: "ghost"}); !hasRule(out, "delegation_unknown_parent") {
		t.Fatalf("unknown parent: %v", out)
	}
	// Untracked: a registered sub-agent calling without naming its orchestrator.
	if out := decideWith(t, fx, teamKey("2"), map[string]any{"phase": "model_call"}, nil); out["decision"] != "deny" || !hasRule(out, "untracked_delegation") {
		t.Fatalf("untracked: %v", out)
	}
	// The orchestrator itself is not a sub-agent.
	if out := decideWith(t, fx, teamKey("1"), map[string]any{"phase": "model_call"}, nil); out["decision"] != "allow" {
		t.Fatalf("orchestrator: %v", out)
	}
	// A sub-agent more autonomous than its orchestrator needs approval for its own calls.
	if out := decideWith(t, fx, teamKey("3"), map[string]any{"phase": "tool_call", "action": map[string]any{"tool": "x.read"}}, map[string]string{HeaderParent: orchID}); out["decision"] != "require_approval" {
		t.Fatalf("escalated sub-agent: %v", out)
	}
}

func TestDepthAndLoopLimits(t *testing.T) {
	fx := setupTeam(t, bundle.Delegation{MaxDepth: 2, MaxFanOut: 5})
	nested := map[string]string{HeaderParent: "researcher", HeaderRoot: "orchestrator", HeaderChain: orchID + "," + w1ID, HeaderDepth: "2"}
	if out := decideWith(t, fx, teamKey("4"), map[string]any{"phase": "model_call"}, nested); out["decision"] != "allow" {
		t.Fatalf("depth 2 of 2: %v", out)
	}
	// The researcher asks to delegate to the checker at depth 2: allowed; one level more is not.
	sub := map[string]string{HeaderParent: orchID, HeaderDepth: "1", HeaderChain: orchID}
	if out := decideWith(t, fx, teamKey("2"), map[string]any{"phase": "delegate", "target_agent": "checker"}, sub); out["decision"] != "allow" ||
		out["delegation"].(map[string]any)["headers"].(map[string]any)[HeaderChain] != orchID+","+w1ID {
		t.Fatalf("nested delegate: %v", out)
	}
	tooDeep := map[string]string{HeaderParent: "researcher", HeaderRoot: "orchestrator", HeaderChain: orchID + "," + w1ID, HeaderDepth: "3"}
	if out := decideWith(t, fx, teamKey("4"), map[string]any{"phase": "model_call"}, tooDeep); !hasRule(out, "delegation_depth_exceeded") {
		t.Fatalf("depth 3 of 2: %v", out)
	}
	loop := map[string]string{HeaderParent: "orchestrator", HeaderChain: w1ID + "," + orchID}
	if out := decideWith(t, fx, teamKey("2"), map[string]any{"phase": "model_call"}, loop); !hasRule(out, "delegation_loop") {
		t.Fatalf("loop: %v", out)
	}
}

func TestFanOutPerRun(t *testing.T) {
	fx := setupTeam(t, bundle.Delegation{MaxDepth: 3, MaxFanOut: 1})
	ask := func(target, trace string) map[string]any {
		return decideWith(t, fx, teamKey("1"), map[string]any{"phase": "delegate", "target_agent": target, "trace_id": trace}, nil)
	}
	if out := ask("researcher", "run-1"); out["decision"] != "allow" {
		t.Fatalf("first: %v", out)
	}
	if out := ask("researcher", "run-1"); out["decision"] != "allow" {
		t.Fatalf("same sub-agent again: %v", out)
	}
	if out := ask("executor", "run-1"); !hasRule(out, "delegation_fan_out_exceeded") || out["decision"] != "deny" {
		t.Fatalf("second sub-agent: %v", out)
	}
	if out := ask("executor", "run-2"); hasRule(out, "delegation_fan_out_exceeded") {
		t.Fatalf("other run: %v", out)
	}
}

func TestUnlistedDelegationNeedsApprovalWhenAllowed(t *testing.T) {
	fx := setupTeam(t, bundle.Delegation{AllowUnlisted: true})
	out := decideWith(t, fx, teamKey("1"), map[string]any{"phase": "delegate", "target_agent": "stranger"}, nil)
	if out["decision"] != "require_approval" || hasRule(out, "delegation_not_member") || !hasRule(out, "undeclared_delegation") {
		t.Fatalf("unlisted: %v", out)
	}
}

// Model cost of delegated work counts against the root orchestrator's cost cap.
func TestDelegatedModelCostIsBilledToTheRoot(t *testing.T) {
	fx := setupTeam(t, bundle.Delegation{})
	fx.store.SetPrice(tenantID, "gpt-4.1", control.ModelPrice{InputPer1K: 0.002, OutputPer1K: 0.008})
	req := httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(`{"model":"gpt-4.1","messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("x-agent-key", teamKey("2"))
	req.Header.Set(HeaderParent, "orchestrator")
	w := httptest.NewRecorder()
	fx.public.ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("status %d %s", w.Code, w.Body.String())
	}
	tn := fx.store.Tenant(tenantID)
	if got := fx.store.CostMTD(tn.Agents[orchID]); got < 0.0099 || got > 0.0101 {
		t.Fatalf("orchestrator cost = %v", got)
	}
	if got := fx.store.CostMTD(tn.Agents[w1ID]); got != 0 {
		t.Fatalf("sub-agent cost = %v", got)
	}
}
