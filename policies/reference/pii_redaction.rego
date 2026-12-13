# Redact personal data found by the gateway's PII detector in prompts, tool arguments and responses;
# deny secrets outright.
package platform.policies.pii_redaction

import rego.v1

decisions contains {"result": "redact", "rule": "pii_redact", "entities": input.detectors.pii.entities} if {
	input.phase in {"model_call", "tool_call", "output"}
	count(input.detectors.pii.entities) > 0
	not input.agent.data_classes_allow_pii
}

decisions contains {"result": "deny", "rule": "secret_in_prompt", "reason": "A credential or key was found in the request"} if {
	input.detectors.secrets.found == true
}

decisions contains {"result": "deny", "rule": "prompt_injection", "reason": "Likely prompt injection in tool output or user input"} if {
	is_number(input.detectors.injection.score)
	input.detectors.injection.score >= 0.75
}
