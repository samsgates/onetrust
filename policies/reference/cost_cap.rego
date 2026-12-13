# Reference policy (PRD appendix 16.3): route to the fallback model from 90 % of the monthly
# cost cap, throttle at 100 %.
package platform.policies.cost_cap

import rego.v1

cap := input.agent.contract.cost_cap_monthly

decisions contains {"result": "route", "rule": "cap_90pct_route_small", "target_model": input.agent.fallback_model} if {
	input.phase == "model_call"
	is_number(cap)
	is_number(input.context.cost_mtd)
	cap > 0
	input.context.cost_mtd >= 0.9 * cap
	input.context.cost_mtd < cap
	is_string(input.agent.fallback_model)
	input.agent.fallback_model != ""
}

decisions contains {"result": "throttle", "rule": "cap_100pct_throttle", "reason": "Monthly cost cap reached"} if {
	input.phase in {"model_call", "tool_call"}
	is_number(cap)
	is_number(input.context.cost_mtd)
	cap > 0
	input.context.cost_mtd >= cap
}
