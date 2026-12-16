package server

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"platform/gateway/internal/bundle"
	"platform/gateway/internal/detect"
	"platform/gateway/internal/policy"
)

// Agent identity and context-based access rules (conditional access for agents). After the
// agent key resolves to an identity, every call is checked against the tenant's access rules:
// a rule whose assignments include the agent and whose conditions all match the call applies
// its grant control (block or require approval). Rules in report_only state are recorded as
// monitored decisions and never enforced.

// HeaderEnvironment lets an agent declare the environment it runs in (prod, test, dev...).
const HeaderEnvironment = "x-agent-environment"

// Caller is what the gateway knows about a call outside its body: the network address it came
// from, the key prefix it authenticated with and the environment it declared.
type Caller struct {
	IP          netip.Addr
	KeyPrefix   string
	Environment string
}

type callerCtxKey struct{}

// WithCaller attaches caller details to a request context.
func WithCaller(ctx context.Context, c Caller) context.Context {
	return context.WithValue(ctx, callerCtxKey{}, c)
}

// CallerFrom returns the caller details of a request context (zero value when absent).
func CallerFrom(ctx context.Context) Caller {
	c, _ := ctx.Value(callerCtxKey{}).(Caller)
	return c
}

// withCaller records the caller's IP address, key prefix and environment for access rules.
func (s *Server) withCaller(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		prefix, _, _ := strings.Cut(strings.TrimSpace(agentKey(r)), ".")
		c := Caller{IP: ClientIP(r, s.Cfg.TrustedProxies), KeyPrefix: prefix, Environment: strings.ToLower(strings.TrimSpace(r.Header.Get(HeaderEnvironment)))}
		next.ServeHTTP(w, r.WithContext(WithCaller(r.Context(), c)))
	})
}

// ClientIP is the TCP peer, unless the peer is a trusted proxy: then the right-most address in
// X-Forwarded-For that is not itself a trusted proxy. Callers cannot spoof their address by
// sending X-Forwarded-For directly.
func ClientIP(r *http.Request, trusted []netip.Prefix) netip.Addr {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	peer, err := netip.ParseAddr(host)
	if err != nil {
		return netip.Addr{}
	}
	peer = peer.Unmap()
	isTrusted := func(a netip.Addr) bool {
		for _, p := range trusted {
			if p.Contains(a) {
				return true
			}
		}
		return false
	}
	if !isTrusted(peer) {
		return peer
	}
	var hops []string
	for _, h := range r.Header.Values("X-Forwarded-For") {
		hops = append(hops, strings.Split(h, ",")...)
	}
	ip := peer
	for i := len(hops) - 1; i >= 0; i-- {
		a, err := netip.ParseAddr(strings.TrimSpace(hops[i]))
		if err != nil {
			break
		}
		ip = a.Unmap()
		if !isTrusted(ip) {
			break
		}
	}
	return ip
}

// RequestRisk grades a request from the detector results: none, low, medium or high.
func RequestRisk(d detect.Result) string {
	switch {
	case d.Secrets.Found || d.Injection.Score >= 0.75:
		return "high"
	case d.Injection.Score >= 0.4 || d.PII.Count > 0:
		return "medium"
	case d.Injection.Score > 0 || len(d.Injection.Signals) > 0:
		return "low"
	}
	return "none"
}

var riskRank = map[string]int{"none": 0, "low": 1, "medium": 2, "high": 3}

// accessFacts are the facts about one call that access rule conditions test.
type accessFacts struct {
	Now           time.Time
	IP            netip.Addr
	Environment   string
	Phase         string
	Operation     string
	Risk          string
	Delegated     bool
	CredentialAge int // whole days; -1 when unknown
	AgentTimezone string
}

