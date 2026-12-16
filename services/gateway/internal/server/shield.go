package server

import (
	"context"
	"strings"

	"platform/gateway/internal/bundle"
	"platform/gateway/internal/detect"
	"platform/gateway/internal/policy"
)

// The output shield is the gateway's built-in check on what agents produce: model responses,
// streamed windows and MCP tool results all pass through the output phase, so a deny here stops
// the text before it reaches the caller (a streamed response ends with an error event).
//
//   - Attack code: XSS and SQL injection, detected by libinjection (detect.AttackCode).
//   - Harmful content and jailbreaks: classified by the hosted moderation model the operator
//     configures (MODERATION_URL); the gateway holds no harmful-content signatures.
//
// Each check runs in the tenant's mode for it (enforce, monitor, off), sent in the signed bundle.

const (
	shieldPolicy       = "_output_shield"
	ruleAttackCode     = "output_attack_code"
	ruleHarmful        = "output_harmful_content"
	ruleJailbreak      = "output_harmful_jailbreak"
	ruleModerationDown = "output_moderation_unavailable"
)

type shieldResult struct {
	Enforced  []policy.Decision
	Monitored []policy.Decision
}

func (r *shieldResult) add(mode, result, rule, reason string) {
	d := policy.Decision{Policy: shieldPolicy, Mode: mode, Result: result, Rule: rule, Reason: reason}
	if mode == "enforce" {
		r.Enforced = append(r.Enforced, d)
	} else {
		r.Monitored = append(r.Monitored, d)
	}
}

func (e *Engine) outputShield(ctx context.Context, t *bundle.Tenant, a *bundle.Agent, req DecideRequest, det *detect.Result) shieldResult {
	var res shieldResult
	if req.Phase != "output" {
		return res
	}
	cfg := t.Manifest.OutputShield
	if m := cfg.AttackCodeMode(); m != "off" && det.AttackCode.Found && !cfg.Exempt(a) {
		res.add(m, "deny", ruleAttackCode, "The output contains attack code ("+strings.Join(det.AttackCode.Kinds, ", ")+")")
	}
	m := cfg.HarmfulMode()
	if m == "off" || e.Moderator == nil || len(req.Content) == 0 {
		return res
	}
	v, err := e.Moderator.Moderate(ctx, req.Content)
	if err != nil {
		e.Log.Warn("moderation model unavailable", "error", err)
		v.Error = err.Error()
		det.Moderation = &v
		if cfg.FailClosed() {
			res.add(m, "deny", ruleModerationDown, "The moderation model could not check the output and the shield fails closed")
		}
		return res
	}
	det.Moderation = &v
	if !v.Flagged {
		return res
	}
	rule, what := ruleHarmful, "harmful content"
	for _, c := range v.Categories {
		if isJailbreakCategory(c) {
			rule, what = ruleJailbreak, "a jailbreak"
			break
		}
	}
	reason := "The moderation model flagged " + what
	if len(v.Categories) > 0 {
		reason += " (" + strings.Join(v.Categories, ", ") + ")"
	}
	res.add(m, "deny", rule, reason)
	return res
}

func isJailbreakCategory(c string) bool {
	c = strings.ToLower(c)
	return strings.Contains(c, "jailbreak") || strings.Contains(c, "prompt_attack") || strings.Contains(c, "prompt-attack")
}
