package server

import (
	"context"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"platform/gateway/internal/bundle"
	"platform/gateway/internal/control"
	"platform/gateway/internal/fga"
)

// An agent whose PII checks Microsoft Purview enforces inline: the gateway skips its own PII
// detector (no redaction), still runs the secrets detector, and reports what it skipped.
func TestVendorCoveredDetectorsAreSkipped(t *testing.T) {
	const covered, plain = "00000000-0000-4000-8000-0000000000d1", "00000000-0000-4000-8000-0000000000d2"
	pol := []string{"pii-redaction"}
	m := &bundle.Manifest{TenantID: tenantID, TenantSlug: "acme", StalenessLimitSeconds: 86400,
		Policies: []bundle.Policy{{Key: "pii-redaction", Version: 1, Mode: "enforce", FailMode: "closed", Phases: []string{"model_call", "tool_call", "output"}, Rego: refPolicy(t, "pii_redaction")}},
		Agents: []bundle.Agent{
			{AgentID: covered, Slug: "covered", Name: "Covered", State: "Active", RiskTier: 3, Policies: pol, GovernedBy: []string{"microsoft_purview"}, SkipDetectors: map[string]string{"pii": "microsoft_purview"}},
			{AgentID: plain, Slug: "plain", Name: "Plain", State: "Active", RiskTier: 3, Policies: pol},
		}}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	ctl := control.New("http://127.0.0.1:1", strings.Repeat("t", 40))
	store := bundle.NewStore(ctl, nil, log)
	tn := bundle.Compile(context.Background(), 1, "abc", m)
	if len(tn.Policies.Errors) != 0 {
		t.Fatalf("policy errors: %v", tn.Policies.Errors)
	}
	store.Put(tn)
	eng := NewEngine(store, fga.New("", "", "", "", time.Minute), nil, ctl, log, false)
	req := DecideRequest{Phase: "model_call", Content: []string{"Customer jane@example.com asked for a refund"}}

	out := eng.Decide(context.Background(), tn, &tn.Manifest.Agents[1], req)
	if out.Decision != "redact" || out.Detectors.Skipped != nil {
		t.Fatalf("uncovered agent should be redacted by OneTrust: %+v", out)
	}
	out = eng.Decide(context.Background(), tn, &tn.Manifest.Agents[0], req)
	if out.Decision != "allow" || len(out.RedactEntities) != 0 || out.Detectors.Skipped["pii"] != "microsoft_purview" {
		t.Fatalf("covered agent should skip the PII check: %+v", out)
	}
	secret := DecideRequest{Phase: "model_call", Content: []string{"use key AKIAABCDEFGHIJKLMNOP"}}
	if out = eng.Decide(context.Background(), tn, &tn.Manifest.Agents[0], secret); out.Decision != "deny" {
		t.Fatalf("checks the vendor does not cover still run: %+v", out)
	}
}