func (f accessFacts) input(id *bundle.Identity) map[string]any {
	ip := ""
	if f.IP.IsValid() {
		ip = f.IP.String()
	}
	out := map[string]any{"ip": ip, "environment": f.Environment, "request_risk": f.Risk, "delegated": f.Delegated, "credential_age_days": f.CredentialAge}
	if id != nil {
		out["identity"] = map[string]any{"id": id.IdentityID, "subject": id.Subject, "status": id.Status}
	}
	return out
}

func credentialAge(a *bundle.Agent, prefix string, now time.Time) int {
	if prefix == "" {
		return -1
	}
	k := a.Key(prefix)
	if k == nil || k.CreatedAt == "" {
		return -1
	}
	t, err := time.Parse(time.RFC3339Nano, k.CreatedAt)
	if err != nil {
		return -1
	}
	return int(now.Sub(t).Hours() / 24)
}

func (e *Engine) accessFacts(ctx context.Context, a *bundle.Agent, req DecideRequest, det detect.Result, delegated bool) accessFacts {
	c := CallerFrom(ctx)
	env := c.Environment
	if env == "" {
		if v, ok := req.Context["environment"].(string); ok {
			env = strings.ToLower(strings.TrimSpace(v))
		}
	}
	now := e.Now()
	return accessFacts{Now: now, IP: c.IP, Environment: env, Phase: req.Phase, Operation: req.Action.Operation, Risk: RequestRisk(det),
		Delegated: delegated, CredentialAge: credentialAge(a, c.KeyPrefix, now), AgentTimezone: a.Timezone}
}

// checkIdentity denies every call from an identity that is not active.
func checkIdentity(a *bundle.Agent) []policy.Decision {
	if a.Identity.Active() {
		return nil
	}
	return []policy.Decision{builtin("deny", "identity_"+a.Identity.Status, "The agent's identity is "+a.Identity.Status)}
}

// checkAccessRules evaluates the tenant's access rules for one call.
func checkAccessRules(t *bundle.Tenant, a *bundle.Agent, f accessFacts) (enforced, monitored []policy.Decision) {
	for _, r := range t.AccessRules {
		if !r.AppliesTo(a) {
			continue
		}
		if r.Invalid != "" {
			if r.State == "on" {
				enforced = append(enforced, policy.Decision{Policy: "_access", Mode: "enforce", Result: "deny", Rule: "access_rule_invalid",
					Reason: fmt.Sprintf("Access rule %q could not be evaluated (%s) and fails closed", r.Name, r.Invalid), Extra: map[string]any{"rule_id": r.RuleID}})
			}
			continue
		}
		matched, why := matchConditions(r.Conditions, f)
		if !matched {
			continue
		}
		d := policy.Decision{Policy: "_access", Rule: r.Name, Extra: map[string]any{"rule_id": r.RuleID, "matched": why}}
		reason := fmt.Sprintf("Access rule %q", r.Name)
		if len(why) > 0 {
			reason += ": " + strings.Join(why, ", ")
		}
		switch r.GrantControl {
		case "block":
			d.Result, d.Reason = "deny", reason+" blocks this call"
		case "require_approval":
			d.Result, d.Reason, d.Route = "require_approval", reason+" requires approval", a.ApprovalChan
		}
		if r.State == "report_only" {
			d.Mode = "monitor"
			monitored = append(monitored, d)
		} else {
			d.Mode = "enforce"
			enforced = append(enforced, d)
		}
	}
	return enforced, monitored
}

// requestPhases are the phases a rule covers when it has no phases condition.
var requestPhases = []string{"model_call", "tool_call", "delegate"}

