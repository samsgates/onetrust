package platform.policies.delegation_tracking_test

import rego.v1

import data.platform.policies.delegation_tracking

member := {"category": "TASK", "autonomy_level": 1, "orchestrators": ["orch-1"], "approval_channel": "agent-approvals"}

orchestrator := {"category": "MAS", "autonomy_level": 2, "orchestrators": [], "approval_channel": "agent-approvals"}

test_member_without_context_is_denied if {
	some d in delegation_tracking.decisions with input as {"phase": "model_call", "agent": member}
	d.rule == "untracked_delegation"
	d.result == "deny"
}

test_member_with_context_is_allowed if {
	count(delegation_tracking.decisions) == 0 with input as {"phase": "tool_call", "agent": member, "delegation": {"present": true, "declared": true, "depth": 1, "parent": {"id": "orch-1", "autonomy_level": 2}}}
}

test_standalone_agent_is_not_tracked if {
	count(delegation_tracking.decisions) == 0 with input as {"phase": "model_call", "agent": {"category": "TASK", "autonomy_level": 1, "orchestrators": []}}
}

test_undeclared_delegation_needs_approval if {
	some d in delegation_tracking.decisions with input as {"phase": "delegate", "agent": orchestrator, "delegation": {"present": true, "declared": false, "target": {"id": "x", "autonomy_level": 1}}}
	d.rule == "undeclared_delegation"
	d.result == "require_approval"
}

test_delegating_to_more_autonomous_agent_needs_approval if {
	some d in delegation_tracking.decisions with input as {"phase": "delegate", "agent": orchestrator, "delegation": {"present": true, "declared": true, "target": {"id": "x", "autonomy_level": 3}}}
	d.rule == "autonomy_escalation"
}

test_sub_agent_more_autonomous_than_parent_needs_approval if {
	some d in delegation_tracking.decisions with input as {"phase": "model_call", "agent": {"category": "AUTO", "autonomy_level": 3, "orchestrators": ["orch-1"]}, "delegation": {"present": true, "declared": true, "parent": {"id": "orch-1", "autonomy_level": 2}}}
	d.rule == "autonomy_escalation"
}

test_same_autonomy_is_allowed if {
	count(delegation_tracking.decisions) == 0 with input as {"phase": "delegate", "agent": orchestrator, "delegation": {"present": true, "declared": true, "target": {"id": "x", "autonomy_level": 2}}}
}
