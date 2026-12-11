package policy

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const refDir = "../../../../policies/reference"

func read(t *testing.T, name string) string {
	b, err := os.ReadFile(filepath.Join(refDir, name))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// Every reference policy compiles and its shipped tests pass in the embedded engine.
func TestReferencePolicies(t *testing.T) {
	for _, key := range []string{"itsm_high_impact", "cost_cap", "pii_redaction", "delegation_tracking"} {
		src := read(t, key+".rego")
		if c := Compile(src); !c.OK || c.Package != PackagePrefix+key {
			t.Fatalf("%s compile: %+v", key, c)
		}
		res, err := Test(context.Background(), src, read(t, key+"_test.rego"))
		if err != nil {
			t.Fatalf("%s tests: %v", key, err)
		}
		if res.Failed != 0 || res.Passed == 0 {
			t.Fatalf("%s tests: %+v", key, res)
		}
	}
}

func TestCompileRejects(t *testing.T) {
	if c := Compile("package other\nimport rego.v1\ndecisions contains {\"result\":\"allow\",\"rule\":\"x\"} if true"); c.OK {
		t.Fatal("package outside platform.policies accepted")
	}
	if c := Compile("package platform.policies.x\nimport rego.v1\nallow if true"); c.OK || !strings.Contains(strings.Join(c.Errors, " "), "decisions") {
		t.Fatalf("module without decisions accepted: %+v", c)
	}
	if c := Compile("package platform.policies.x\ndecisions contains {"); c.OK {
		t.Fatal("syntax error accepted")
	}
}

func TestPrecedence(t *testing.T) {
	ds := []Decision{{Result: "redact"}, {Result: "route"}, {Result: "require_approval"}, {Result: "allow"}}
	if got := Combine(ds); got != "require_approval" {
		t.Fatalf("got %s", got)
	}
	if got := Combine(append(ds, Decision{Result: "deny"})); got != "deny" {
		t.Fatalf("got %s", got)
	}
	if Combine(nil) != "allow" {
		t.Fatal("empty should allow")
	}
	if !Stronger("throttle", "route") || Stronger("transform", "redact") {
		t.Fatal("order wrong")
	}
}

func TestEvaluateMany(t *testing.T) {
	src := read(t, "cost_cap.rego")
	inputs := []any{
		map[string]any{"phase": "model_call", "agent": map[string]any{"fallback_model": "small", "contract": map[string]any{"cost_cap_monthly": 100}}, "context": map[string]any{"cost_mtd": 95}},
		map[string]any{"phase": "model_call", "agent": map[string]any{"fallback_model": "small", "contract": map[string]any{"cost_cap_monthly": 100}}, "context": map[string]any{"cost_mtd": 100}},
		map[string]any{"phase": "model_call", "agent": map[string]any{"fallback_model": "small", "contract": map[string]any{"cost_cap_monthly": 100}}, "context": map[string]any{"cost_mtd": 10}},
	}
	out, errs := EvaluateMany(context.Background(), src, inputs)
	if len(errs) != 0 {
		t.Fatal(errs)
	}
	if Combine(out[0]) != "route" || out[0][0].TargetModel != "small" || Combine(out[1]) != "throttle" || Combine(out[2]) != "allow" {
		t.Fatalf("unexpected %+v", out)
	}
}
