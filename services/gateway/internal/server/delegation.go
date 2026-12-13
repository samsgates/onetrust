package server

import (
	"context"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"platform/gateway/internal/bundle"
	"platform/gateway/internal/policy"
)

// Multi-agent systems (orchestrators, harnesses and their sub-agents).
//
// The calling agent is always the one its key authenticates. A sub-agent says who delegated
// the work with the delegation headers (or the decide API's "delegation" object); an
// orchestrator can also ask before delegating with phase "delegate" and a target agent.
// The gateway enforces the limits declared in the registry and signed into the bundle:
//
//   - the delegating agent must be known and not paused or retired (pausing an orchestrator
//     stops its whole team);
//   - the sub-agent must be a registered member of the delegating agent, unless that agent
//     allows unlisted sub-agents (OpenFGA's delegated_by relation is checked when configured);
//   - no agent may appear twice in a delegation chain (loops);
//   - the chain may not be deeper than the root orchestrator's max_depth;
//   - one agent may call at most max_fan_out distinct sub-agents within one trace.
//
// The same facts are passed to policies as input.delegation (see the delegation-tracking
// reference policy).

const (
	HeaderParent = "x-agent-parent"           // id or slug of the agent that delegated the work
	HeaderRoot   = "x-agent-root"             // id or slug of the orchestrator at the top of the chain
	HeaderDepth  = "x-agent-delegation-depth" // 1 for a direct sub-agent of the root, 2 below it, ...
	HeaderChain  = "x-agent-delegation-chain" // comma-separated ids or slugs from the root to the parent
)

// Delegation is the caller's delegation context.
type Delegation struct {
	Parent string   `json:"parent_agent,omitempty"`
	Root   string   `json:"root_agent,omitempty"`
	Depth  int      `json:"depth,omitempty"`
	Chain  []string `json:"chain,omitempty"`
}

func (d *Delegation) present() bool { return d != nil && d.Parent != "" }

// delegationFrom reads the delegation headers; nil when the call is not delegated.
func delegationFrom(r *http.Request) *Delegation {
	d := &Delegation{Parent: strings.TrimSpace(r.Header.Get(HeaderParent)), Root: strings.TrimSpace(r.Header.Get(HeaderRoot))}
	if v, err := strconv.Atoi(strings.TrimSpace(r.Header.Get(HeaderDepth))); err == nil && v > 0 && v < 256 {
		d.Depth = v
	}
	for _, c := range strings.Split(r.Header.Get(HeaderChain), ",") {
		if c = strings.TrimSpace(c); c != "" && len(d.Chain) < 65 {
			d.Chain = append(d.Chain, c)
		}
	}
	if d.Parent == "" && len(d.Chain) > 0 {
		d.Parent = d.Chain[len(d.Chain)-1]
	}
	if d.Parent == "" {
		return nil
	}
	return d
}

// fanOutTracker counts the distinct sub-agents each agent calls within one trace.
type fanOutTracker struct {
	mu   sync.Mutex
	sets map[string]*fanSet
}

type fanSet struct {
	children map[string]bool
	until    time.Time
}

const fanOutTTL = 30 * time.Minute

// admit records child under key unless that would exceed limit. It returns the number of
// distinct children after the call and whether the call is admitted.
func (f *fanOutTracker) admit(key, child string, limit int, now time.Time) (int, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.sets == nil || len(f.sets) > 200_000 {
		f.sets = map[string]*fanSet{}
	}
	s := f.sets[key]
	if s == nil || now.After(s.until) {
		s = &fanSet{children: map[string]bool{}}
		f.sets[key] = s
	}
	s.until = now.Add(fanOutTTL)
	if s.children[child] {
		return len(s.children), true
	}
	if len(s.children) >= limit {
		return len(s.children), false
	}
	s.children[child] = true
	return len(s.children), true
}

func agentFacts(a *bundle.Agent) map[string]any {
	if a == nil {
		return nil
	}
	return map[string]any{"id": a.AgentID, "slug": a.Slug, "name": a.Name, "category": a.Category, "state": a.State,
		"risk_tier": a.RiskTier, "autonomy_level": a.AutonomyLevel}
}

func inChain(chain []string, a *bundle.Agent) bool {
	return slices.Contains(chain, a.AgentID) || (a.Slug != "" && slices.Contains(chain, a.Slug))
}

// delegationResult is what the checks found: the facts for policies and builtin decisions.
type delegationResult struct {
	Input     map[string]any
	Decisions []policy.Decision
	Parent    *bundle.Agent
	Target    *bundle.Agent
	Root      *bundle.Agent
	Depth     int
}

