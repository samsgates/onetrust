package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"net/netip"
	"testing"
	"time"

	"platform/gateway/internal/bundle"
)

// withAccess reloads the fixture's tenant with access rules and a change to the manifest.
func withAccess(t *testing.T, fx *fixture, rules []bundle.AccessRule, mutate func(m *bundle.Manifest)) {
	t.Helper()
	cur := fx.store.Tenant(tenantID)
	m := *cur.Manifest
	m.Agents = append([]bundle.Agent(nil), cur.Manifest.Agents...)
	m.AccessRules = rules
	if mutate != nil {
		mutate(&m)
	}
	fx.store.Put(bundle.Compile(context.Background(), cur.Revision+1, "def", &m))
}

func decideFrom(t *testing.T, fx *fixture, remote string, headers map[string]string, body map[string]any) map[string]any {
	t.Helper()
	b, _ := json.Marshal(body)
	req := httptest.NewRequest("POST", "/v1/decide", bytes.NewReader(b))
	req.RemoteAddr = remote
	req.Header.Set("x-agent-key", key)
	req.Header.Set("content-type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	fx.public.ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("decide: %d %s", w.Code, w.Body.String())
	}
	return decode(t, w)
}

func rulesIn(out map[string]any, list string) []string {
	var names []string
	ds, _ := out[list].([]any)
	for _, d := range ds {
		m := d.(map[string]any)
		if m["policy"] == "_access" || m["policy"] == "_builtin" {
			names = append(names, m["rule"].(string))
		}
	}
	return names
}

func allAgents() bundle.Assignments {
	return bundle.Assignments{Include: bundle.AssignmentSet{All: true}}
}

var plainCall = map[string]any{"phase": "model_call", "model": "gpt-4.1"}

func TestDisabledIdentityIsDenied(t *testing.T) {
	fx := setup(t, 0)
	withAccess(t, fx, nil, func(m *bundle.Manifest) {
		m.Agents[0].Identity = &bundle.Identity{IdentityID: "id-1", Subject: "spiffe://acme/agent/" + agentID, Status: "disabled"}
	})
	out := decideFrom(t, fx, "10.0.0.1:1000", nil, plainCall)
	if out["decision"] != "deny" || rulesIn(out, "decisions")[0] != "identity_disabled" {
		t.Fatalf("disabled identity: %v", out)
	}
	withAccess(t, fx, nil, func(m *bundle.Manifest) {
		m.Agents[0].Identity = &bundle.Identity{IdentityID: "id-1", Subject: "spiffe://acme/agent/" + agentID, Status: "active"}
	})
	if out := decideFrom(t, fx, "10.0.0.1:1000", nil, plainCall); out["decision"] != "allow" {
		t.Fatalf("active identity: %v", out)
	}
}

func TestNetworkRuleBlocksOutsideAllowedNetworks(t *testing.T) {
	fx := setup(t, 0)
	withAccess(t, fx, []bundle.AccessRule{{RuleID: "r1", Name: "Corporate network only", State: "on", Assignments: allAgents(), GrantControl: "block",
		Conditions: bundle.Conditions{Networks: &bundle.NetworkCondition{Mode: "not_in", CIDRs: []string{"10.0.0.0/8", "2001:db8::/32"}}}}}, nil)
	if out := decideFrom(t, fx, "10.20.30.40:5555", nil, plainCall); out["decision"] != "allow" {
		t.Fatalf("inside: %v", out)
	}
	if out := decideFrom(t, fx, "[2001:db8::7]:5555", nil, plainCall); out["decision"] != "allow" {
		t.Fatalf("inside v6: %v", out)
	}
	out := decideFrom(t, fx, "203.0.113.9:5555", nil, plainCall)
	if out["decision"] != "deny" || rulesIn(out, "decisions")[0] != "Corporate network only" {
		t.Fatalf("outside: %v", out)
	}
	// An untrusted peer cannot claim an inside address with X-Forwarded-For.
	if out := decideFrom(t, fx, "203.0.113.9:5555", map[string]string{"X-Forwarded-For": "10.1.1.1"}, plainCall); out["decision"] != "deny" {
		t.Fatalf("spoofed XFF: %v", out)
	}
	// Behind a trusted load balancer, the forwarded client address counts.
	fx.srv.Cfg.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("192.168.0.0/16")}
	if out := decideFrom(t, fx, "192.168.1.1:443", map[string]string{"X-Forwarded-For": "203.0.113.9, 10.1.1.1"}, plainCall); out["decision"] != "allow" {
		t.Fatalf("trusted proxy, inside client: %v", out)
	}
	if out := decideFrom(t, fx, "192.168.1.1:443", map[string]string{"X-Forwarded-For": "10.1.1.1, 203.0.113.9"}, plainCall); out["decision"] != "deny" {
		t.Fatalf("trusted proxy, outside client: %v", out)
	}
	if out["access"] != nil {
		t.Fatalf("access facts leaked into the response")
	}
}

