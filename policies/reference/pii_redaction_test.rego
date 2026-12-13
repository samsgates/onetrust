package platform.policies.pii_redaction_test

import rego.v1

import data.platform.policies.pii_redaction

test_email_redacted if {
	some d in pii_redaction.decisions with input as {"phase": "model_call", "agent": {}, "detectors": {"pii": {"entities": ["EMAIL"]}, "secrets": {"found": false}, "injection": {"score": 0}}}
	d.result == "redact"
}

test_secret_denied if {
	some d in pii_redaction.decisions with input as {"phase": "model_call", "agent": {}, "detectors": {"pii": {"entities": []}, "secrets": {"found": true}, "injection": {"score": 0}}}
	d.result == "deny"
}

test_clean_allowed if {
	count(pii_redaction.decisions) == 0 with input as {"phase": "model_call", "agent": {}, "detectors": {"pii": {"entities": []}, "secrets": {"found": false}, "injection": {"score": 0.1}}}
}

test_injection_denied if {
	some d in pii_redaction.decisions with input as {"phase": "output", "agent": {}, "detectors": {"pii": {"entities": []}, "secrets": {"found": false}, "injection": {"score": 0.75}}}
	d.result == "deny"
	d.rule == "prompt_injection"
}
