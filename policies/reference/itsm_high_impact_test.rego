package platform.policies.itsm_high_impact_test

import rego.v1

import data.platform.policies.itsm_high_impact

base := {
	"phase": "tool_call",
	"agent": {"risk_tier": 2, "autonomy_level": 2, "approval_channel": "l1-approvals", "timezone": "Europe/London"},
	"action": {"tool": "servicenow.incident.update", "operation": "write"},
	"resource": {"priority": 1},
	"context": {"time": "2026-03-04T10:00:00Z"},
}

test_p1_update_requires_approval if {
	some d in itsm_high_impact.decisions with input as base
	d.result == "require_approval"
	d.timeout_s == 900
	d.route == "teams:l1-approvals"
}

test_p3_update_allowed if {
	count(itsm_high_impact.decisions) == 0 with input as object.union(base, {"resource": {"priority": 3}})
}

test_low_autonomy_not_held if {
	count(itsm_high_impact.decisions) == 0 with input as object.union(base, {"agent": {"risk_tier": 2, "autonomy_level": 1, "approval_channel": "x", "timezone": "UTC"}})
}

test_tier1_write_at_night_denied if {
	inp := object.union(base, {"agent": {"risk_tier": 1, "autonomy_level": 1, "approval_channel": "x", "timezone": "Europe/London"}, "context": {"time": "2026-03-04T23:30:00Z"}})
	some d in itsm_high_impact.decisions with input as inp
	d.result == "deny"
	d.rule == "tier1_outside_hours"
}

test_tier1_write_in_hours_allowed if {
	inp := object.union(base, {"agent": {"risk_tier": 1, "autonomy_level": 1, "approval_channel": "x", "timezone": "Europe/London"}})
	count(itsm_high_impact.decisions) == 0 with input as inp
}