// checkDelegation applies the registry's delegation rules to a request.
func (e *Engine) checkDelegation(ctx context.Context, t *bundle.Tenant, a *bundle.Agent, req DecideRequest) delegationResult {
	res := delegationResult{Input: map[string]any{"present": false}}
	var parent, child *bundle.Agent
	var chain []string
	depth := 0
	d := req.Delegation
	switch {
	case req.Phase == "delegate":
		// The caller asks before handing work to TargetAgent.
		parent, child = a, t.Lookup(req.TargetAgent)
		if d.present() {
			chain = append(chain, d.Chain...)
			if !slices.Contains(chain, d.Parent) {
				chain = append(chain, d.Parent)
			}
			depth = max(d.Depth, len(chain))
		}
		chain = append(chain, a.AgentID)
		depth++
		if child == nil {
			res.Decisions = append(res.Decisions, builtin("deny", "delegation_unknown_target", "The target agent is not in the registry"))
			res.Input = map[string]any{"present": true, "declared": false, "depth": depth, "chain": chain, "parent": agentFacts(a), "target": map[string]any{"ref": req.TargetAgent}}
			res.Parent, res.Depth = a, depth
			return res
		}
	case d.present():
		// The caller works for d.Parent.
		parent, child = t.Lookup(d.Parent), a
		chain = append(chain, d.Chain...)
		if parent != nil && !inChain(chain, parent) {
			chain = append(chain, parent.AgentID)
		} else if parent == nil && !slices.Contains(chain, d.Parent) {
			chain = append(chain, d.Parent)
		}
		depth = max(d.Depth, len(chain), 1)
	default:
		return res
	}
	res.Parent, res.Target, res.Depth = parent, child, depth
	in := map[string]any{"present": true, "depth": depth, "chain": chain, "parent": agentFacts(parent), "declared": false}
	if req.Phase == "delegate" {
		in["target"] = agentFacts(child)
	}
	res.Input = in
	deny := func(rule, reason string) { res.Decisions = append(res.Decisions, builtin("deny", rule, reason)) }
	if parent == nil {
		deny("delegation_unknown_parent", "The delegating agent is not in the registry")
		return res
	}
	switch parent.State {
	case "Paused", "Retired":
		deny("delegation_parent_"+strings.ToLower(parent.State), "The delegating agent "+parent.Name+" is "+strings.ToLower(parent.State)+" in the registry")
	}
	if len(chain) > 64 {
		deny("delegation_chain_too_long", "The delegation chain exceeds the maximum supported length")
	}
	// Verify every ancestor in the chain is registered and not paused/retired, so pausing an
	// upstream orchestrator stops indirect sub-agents too.
	for _, ref := range chain {
		anc := t.Lookup(ref)
		if anc == nil {
			deny("delegation_unknown_ancestor", "An ancestor in the delegation chain is not in the registry")
			break
		}
		if anc.AgentID != parent.AgentID && (anc.State == "Paused" || anc.State == "Retired") {
			deny("delegation_ancestor_"+strings.ToLower(anc.State), "Ancestor agent "+anc.Name+" in the delegation chain is "+strings.ToLower(anc.State)+" in the registry")
			break
		}
	}
	// Root of the chain: its limits apply to the whole team. Reject unknown or mismatched roots.
	root := parent
	var chainRoot *bundle.Agent
	if len(chain) > 0 {
		chainRoot = t.Lookup(chain[0])
	}
	if d != nil && d.Root != "" {
		r := t.Lookup(d.Root)
		if r == nil {
			deny("delegation_unknown_root", "The root orchestrator is not in the registry")
		} else {
			if chainRoot != nil && r.AgentID != chainRoot.AgentID {
				deny("delegation_root_mismatch", "The root orchestrator header does not match the start of the delegation chain")
			}
			root = r
		}
	} else if chainRoot != nil {
		root = chainRoot
	}
	res.Root = root
	in["root_id"] = root.AgentID
	in["limits"] = map[string]any{"max_depth": root.Delegation.Depth(), "max_fan_out": parent.Delegation.FanOut()}

	declared := slices.Contains(parent.Members, child.AgentID)
	if e.FGA != nil && e.FGA.Configured() {
		ok, err := e.FGA.Check(ctx, "agent:"+parent.AgentID, "delegated_by", "agent:"+child.AgentID)
		if err == nil {
			declared = declared || ok
		} else {
			e.Log.Warn("openfga delegation check failed; used bundle declaration", "error", err)
		}
	}
	in["declared"] = declared
	if !declared && !parent.Delegation.AllowUnlisted {
		deny("delegation_not_member", child.Name+" is not a registered sub-agent of "+parent.Name)
	}
	if child.AgentID == parent.AgentID || inChain(chain, child) {
		deny("delegation_loop", "The delegation chain already contains "+child.Name)
	}
	if depth > root.Delegation.Depth() {
		deny("delegation_depth_exceeded", "Delegation depth "+strconv.Itoa(depth)+" exceeds the limit of "+strconv.Itoa(root.Delegation.Depth())+" set on "+root.Name)
	}
	if req.TraceID != "" {
		n, ok := e.fanOut.admit(t.Manifest.TenantID+"|"+req.TraceID+"|"+parent.AgentID, child.AgentID, parent.Delegation.FanOut(), e.Now())
		in["fan_out"] = n
		if !ok {
			deny("delegation_fan_out_exceeded", parent.Name+" already called "+strconv.Itoa(n)+" sub-agents in this run (limit "+strconv.Itoa(parent.Delegation.FanOut())+")")
		}
	}
	return res
}

// billTo is the agent whose cost cap a call counts against: the root orchestrator for
// delegated work, otherwise the caller.
func billTo(t *bundle.Tenant, a *bundle.Agent, d *Delegation) *bundle.Agent {
	if !d.present() {
		return a
	}
	if len(d.Chain) > 0 {
		if r := t.Lookup(d.Chain[0]); r != nil {
			return r
		}
	}
	if d.Root != "" {
		if r := t.Lookup(d.Root); r != nil {
			return r
		}
	}
	if p := t.Lookup(d.Parent); p != nil {
		return p
	}
	return a
}