func TestScheduleRuleUsesTimeZone(t *testing.T) {
	fx := setup(t, 0) // clock: Wednesday 10:00 UTC
	rule := func(tz string) []bundle.AccessRule {
		return []bundle.AccessRule{{RuleID: "r2", Name: "Business hours", State: "on", Assignments: allAgents(), GrantControl: "block",
			Conditions: bundle.Conditions{Schedule: &bundle.ScheduleCondition{Mode: "not_in", Days: []int{1, 2, 3, 4, 5}, Start: "08:00", End: "18:00", Timezone: tz}}}}
	}
	withAccess(t, fx, rule(""), nil)
	if out := decideFrom(t, fx, "10.0.0.1:1", nil, plainCall); out["decision"] != "allow" {
		t.Fatalf("in hours (agent zone UTC): %v", out)
	}
	withAccess(t, fx, rule("Asia/Tokyo"), nil) // 19:00 in Tokyo
	if out := decideFrom(t, fx, "10.0.0.1:1", nil, plainCall); out["decision"] != "deny" {
		t.Fatalf("after hours in Tokyo: %v", out)
	}
}

func TestEnvironmentRuleRequiresApprovalAndReportOnlyDoesNotEnforce(t *testing.T) {
	fx := setup(t, 0)
	rules := []bundle.AccessRule{
		{RuleID: "r3", Name: "Approve outside production", State: "on", Priority: 10, Assignments: allAgents(), GrantControl: "require_approval",
			Conditions: bundle.Conditions{Environments: &bundle.ValuesCondition{Mode: "not_in", Values: []string{"prod"}}}},
		{RuleID: "r4", Name: "Trial: block risky prompts", State: "report_only", Priority: 20, Assignments: allAgents(), GrantControl: "block",
			Conditions: bundle.Conditions{Risk: &bundle.RiskCondition{MinLevel: "medium"}}},
	}
	withAccess(t, fx, rules, nil)
	out := decideFrom(t, fx, "10.0.0.1:1", map[string]string{"x-agent-environment": "dev"}, plainCall)
	if out["decision"] != "require_approval" {
		t.Fatalf("dev: %v", out)
	}
	// Declared environment through the body context works too.
	body := map[string]any{"phase": "model_call", "model": "gpt-4.1", "context": map[string]any{"environment": "PROD"}, "content": []string{"my email is jane@example.com"}}
	out = decideFrom(t, fx, "10.0.0.1:1", nil, body)
	if out["decision"] == "require_approval" || out["decision"] == "deny" {
		t.Fatalf("prod: %v", out)
	}
	if m := rulesIn(out, "monitored"); len(m) != 1 || m[0] != "Trial: block risky prompts" {
		t.Fatalf("report-only rule should be monitored: %v", out["monitored"])
	}
}

