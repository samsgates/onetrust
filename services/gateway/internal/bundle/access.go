package bundle

import (
	"net/netip"
	"sort"
	"strings"
)

// Agent identity and context-based access rules carried in the signed bundle. The control
// plane validates rules (services/api/src/domain/identity/rules.ts); the gateway evaluates them
// on every call in internal/server/access.go.

// Identity is the agent's first-class identity. Calls are denied unless Status is active.
type Identity struct {
	IdentityID string `json:"identity_id"`
	Subject    string `json:"subject"`
	Status     string `json:"status"`
}

// Active reports whether the identity may call. A bundle without identity data (older
// control plane) is treated as active so upgrades never lock agents out.
func (i *Identity) Active() bool { return i == nil || i.Status == "" || i.Status == "active" }

// AssignmentSet selects agents. Any matching list selects the agent.
type AssignmentSet struct {
	All        bool     `json:"all,omitempty"`
	AgentIDs   []string `json:"agent_ids,omitempty"`
	RiskTiers  []int    `json:"risk_tiers,omitempty"`
	Platforms  []string `json:"platforms,omitempty"`
	BuIDs      []string `json:"bu_ids,omitempty"`
	Categories []string `json:"categories,omitempty"`
}

type Assignments struct {
	Include AssignmentSet `json:"include"`
	Exclude AssignmentSet `json:"exclude"`
}

type NetworkCondition struct {
	Mode  string   `json:"mode"` // in | not_in
	CIDRs []string `json:"cidrs"`

	prefixes []netip.Prefix
}

type ScheduleCondition struct {
	Mode     string `json:"mode"` // in | not_in
	Days     []int  `json:"days"` // ISO weekday, 1 = Monday
	Start    string `json:"start"`
	End      string `json:"end"`
	Timezone string `json:"timezone,omitempty"` // default: the agent's time zone
}

type ValuesCondition struct {
	Mode   string   `json:"mode"` // in | not_in
	Values []string `json:"values"`
}

type RiskCondition struct {
	MinLevel string `json:"min_level"` // low | medium | high
}

type AgeCondition struct {
	Over int `json:"over"`
}

// Conditions: every condition that is present must match the call.
type Conditions struct {
	Networks          *NetworkCondition  `json:"networks,omitempty"`
	Schedule          *ScheduleCondition `json:"schedule,omitempty"`
	Environments      *ValuesCondition   `json:"environments,omitempty"`
	Phases            []string           `json:"phases,omitempty"`
	Operations        []string           `json:"operations,omitempty"`
	Risk              *RiskCondition     `json:"risk,omitempty"`
	Delegated         *bool              `json:"delegated,omitempty"`
	CredentialAgeDays *AgeCondition      `json:"credential_age_days,omitempty"`
}

// AccessRule is one context-based access rule.
type AccessRule struct {
	RuleID       string      `json:"rule_id"`
	Name         string      `json:"name"`
	State        string      `json:"state"` // on | report_only (off rules are not shipped)
	Priority     int         `json:"priority"`
	Assignments  Assignments `json:"assignments"`
	Conditions   Conditions  `json:"conditions"`
	GrantControl string      `json:"grant_control"` // block | require_approval

	// Invalid marks a rule the gateway could not parse (for example a bad CIDR). An invalid
	// rule in state on fails closed for the agents it is assigned to.
	Invalid string `json:"-"`
}

// compileAccessRules parses network prefixes and orders rules by priority, then name.
func compileAccessRules(rules []AccessRule) []*AccessRule {
	out := make([]*AccessRule, 0, len(rules))
	for i := range rules {
		r := &rules[i]
		if r.State != "on" && r.State != "report_only" {
			continue
		}
		if n := r.Conditions.Networks; n != nil {
			n.prefixes = n.prefixes[:0]
			for _, c := range n.CIDRs {
				p, err := netip.ParsePrefix(strings.TrimSpace(c))
				if err != nil {
					if a, aerr := netip.ParseAddr(strings.TrimSpace(c)); aerr == nil {
						p = netip.PrefixFrom(a, a.BitLen())
					} else {
						r.Invalid = "invalid network " + c
						continue
					}
				}
				n.prefixes = append(n.prefixes, p.Masked())
			}
		}
		if r.GrantControl != "block" && r.GrantControl != "require_approval" {
			r.Invalid = "unknown grant control " + r.GrantControl
		}
		out = append(out, r)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Priority != out[j].Priority {
			return out[i].Priority < out[j].Priority
		}
		return out[i].Name < out[j].Name
	})
	return out
}

func (s AssignmentSet) hits(a *Agent) bool {
	for _, id := range s.AgentIDs {
		if id == a.AgentID {
			return true
		}
	}
	for _, t := range s.RiskTiers {
		if t == a.RiskTier {
			return true
		}
	}
	for _, p := range s.Platforms {
		if strings.EqualFold(p, a.Platform) {
			return true
		}
	}
	if a.BuID != nil {
		for _, b := range s.BuIDs {
			if b == *a.BuID {
				return true
			}
		}
	}
	for _, c := range s.Categories {
		if strings.EqualFold(c, a.Category) {
			return true
		}
	}
	return false
}

// AppliesTo reports whether the rule's assignments include the agent. Exclusions win.
func (r *AccessRule) AppliesTo(a *Agent) bool {
	if r.Assignments.Exclude.hits(a) {
		return false
	}
	return r.Assignments.Include.All || r.Assignments.Include.hits(a)
}

// Contains reports whether ip is in any of the condition's networks.
func (n *NetworkCondition) Contains(ip netip.Addr) bool {
	ip = ip.Unmap()
	for _, p := range n.prefixes {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}
