package platform.policies.cost_cap_test

import rego.v1

import data.platform.policies.cost_cap

inp(mtd) := {"phase": "model_call", "agent": {"fallback_model": "gpt-4.1-mini", "contract": {"cost_cap_monthly": 1000}}, "context": {"cost_mtd": mtd}}

# Acceptance test "Cost cap": cap 1,000 and month-to-date 905 routes to the fallback model.
test_905_of_1000_routes if {
	some d in cost_cap.decisions with input as inp(905)
	d.result == "route"
	d.target_model == "gpt-4.1-mini"
}

test_850_allows if {
	count(cost_cap.decisions) == 0 with input as inp(850)
}

test_1000_throttles if {
	some d in cost_cap.decisions with input as inp(1000)
	d.result == "throttle"
}

test_no_cap_no_decision if {
	count(cost_cap.decisions) == 0 with input as {"phase": "model_call", "agent": {"fallback_model": "x", "contract": {"cost_cap_monthly": 0}}, "context": {"cost_mtd": 99999}}
}
