# Reference policy (PRD appendix 16.2): high-impact ITSM writes require a human approval,
# and tier 1 agents may not write outside business hours.
package platform.policies.itsm_high_impact

import rego.v1

high_impact_tools := {"servicenow.incident.update", "servicenow.change.create"}

approval_route := sprintf("teams:%s", [ch]) if {
	ch := object.get(input.agent, "approval_channel", "")
	is_string(ch)
	ch != ""
} else := "default-approvals"

decisions contains {
	"result": "require_approval",
	"rule": "priority_1_requires_human",
	"route": approval_route,
	"timeout_s": 900,
	"on_timeout": "deny",
} if {
	input.phase == "tool_call"
	input.action.tool in high_impact_tools
	input.resource.priority in {1, "1"}
	is_number(input.agent.autonomy_level)
	input.agent.autonomy_level >= 2
}

decisions contains {"result": "deny", "rule": "tier1_outside_hours", "reason": "Tier 1 agents may only write during business hours"} if {
	input.phase == "tool_call"
	input.agent.risk_tier == 1
	input.action.operation == "write"
	not within_business_hours
}

agent_tz := tz if {
	tz := object.get(input.agent, "timezone", "UTC")
	is_string(tz)
	tz != ""
} else := "UTC"

# Business hours are 08:00 to 18:00, Monday to Friday, in the agent's time zone.
within_business_hours if {
	t := time.parse_rfc3339_ns(input.context.time)
	clock := time.clock([t, agent_tz])
	day := time.weekday([t, agent_tz])
	not day in {"Saturday", "Sunday"}
	clock[0] >= 8
	clock[0] < 18
}
