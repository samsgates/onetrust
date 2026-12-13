// Package policy embeds the Open Policy Agent engine. Every policy is a Rego module in
// package platform.policies.<key> that exposes a set rule `decisions`; each element is an
// object with at least "result" (allow, deny, redact, transform, require_approval, route,
// throttle) and "rule". The same code path serves enforcement, the authoring endpoints
// (compile, test) and dry runs, so what an author tests is exactly what the gateway runs.
package policy

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/open-policy-agent/opa/v1/ast"
	"github.com/open-policy-agent/opa/v1/rego"
	"github.com/open-policy-agent/opa/v1/tester"
)

const PackagePrefix = "platform.policies."

var blockedBuiltins = map[string]bool{
	"http.send":          true,
	"net.lookup_ip_addr": true,
	"opa.runtime":        true,
}

// restrictedCapabilities strips network and runtime-env builtins so tenant Rego policies
// cannot perform SSRF or exfiltrate gateway environment variables/secrets.
var safeCapabilities = func() *ast.Capabilities {
	base := ast.CapabilitiesForThisVersion()
	filtered := make([]*ast.Builtin, 0, len(base.Builtins))
	for _, b := range base.Builtins {
		if !blockedBuiltins[b.Name] {
			filtered = append(filtered, b)
		}
	}
	out := *base
	out.Builtins = filtered
	return &out
}()

// Results in order of precedence, strongest first.
var Precedence = []string{"deny", "require_approval", "throttle", "route", "redact", "transform", "allow"}

func rank(result string) int {
	for i, r := range Precedence {
		if r == result {
			return i
		}
	}
	return len(Precedence) // unknown results never win
}

// Stronger reports whether result a takes precedence over b.
func Stronger(a, b string) bool { return rank(a) < rank(b) }

// Combine returns the strongest result in a list of decisions, "allow" when empty.
func Combine(decisions []Decision) string {
	best := "allow"
	for _, d := range decisions {
		if rank(d.Result) < rank(best) {
			best = d.Result
		}
	}
	return best
}

// Decision is one element of a policy's decisions set, plus the policy that produced it.
type Decision struct {
	Policy      string         `json:"policy,omitempty"`
	Mode        string         `json:"mode,omitempty"`
	Result      string         `json:"result"`
	Rule        string         `json:"rule"`
	Reason      string         `json:"reason,omitempty"`
	TargetModel string         `json:"target_model,omitempty"`
	Route       string         `json:"route,omitempty"`
	TimeoutS    int            `json:"timeout_s,omitempty"`
	OnTimeout   string         `json:"on_timeout,omitempty"`
	Entities    []string       `json:"entities,omitempty"`
	Extra       map[string]any `json:"extra,omitempty"`
}

// FromValue converts one Rego set element into a Decision.
func FromValue(v any) (Decision, error) {
	m, ok := v.(map[string]any)
	if !ok {
		return Decision{}, fmt.Errorf("decision is not an object: %T", v)
	}
	d := Decision{Extra: map[string]any{}}
	for k, val := range m {
		switch k {
		case "result":
			d.Result, _ = val.(string)
		case "rule":
			d.Rule, _ = val.(string)
		case "reason":
			d.Reason, _ = val.(string)
		case "target_model":
			d.TargetModel, _ = val.(string)
		case "route":
			d.Route, _ = val.(string)
		case "on_timeout":
			d.OnTimeout, _ = val.(string)
		case "timeout_s":
			d.TimeoutS = toInt(val)
		case "entities":
			if arr, ok := val.([]any); ok {
				for _, e := range arr {
					if s, ok := e.(string); ok {
						d.Entities = append(d.Entities, s)
					}
				}
			}
		default:
			d.Extra[k] = val
		}
	}
	if rank(d.Result) >= len(Precedence) {
		return d, fmt.Errorf("unknown result %q in rule %q", d.Result, d.Rule)
	}
	if len(d.Extra) == 0 {
		d.Extra = nil
	}
	return d, nil
}

func toInt(v any) int {
	switch n := v.(type) {
	case int:
		return n
	case int64:
		return int(n)
	case float64:
		return int(n)
	case interface{ Int64() (int64, error) }:
		i, _ := n.Int64()
		return int(i)
	case interface{ String() string }:
		var i int
		fmt.Sscan(n.String(), &i)
		return i
	}
	return 0
}