// matchConditions reports whether every present condition matches, with a short description
// of each matched condition.
func matchConditions(c bundle.Conditions, f accessFacts) (bool, []string) {
	var why []string
	phases := c.Phases
	if len(phases) == 0 {
		phases = requestPhases
	}
	if !slices.Contains(phases, f.Phase) {
		return false, nil
	}
	if len(c.Phases) > 0 {
		why = append(why, "phase "+f.Phase)
	}
	if n := c.Networks; n != nil {
		inside := f.IP.IsValid() && n.Contains(f.IP)
		// An unknown address is never inside a named network.
		if (n.Mode == "in") != inside {
			return false, nil
		}
		ip := "unknown address"
		if f.IP.IsValid() {
			ip = f.IP.String()
		}
		if inside {
			why = append(why, "from "+ip)
		} else {
			why = append(why, ip+" is outside the allowed networks")
		}
	}
	if s := c.Schedule; s != nil {
		inside := inSchedule(s, f.Now, f.AgentTimezone)
		if (s.Mode == "in") != inside {
			return false, nil
		}
		if inside {
			why = append(why, "within "+s.Start+"-"+s.End)
		} else {
			why = append(why, "outside "+s.Start+"-"+s.End)
		}
	}
	if v := c.Environments; v != nil {
		in := f.Environment != "" && slices.ContainsFunc(v.Values, func(x string) bool { return strings.EqualFold(x, f.Environment) })
		if (v.Mode == "in") != in {
			return false, nil
		}
		env := f.Environment
		if env == "" {
			env = "undeclared"
		}
		why = append(why, "environment "+env)
	}
	if len(c.Operations) > 0 {
		if f.Operation == "" || !slices.Contains(c.Operations, f.Operation) {
			return false, nil
		}
		why = append(why, f.Operation+" operation")
	}
	if c.Risk != nil {
		if riskRank[f.Risk] < max(riskRank[c.Risk.MinLevel], 1) {
			return false, nil
		}
		why = append(why, f.Risk+" request risk")
	}
	if c.Delegated != nil {
		if *c.Delegated != f.Delegated {
			return false, nil
		}
		if f.Delegated {
			why = append(why, "called by an orchestrator")
		} else {
			why = append(why, "called directly")
		}
	}
	if c.CredentialAgeDays != nil {
		if f.CredentialAge < 0 || f.CredentialAge <= c.CredentialAgeDays.Over {
			return false, nil
		}
		why = append(why, fmt.Sprintf("key is %d days old", f.CredentialAge))
	}
	return true, why
}

var zones sync.Map // name -> *time.Location

func location(name string) *time.Location {
	if name == "" {
		return time.UTC
	}
	if l, ok := zones.Load(name); ok {
		return l.(*time.Location)
	}
	l, err := time.LoadLocation(name)
	if err != nil {
		l = time.UTC
	}
	zones.Store(name, l)
	return l
}

func clock(s string) (int, bool) {
	var h, m int
	if _, err := fmt.Sscanf(s, "%d:%d", &h, &m); err != nil || h < 0 || h > 23 || m < 0 || m > 59 {
		return 0, false
	}
	return h*60 + m, true
}

func isoDay(t time.Time) int {
	if t.Weekday() == time.Sunday {
		return 7
	}
	return int(t.Weekday())
}

// inSchedule reports whether now falls in the window on one of the days, in the rule's time
// zone (default: the agent's). A window whose end is before its start runs overnight and
// belongs to the day it starts on.
func inSchedule(s *bundle.ScheduleCondition, now time.Time, agentTZ string) bool {
	tz := s.Timezone
	if tz == "" {
		tz = agentTZ
	}
	local := now.In(location(tz))
	start, ok1 := clock(s.Start)
	end, ok2 := clock(s.End)
	if !ok1 || !ok2 {
		return false
	}
	days := s.Days
	if len(days) == 0 {
		days = []int{1, 2, 3, 4, 5, 6, 7}
	}
	m := local.Hour()*60 + local.Minute()
	day := isoDay(local)
	if start < end {
		return slices.Contains(days, day) && m >= start && m < end
	}
	prev := day - 1
	if prev == 0 {
		prev = 7
	}
	return (slices.Contains(days, day) && m >= start) || (slices.Contains(days, prev) && m < end)
}
