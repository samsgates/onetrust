# Reference policy for multi-agent systems (intake template MAS: "delegation-tracking").
#
# The gateway itself enforces the limits declared in the registry (registered members only,
# maximum depth, maximum fan-out, no loops). This policy adds the tracking rules on top:
#
#   untracked_delegation   a registered sub-agent calls a model or tool without saying which
#                          orchestrator it works for, so its cost and actions cannot be traced
#                          back to the multi-agent run.
#   undeclared_delegation  an orchestrator that allows unlisted sub-agents delegates to an agent
#                          that is not one of its registered members: a person approves it.
#   autonomy_escalation    work is delegated to an agent with more autonomy than the agent
#                          delegating it: a person approves it.
#
# Input (built by the gateway): input.delegation is
#   {"present": bool, "declared": bool, "depth": n, "chain": [...], "root_id": "...",
#    "parent": {"id", "slug", "autonomy_level", "risk_tier"} | null,
#    "target": {"id", "slug", "autonomy_level", "risk_tier"} | null, "fan_out": n}
# and input.agent.orchestrators lists the agents this agent is a registered member of.
package platform.policies.delegation_tracking

import rego.v1

delegation := object.get(input, "delegation", {})

present if delegation.present == true

orchestrated if count(object.get(input.agent, "orchestrators", [])) > 0

decisions contains {"result": "deny", "rule": "untracked_delegation", "reason": "This agent is a registered sub-agent but the call does not name the orchestrator it works for (send the parent agent with the call)"} if {
	input.phase in {"model_call", "tool_call", "delegate"}
	orchestrated
	not present
	object.get(input.agent, "category", "") != "MAS"
}

decisions contains {"result": "require_approval", "rule": "undeclared_delegation", "reason": "Delegation to an agent that is not a registered member", "route": object.get(input.agent, "approval_channel", "")} if {
	input.phase in {"model_call", "tool_call", "delegate"}
	present
	delegation.declared == false
}

# Orchestrator side: the agent asks before delegating to a target.
decisions contains {"result": "require_approval", "rule": "autonomy_escalation", "reason": "Delegation to an agent with more autonomy than the delegating agent", "route": object.get(input.agent, "approval_channel", "")} if {
	input.phase == "delegate"
	present
	target := delegation.target
	is_number(target.autonomy_level)
	is_number(input.agent.autonomy_level)
	target.autonomy_level > input.agent.autonomy_level
}

# Sub-agent side: the caller is more autonomous than the orchestrator that delegated to it.
decisions contains {"result": "require_approval", "rule": "autonomy_escalation", "reason": "This sub-agent has more autonomy than the agent that delegated to it", "route": object.get(input.agent, "approval_channel", "")} if {
	input.phase in {"model_call", "tool_call"}
	present
	parent := delegation.parent
	is_number(input.agent.autonomy_level)
	is_number(parent.autonomy_level)
	input.agent.autonomy_level > parent.autonomy_level
}