// PackageOf parses a module and returns its package path without the "data." prefix.
func PackageOf(src string) (string, error) {
	m, err := ast.ParseModuleWithOpts("policy.rego", src, ast.ParserOptions{RegoVersion: ast.RegoV1})
	if err != nil {
		return "", err
	}
	return strings.TrimPrefix(m.Package.Path.String(), "data."), nil
}

// CompileResult is returned by the authoring endpoint.
type CompileResult struct {
	OK      bool     `json:"ok"`
	Errors  []string `json:"errors"`
	Package string   `json:"package,omitempty"`
}

// Compile checks that a module parses, type checks, lives under platform.policies and
// defines a decisions rule.
func Compile(src string) CompileResult {
	m, err := ast.ParseModuleWithOpts("policy.rego", src, ast.ParserOptions{RegoVersion: ast.RegoV1})
	if err != nil {
		return CompileResult{OK: false, Errors: splitErrors(err)}
	}
	pkg := strings.TrimPrefix(m.Package.Path.String(), "data.")
	var errs []string
	if !strings.HasPrefix(pkg, PackagePrefix) {
		errs = append(errs, fmt.Sprintf("package must start with %s (found %s)", PackagePrefix, pkg))
	}
	hasDecisions := false
	for _, r := range m.Rules {
		if r.Head.Name.String() == "decisions" || (len(r.Head.Reference) > 0 && r.Head.Reference[0].String() == "decisions") {
			hasDecisions = true
		}
	}
	if !hasDecisions {
		errs = append(errs, "the module must define a decisions set (decisions contains {...} if {...})")
	}
	c := ast.NewCompiler().WithDefaultRegoVersion(ast.RegoV1).WithCapabilities(safeCapabilities)
	c.Compile(map[string]*ast.Module{"policy.rego": m})
	if c.Failed() {
		errs = append(errs, splitErrors(c.Errors)...)
	}
	return CompileResult{OK: len(errs) == 0, Errors: nonNil(errs), Package: pkg}
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func splitErrors(err error) []string {
	var out []string
	var astErrs ast.Errors
	if errors.As(err, &astErrs) {
		for _, e := range astErrs {
			out = append(out, e.Error())
		}
		return out
	}
	return []string{err.Error()}
}

// TestResult is the outcome of running a policy's unit tests.
type TestResult struct {
	Passed  int        `json:"passed"`
	Failed  int        `json:"failed"`
	Results []TestCase `json:"results"`
}

type TestCase struct {
	Name  string `json:"name"`
	Pass  bool   `json:"pass"`
	Error string `json:"error,omitempty"`
}

// Test runs the test_ rules in testsSrc against the policy module.
func Test(ctx context.Context, src, testsSrc string) (TestResult, error) {
	opts := ast.ParserOptions{RegoVersion: ast.RegoV1}
	pm, err := ast.ParseModuleWithOpts("policy.rego", src, opts)
	if err != nil {
		return TestResult{}, err
	}
	tm, err := ast.ParseModuleWithOpts("policy_test.rego", testsSrc, opts)
	if err != nil {
		return TestResult{}, err
	}
	// Verify both policy and test modules against restricted capabilities before running tests.
	cc := ast.NewCompiler().WithDefaultRegoVersion(ast.RegoV1).WithCapabilities(safeCapabilities)
	cc.Compile(map[string]*ast.Module{"policy.rego": pm, "policy_test.rego": tm})
	if cc.Failed() {
		return TestResult{}, cc.Errors
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	ch, err := tester.NewRunner().SetDefaultRegoVersion(ast.RegoV1).SetTimeout(10*time.Second).
		Run(ctx, map[string]*ast.Module{"policy.rego": pm, "policy_test.rego": tm})
	if err != nil {
		return TestResult{}, err
	}
	out := TestResult{Results: []TestCase{}}
	for r := range ch {
		if r.Skip {
			continue
		}
		tc := TestCase{Name: r.Name, Pass: r.Pass()}
		if r.Error != nil {
			tc.Error = r.Error.Error()
		} else if r.Fail {
			tc.Error = "test rule evaluated to false or undefined"
		}
		if tc.Pass {
			out.Passed++
		} else {
			out.Failed++
		}
		out.Results = append(out.Results, tc)
	}
	sort.Slice(out.Results, func(i, j int) bool { return out.Results[i].Name < out.Results[j].Name })
	return out, nil
}

// Module is one active policy in a bundle.
type Module struct {
	Key      string
	Version  int
	Mode     string // monitor | enforce
	FailMode string // open | closed
	Phases   []string
	Rego     string
}

// Set is a compiled group of policies with one prepared query per policy.
type Set struct {
	queries map[string]rego.PreparedEvalQuery
	modules map[string]Module
	Errors  map[string]string // policies that failed to compile are excluded and reported
}

// NewSet compiles every module separately (so one broken policy cannot take the rest down)
// and prepares its decisions query.
func NewSet(ctx context.Context, mods []Module) *Set {
	s := &Set{queries: map[string]rego.PreparedEvalQuery{}, modules: map[string]Module{}, Errors: map[string]string{}}
	for _, m := range mods {
		pkg, err := PackageOf(m.Rego)
		if err != nil {
			s.Errors[m.Key] = err.Error()
			continue
		}
		if !strings.HasPrefix(pkg, PackagePrefix) {
			s.Errors[m.Key] = fmt.Sprintf("package must start with %s (found %s)", PackagePrefix, pkg)
			continue
		}
		q, err := rego.New(
			rego.Query("data."+pkg+".decisions"),
			rego.Module(m.Key+".rego", m.Rego),
			rego.SetRegoVersion(ast.RegoV1),
			rego.Capabilities(safeCapabilities),
			rego.StrictBuiltinErrors(false),
		).PrepareForEval(ctx)
		if err != nil {
			s.Errors[m.Key] = err.Error()
			continue
		}
		s.queries[m.Key] = q
		s.modules[m.Key] = m
	}
	return s
}

func (s *Set) Module(key string) (Module, bool) { m, ok := s.modules[key]; return m, ok }

// Has reports whether a policy compiled into this set.
func (s *Set) Has(key string) bool { _, ok := s.queries[key]; return ok }

// Eval evaluates one policy for one input.
func (s *Set) Eval(ctx context.Context, key string, input any) ([]Decision, error) {
	q, ok := s.queries[key]
	if !ok {
		if e, bad := s.Errors[key]; bad {
			return nil, fmt.Errorf("policy %s did not compile: %s", key, e)
		}
		return nil, fmt.Errorf("policy %s is not in the bundle", key)
	}
	rs, err := q.Eval(ctx, rego.EvalInput(input))
	if err != nil {
		return nil, err
	}
	m := s.modules[key]
	var out []Decision
	for _, r := range rs {
		for _, e := range r.Expressions {
			arr, ok := e.Value.([]any)
			if !ok {
				continue
			}
			for _, v := range arr {
				d, err := FromValue(v)
				if err != nil {
					return out, err
				}
				d.Policy, d.Mode = key, m.Mode
				out = append(out, d)
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Result != out[j].Result {
			return rank(out[i].Result) < rank(out[j].Result)
		}
		return out[i].Rule < out[j].Rule
	})
	return out, nil
}

// EvaluateMany compiles one module and evaluates it for many inputs (policy dry runs).
func EvaluateMany(ctx context.Context, src string, inputs []any) ([][]Decision, []string) {
	set := NewSet(ctx, []Module{{Key: "candidate", Mode: "enforce", Rego: src}})
	if e, bad := set.Errors["candidate"]; bad {
		return make([][]Decision, len(inputs)), []string{e}
	}
	out := make([][]Decision, len(inputs))
	var errs []string
	for i, in := range inputs {
		if err := ctx.Err(); err != nil {
			errs = append(errs, fmt.Sprintf("cancelled after %d/%d inputs: %v", i, len(inputs), err))
			for j := i; j < len(inputs); j++ {
				out[j] = []Decision{}
			}
			break
		}
		ds, err := set.Eval(ctx, "candidate", in)
		if err != nil {
			errs = append(errs, fmt.Sprintf("input %d: %v", i, err))
		}
		for j := range ds {
			ds[j].Policy = ""
		}
		if ds == nil {
			ds = []Decision{}
		}
		out[i] = ds
	}
	return out, nonNil(errs)
}