func TestOperationExclusionCredentialAgeAndInvalidRules(t *testing.T) {
	fx := setup(t, 0)
	old := time.Date(2026, 8, 1, 0, 0, 0, 0, time.UTC).Format(time.RFC3339Nano) // 130 days before the clock
	rules := []bundle.AccessRule{
		{RuleID: "r5", Name: "Read only for tier 2", State: "on", Assignments: bundle.Assignments{Include: bundle.AssignmentSet{RiskTiers: []int{2}}}, GrantControl: "block",
			Conditions: bundle.Conditions{Operations: []string{"write"}}},
		{RuleID: "r6", Name: "Rotate keys", State: "on", Assignments: bundle.Assignments{Include: bundle.AssignmentSet{All: true}, Exclude: bundle.AssignmentSet{Platforms: []string{"servicenow"}}}, GrantControl: "block",
			Conditions: bundle.Conditions{CredentialAgeDays: &bundle.AgeCondition{Over: 90}}},
	}
	withAccess(t, fx, rules, func(m *bundle.Manifest) { m.Agents[0].Keys[0].CreatedAt = old })
	read := map[string]any{"phase": "tool_call", "action": map[string]any{"tool": "servicenow.incident.read"}}
	out := decideFrom(t, fx, "10.0.0.1:1", nil, read)
	if got := rulesIn(out, "decisions"); len(got) != 1 || got[0] != "Rotate keys" {
		t.Fatalf("old key should be blocked, read allowed by r5: %v", out)
	}
	// Excluding the agent's platform lifts the key-age rule; the write is still blocked.
	withAccess(t, fx, rules, func(m *bundle.Manifest) { m.Agents[0].Keys[0].CreatedAt = old; m.Agents[0].Platform = "ServiceNow" })
	if out := decideFrom(t, fx, "10.0.0.1:1", nil, read); out["decision"] == "deny" {
		t.Fatalf("excluded agent: %v", out)
	}
	write := map[string]any{"phase": "tool_call", "action": map[string]any{"tool": "servicenow.incident.update"}}
	if out := decideFrom(t, fx, "10.0.0.1:1", nil, write); out["decision"] != "deny" {
		t.Fatalf("write: %v", out)
	}
	// A rule the gateway cannot parse fails closed when it is on.
	withAccess(t, fx, []bundle.AccessRule{{RuleID: "r7", Name: "Broken", State: "on", Assignments: allAgents(), GrantControl: "block",
		Conditions: bundle.Conditions{Networks: &bundle.NetworkCondition{Mode: "in", CIDRs: []string{"not-a-network"}}}}}, nil)
	if out := decideFrom(t, fx, "10.0.0.1:1", nil, plainCall); out["decision"] != "deny" || rulesIn(out, "decisions")[0] != "access_rule_invalid" {
		t.Fatalf("invalid rule: %v", out)
	}
	// Output checks are not covered unless the rule names the phase.
	withAccess(t, fx, []bundle.AccessRule{{RuleID: "r8", Name: "Block all", State: "on", Assignments: allAgents(), GrantControl: "block"}}, nil)
	if out := decideFrom(t, fx, "10.0.0.1:1", nil, map[string]any{"phase": "output", "content": []string{"hello"}}); out["decision"] != "allow" {
		t.Fatalf("output phase: %v", out)
	}
}

func TestInSchedule(t *testing.T) {
	night := &bundle.ScheduleCondition{Mode: "in", Days: []int{5}, Start: "22:00", End: "06:00"} // Friday night
	cases := []struct {
		at   time.Time
		want bool
	}{
		{time.Date(2026, 12, 11, 23, 0, 0, 0, time.UTC), true},  // Friday 23:00
		{time.Date(2026, 12, 12, 5, 59, 0, 0, time.UTC), true},  // Saturday 05:59, window began Friday
		{time.Date(2026, 12, 12, 6, 0, 0, 0, time.UTC), false},  // Saturday 06:00
		{time.Date(2026, 12, 12, 23, 0, 0, 0, time.UTC), false}, // Saturday 23:00
		{time.Date(2026, 12, 11, 5, 0, 0, 0, time.UTC), false},  // Friday 05:00 belongs to Thursday's window
	}
	for _, c := range cases {
		if got := inSchedule(night, c.at, "UTC"); got != c.want {
			t.Errorf("%s: got %v", c.at, got)
		}
	}
}

func TestClientIP(t *testing.T) {
	trusted := []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}
	r := httptest.NewRequest("GET", "/", nil)
	r.RemoteAddr = "198.51.100.1:9"
	r.Header.Set("X-Forwarded-For", "1.2.3.4")
	if got := ClientIP(r, trusted).String(); got != "198.51.100.1" {
		t.Fatalf("untrusted peer: %s", got)
	}
	r.RemoteAddr = "10.0.0.2:9"
	r.Header.Set("X-Forwarded-For", "1.2.3.4, 10.0.0.9")
	if got := ClientIP(r, trusted).String(); got != "1.2.3.4" {
		t.Fatalf("trusted chain: %s", got)
	}
	r.Header.Set("X-Forwarded-For", "garbage")
	if got := ClientIP(r, trusted).String(); got != "10.0.0.2" {
		t.Fatalf("bad header: %s", got)
	}
}
