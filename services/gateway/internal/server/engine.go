package server

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"platform/gateway/internal/bundle"
	"platform/gateway/internal/control"
	"platform/gateway/internal/detect"
	"platform/gateway/internal/events"
	"platform/gateway/internal/fga"
	"platform/gateway/internal/moderation"
	"platform/gateway/internal/policy"
)

// DecideRequest is the inline decision API body (PRD 9.3). Content is scanned by the
// detectors and never stored or sent to policies; policies see detector results only.
type DecideRequest struct {
	Phase    string         `json:"phase"`
	AgentID  string         `json:"agent_id,omitempty"`
	Action   Action         `json:"action"`
	Resource map[string]any `json:"resource,omitempty"`
	Model    string         `json:"model,omitempty"`
	Content  []string       `json:"content,omitempty"`
	TraceID  string         `json:"trace_id,omitempty"`
	Context  map[string]any `json:"context,omitempty"`
	// Multi-agent systems: who delegated this work (headers x-agent-parent and friends), and
	// for phase "delegate" the sub-agent the caller is about to hand work to.
	Delegation  *Delegation `json:"delegation,omitempty"`
	TargetAgent string      `json:"target_agent,omitempty"`
	// MCPServer is the registered MCP server (slug) the tool belongs to. The MCP proxy sets it;
	// SDK callers may, and a tool named "<slug>.<tool>" on a registered server implies it.
	MCPServer string `json:"mcp_server,omitempty"`
}

// DelegationOutcome tells an orchestrator how to call the sub-agent it asked about: the
// headers to forward so the sub-agent's own calls are attributed and checked.
type DelegationOutcome struct {
	ParentAgent string            `json:"parent_agent"`
	RootAgent   string            `json:"root_agent"`
	TargetAgent string            `json:"target_agent,omitempty"`
	Depth       int               `json:"depth"`
	Declared    bool              `json:"declared"`
	Headers     map[string]string `json:"headers,omitempty"`
}

type Action struct {
	Tool      string `json:"tool,omitempty"`
	Operation string `json:"operation,omitempty"`
}

type Approval struct {
	Required  bool   `json:"required"`
	RequestID string `json:"request_id,omitempty"`
	Status    string `json:"status,omitempty"`
	Route     string `json:"route,omitempty"`
	TimeoutS  int    `json:"timeout_s,omitempty"`
	OnTimeout string `json:"on_timeout,omitempty"`
}

// Outcome is the decision API response.
type Outcome struct {
	DecisionID      string             `json:"decision_id"`
	Decision        string             `json:"decision"`
	Reasons         []string           `json:"reasons"`
	Decisions       []policy.Decision  `json:"decisions"`
	Monitored       []policy.Decision  `json:"monitored"`
	TargetModel     string             `json:"target_model,omitempty"`
	RedactEntities  []string           `json:"redact_entities,omitempty"`
	RedactedContent []string           `json:"redacted_content,omitempty"`
	Approval        *Approval          `json:"approval,omitempty"`
	RetryAfterS     int                `json:"retry_after_s,omitempty"`
	Detectors       detect.Result      `json:"detectors"`
	BundleRevision  int64              `json:"bundle_revision"`
	LatencyMS       float64            `json:"latency_ms"`
	Delegation      *DelegationOutcome `json:"delegation,omitempty"`
	FGAChecked      bool               `json:"-"`
}

// Engine runs the per-request pipeline of FR-GRD-02: identity is resolved by the caller;
// this does FGA, detectors, policy evaluation, combination and event emission.
type Engine struct {
	Store  *bundle.Store
	FGA    fga.Checker
	Sink   *events.Sink
	Ctl    *control.Client
	Log    *slog.Logger
	Record bool
	Now    func() time.Time
	// FGARequired: OpenFGA is the only source of tool permissions. A failed check denies for
	// every tier instead of falling back to the bundle's declared tool list.
	FGARequired bool
	// Moderator is the hosted moderation model the output shield calls. Nil: harmful-content and
	// jailbreak checks are not available and the shield checks attack code only.
	Moderator moderation.Moderator

	relayMu   sync.Mutex
	lastRelay map[string]time.Time
	fanOut    fanOutTracker
}

func NewEngine(store *bundle.Store, f fga.Checker, sink *events.Sink, ctl *control.Client, log *slog.Logger, record bool) *Engine {
	return &Engine{Store: store, FGA: f, Sink: sink, Ctl: ctl, Log: log, Record: record, Now: time.Now, lastRelay: map[string]time.Time{}}
}

func newID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return "dec_" + hex.EncodeToString(b[:])
}

var writeVerbs = []string{"create", "update", "delete", "remove", "add", "write", "set", "send", "post", "put", "patch", "grant", "revoke", "assign", "close", "approve", "submit", "execute", "run", "transfer", "pay", "disable", "enable"}

// InferOperation classifies a tool as read or write from its name when the caller does not say.
func InferOperation(tool string) string {
	t := strings.ToLower(tool)
	for _, v := range writeVerbs {
		for _, sep := range []string{".", "_", "-", "/"} {
			if strings.Contains(t, sep+v) || strings.HasPrefix(t, v+sep) || strings.HasPrefix(t, v) {
				return "write"
			}
		}
	}
	return "read"
}

func allowsPII(classes []string) bool {
	for _, c := range classes {
		switch strings.ToLower(c) {
		case "personal", "pii", "personal_data", "customer_personal":
			return true
		}
	}
	return false
}

// BuildInput is the exact document policies evaluate (also stored, without content, for dry runs).
func (e *Engine) BuildInput(t *bundle.Tenant, a *bundle.Agent, req DecideRequest, det detect.Result) map[string]any {
	ctxMap := map[string]any{}
	for k, v := range req.Context {
		ctxMap[k] = v
	}
	ctxMap["time"] = e.Now().UTC().Format(time.RFC3339Nano)
	ctxMap["cost_mtd"] = e.Store.CostMTD(a)
	if req.TraceID != "" {
		ctxMap["trace_id"] = req.TraceID
	}
	resource := req.Resource
	if resource == nil {
		resource = map[string]any{}
	}
	return map[string]any{
		"phase":    req.Phase,
		"action":   map[string]any{"tool": req.Action.Tool, "operation": req.Action.Operation},
		"resource": resource,
		"model":    req.Model,
		"agent": map[string]any{
			"id": a.AgentID, "slug": a.Slug, "name": a.Name, "state": a.State, "risk_tier": a.RiskTier, "autonomy_level": a.AutonomyLevel,
			"category": a.Category, "platform": a.Platform, "bu_id": a.BuID, "tools": a.Tools, "models": a.Models,
			"approval_channel": a.ApprovalChan, "timezone": orDefault(a.Timezone, "UTC"), "fallback_model": a.FallbackModel,
			"contract":     map[string]any{"cost_cap_monthly": a.Contract.CostCapMonthly, "currency": a.Contract.Currency},
			"data_classes": a.DataClasses, "data_classes_allow_pii": allowsPII(a.DataClasses),
			"members": nonNilStrings(a.Members), "orchestrators": nonNilStrings(a.Orchestrators),
			"delegation": map[string]any{"max_depth": a.Delegation.Depth(), "max_fan_out": a.Delegation.FanOut(), "allow_unlisted": a.Delegation.AllowUnlisted},
		},
		"context":   ctxMap,
		"detectors": det,
	}
}

func nonNilStrings(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func orDefault(s, d string) string {
	if s == "" {
		return d
	}
	return s
}

func builtin(result, rule, reason string) policy.Decision {
	return policy.Decision{Policy: "_builtin", Mode: "enforce", Result: result, Rule: rule, Reason: reason}
}

// Decide evaluates one request. It never returns an error: failures become decisions
// according to the failing policy's fail mode.
func (e *Engine) Decide(ctx context.Context, t *bundle.Tenant, a *bundle.Agent, req DecideRequest) Outcome {
	start := time.Now()
	out := Outcome{DecisionID: newID(), Reasons: []string{}, Decisions: []policy.Decision{}, Monitored: []policy.Decision{}, BundleRevision: t.Revision}
	if req.Phase == "" {
		req.Phase = "model_call"
	}
	resolveMCP(t, &req)
	mcp := mcpCheck(t, &req)
	if req.Phase == "tool_call" && req.Action.Operation == "" {
		req.Action.Operation = InferOperation(req.Action.Tool)
	}
	var enforced []policy.Decision

	// 1. Lifecycle: a paused or retired agent is stopped here (this is what the kill switch relies on).
	switch a.State {
	case "Paused", "Retired":
		enforced = append(enforced, builtin("deny", "agent_"+strings.ToLower(a.State), "The agent is "+strings.ToLower(a.State)+" in the registry"))
	}
	// 2. Staleness: past the tenant's limit, tier 1 agents fail closed.
	stale := t.Stale(e.Now())
	if stale && a.RiskTier == 1 {
		enforced = append(enforced, builtin("deny", "bundle_stale_fail_closed", "The gateway cannot reach the control plane and its policy bundle is past the staleness limit"))
	}
	// 3. Relationship check.
	if req.Phase == "tool_call" && req.Action.Tool != "" {
		if e.FGARequired && (e.FGA == nil || !e.FGA.Configured()) {
			enforced = append(enforced, builtin("deny", "fga_unavailable", "Tool access checks require OpenFGA, which is not configured"))
		} else if e.FGA != nil && e.FGA.Configured() {
			out.FGAChecked = true
			ok, err := e.FGA.Check(ctx, "agent:"+a.AgentID, "can_invoke", "tool:"+req.Action.Tool)
			if err != nil {
				// Central FGA unavailable: fall back to the signed declaration for lower tiers,
				// unless OpenFGA is required, in which case every tier fails closed.
				if e.FGARequired {
					enforced = append(enforced, builtin("deny", "fga_unavailable", "Access check unavailable and OpenFGA is required"))
				} else if a.RiskTier == 1 && !slices.Contains(a.Tools, req.Action.Tool) {
					enforced = append(enforced, builtin("deny", "fga_unavailable", "Access check unavailable and the tool is not declared"))
				} else if !slices.Contains(a.Tools, req.Action.Tool) {
					enforced = append(enforced, builtin("deny", "tool_not_declared", "The tool is not in the agent's declared tools"))
				}
				e.Log.Warn("openfga check failed; used bundle declaration", "error", err)
			} else if !ok {
				enforced = append(enforced, builtin("deny", "fga_denied", "The agent has no can_invoke relation to this tool"))
			}
		} else if len(a.Tools) > 0 && !slices.Contains(a.Tools, req.Action.Tool) {
			enforced = append(enforced, builtin("deny", "tool_not_declared", "The tool is not in the agent's declared tools"))
		}
	}
	if req.Phase == "model_call" && req.Model != "" && len(a.Models) > 0 && !slices.Contains(a.Models, req.Model) && req.Model != a.FallbackModel {
		enforced = append(enforced, builtin("deny", "model_not_declared", "The model is not in the agent's declared models"))
	}
	// 3b. Delegation (multi-agent systems): registered members, depth, fan-out, loops.
	dres := e.checkDelegation(ctx, t, a, req)
	enforced = append(enforced, dres.Decisions...)
	if dres.Parent != nil {
		out.Delegation = delegationOutcome(a, req, dres)
	}
	// 3c. MCP registry: only approved servers and tools.
	var monitored []policy.Decision
	if mcp != nil {
		enforced = append(enforced, mcp.Enforced...)
		monitored = append(monitored, mcp.Monitored...)
	}

	// 4. Detectors.
	det := detect.Text(req.Content...)
	// 4b. Output shield: attack code and harmful content are checked inline, before the output
	// is released, whatever policies the agent has.
	shield := e.outputShield(ctx, t, a, req, &det)
	enforced = append(enforced, shield.Enforced...)
	monitored = append(monitored, shield.Monitored...)
	out.Detectors = det
	input := e.BuildInput(t, a, req, det)
	input["delegation"] = dres.Input
	if mcp != nil {
		input["mcp"] = mcp.Input
	}

	// 5. Policies bound to the agent for this phase.
	for _, key := range a.Policies {
		meta, ok := t.PolicyMeta[key]
		if !ok || !slices.Contains(meta.Phases, req.Phase) {
			continue
		}
		ds, err := t.Policies.Eval(ctx, key, input)
		if err != nil {
			e.Log.Error("policy evaluation failed", "policy", key, "error", err)
			if meta.FailMode == "closed" {
				ds = []policy.Decision{{Policy: key, Mode: meta.Mode, Result: "deny", Rule: "policy_error", Reason: "Policy evaluation failed and the policy fails closed"}}
			} else {
				continue
			}
		}
		for _, d := range ds {
			if meta.Mode == "monitor" {
				monitored = append(monitored, d)
			} else {
				enforced = append(enforced, d)
			}
		}
	}

	// 6. Combine.
	out.Decision = policy.Combine(enforced)
	out.Decisions = nonNilDecisions(enforced)
	out.Monitored = nonNilDecisions(monitored)
	ents := map[string]bool{}
	for _, d := range enforced {
		if d.Reason != "" && (d.Result == out.Decision || d.Result == "deny") {
			out.Reasons = append(out.Reasons, d.Reason)
		}
		switch d.Result {
		case "route":
			if out.TargetModel == "" && d.TargetModel != "" {
				out.TargetModel = d.TargetModel
			}
		case "redact":
			for _, en := range d.Entities {
				ents[en] = true
			}
			if len(d.Entities) == 0 {
				for _, en := range det.PII.Entities {
					ents[en] = true
				}
			}
		case "require_approval":
			if out.Approval == nil {
				to := d.TimeoutS
				if to <= 0 {
					to = t.Manifest.HoldTimeoutSeconds
				}
				if to <= 0 {
					to = 900
				}
				out.Approval = &Approval{Required: true, Route: d.Route, TimeoutS: to, OnTimeout: orDefault(d.OnTimeout, "deny")}
			}
		case "throttle":
			out.RetryAfterS = 60
		}
	}
	for en := range ents {
		out.RedactEntities = append(out.RedactEntities, en)
	}
	slices.Sort(out.RedactEntities)
	// Route and redact are compatible with allow: they still apply when nothing stronger wins.
	if out.Decision == "redact" || (len(out.RedactEntities) > 0 && rankOK(out.Decision)) {
		for _, c := range req.Content {
			out.RedactedContent = append(out.RedactedContent, detect.Redact(c, out.RedactEntities))
		}
	}
	out.LatencyMS = float64(time.Since(start).Microseconds()) / 1000

	// 7. Events (asynchronous).
	e.emit(t, a, req, input, out, enforced, monitored, stale)
	return out
}

func delegationOutcome(a *bundle.Agent, req DecideRequest, d delegationResult) *DelegationOutcome {
	o := &DelegationOutcome{ParentAgent: d.Parent.AgentID, Depth: d.Depth}
	if dec, ok := d.Input["declared"].(bool); ok {
		o.Declared = dec
	}
	if d.Root != nil {
		o.RootAgent = d.Root.AgentID
	} else {
		o.RootAgent = d.Parent.AgentID
	}
	if req.Phase == "delegate" {
		if d.Target != nil {
			o.TargetAgent = d.Target.AgentID
		}
		chain, _ := d.Input["chain"].([]string)
		o.Headers = map[string]string{HeaderParent: a.AgentID, HeaderRoot: o.RootAgent, HeaderDepth: strconv.Itoa(d.Depth), HeaderChain: strings.Join(chain, ",")}
	}
	return o
}

// rankOK: redaction is applied when the final decision lets the call proceed.
func rankOK(decision string) bool {
	return decision == "allow" || decision == "route" || decision == "redact" || decision == "transform"
}

func nonNilDecisions(d []policy.Decision) []policy.Decision {
	if d == nil {
		return []policy.Decision{}
	}
	return d
}

func (e *Engine) emit(t *bundle.Tenant, a *bundle.Agent, req DecideRequest, input map[string]any, out Outcome, enforced, monitored []policy.Decision, stale bool) {
	inputJSON := ""
	if e.Record {
		if b, err := json.Marshal(input); err == nil {
			inputJSON = string(b)
		}
	}
	now := e.Now().UTC().Format("2006-01-02 15:04:05.000")
	base := events.Row{TenantID: t.Manifest.TenantID, TS: now, DecisionID: out.DecisionID, AgentID: a.AgentID, AgentSlug: a.Slug, Phase: req.Phase,
		Decision: out.Decision, LatencyUS: uint32(out.LatencyMS * 1000), Model: req.Model, Tool: req.Action.Tool, BundleRevision: uint64(t.Revision),
		TraceID: req.TraceID, InputJSON: inputJSON}
	if d := out.Delegation; d != nil {
		base.DelegationDepth = uint8(min(d.Depth, 255))
		if req.Phase == "delegate" {
			base.TargetAgentID = d.TargetAgent
			if d.TargetAgent == "" {
				base.TargetAgentID = req.TargetAgent
			}
		} else {
			base.ParentAgentID = d.ParentAgent
		}
	}
	if out.FGAChecked {
		base.FGAChecked = 1
	}
	var rows []events.Row
	add := func(d policy.Decision, mode string) {
		r := base
		r.Policy, r.RuleDecision, r.RuleID, r.Reason, r.Mode = d.Policy, d.Result, d.Rule, d.Reason, mode
		r.Detector = detectorFor(d)
		rows = append(rows, r)
	}
	for _, d := range enforced {
		add(d, "enforce")
	}
	for _, d := range monitored {
		add(d, "monitor")
	}
	if len(rows) == 0 {
		r := base
		r.RuleDecision, r.Mode = "allow", "enforce"
		rows = append(rows, r)
	}
	if e.Sink != nil {
		e.Sink.Add(rows...)
	}
	if e.Ctl == nil {
		return
	}
	tenantID, agentID := t.Manifest.TenantID, a.AgentID
	// Control-plane follow-ups, rate limited per agent and kind so a hot agent cannot flood them.
	for _, d := range enforced {
		if d.Policy == "cost_cap" && (d.Result == "route" || d.Result == "throttle") {
			kind := "cost_cap_route"
			if d.Result == "throttle" {
				kind = "cost_cap_throttle"
			}
			if e.allowRelay(kind+":"+agentID, time.Hour) {
				detail := map[string]any{"cost_mtd": input["context"].(map[string]any)["cost_mtd"], "cap": a.Contract.CostCapMonthly, "rule": d.Rule}
				go e.post(func(ctx context.Context) error {
					return e.Ctl.Events(ctx, tenantID, []control.Event{{Type: kind, AgentID: &agentID, Detail: detail}})
				})
			}
		}
	}
	if out.Decision == "deny" || out.Decision == "redact" || out.Decision == "require_approval" || out.Decision == "throttle" {
		if e.allowRelay("blocked:"+agentID+":"+out.Decision, time.Minute) {
			pol, reason := "", strings.Join(out.Reasons, "; ")
			if len(out.Decisions) > 0 {
				pol = out.Decisions[0].Policy
			}
			b := control.Blocked{AgentID: agentID, DecisionID: out.DecisionID, Decision: out.Decision, Policy: pol, Reason: reason}
			go e.post(func(ctx context.Context) error { return e.Ctl.Blocked(ctx, tenantID, b) })
		}
	}
	if stale && e.allowRelay("stale:"+tenantID, time.Hour) {
		go e.post(func(ctx context.Context) error {
			return e.Ctl.Events(ctx, tenantID, []control.Event{{Type: "bundle_stale", Detail: map[string]any{"revision": t.Revision}}})
		})
	}
}

func detectorFor(d policy.Decision) string {
	switch {
	case strings.Contains(d.Rule, "pii") || d.Result == "redact":
		return "pii"
	case strings.Contains(d.Rule, "secret"):
		return "secrets"
	case d.Rule == ruleAttackCode:
		return "attack_code"
	case strings.HasPrefix(d.Rule, "output_harmful") || d.Rule == ruleModerationDown:
		return "moderation"
	case strings.Contains(d.Rule, "injection"):
		return "injection"
	}
	return ""
}

func (e *Engine) allowRelay(key string, every time.Duration) bool {
	e.relayMu.Lock()
	defer e.relayMu.Unlock()
	now := e.Now()
	if last, ok := e.lastRelay[key]; ok && now.Sub(last) < every {
		return false
	}
	if len(e.lastRelay) > 100_000 {
		e.lastRelay = map[string]time.Time{}
	}
	e.lastRelay[key] = now
	return true
}

func (e *Engine) post(fn func(ctx context.Context) error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := fn(ctx); err != nil {
		e.Log.Warn("control plane follow-up failed", "error", err)
	}
}

// Hold creates an approval request and waits for a decision until the timeout. It returns
// the final status: approved, rejected, expired or error.
func (e *Engine) Hold(ctx context.Context, t *bundle.Tenant, a *bundle.Agent, out *Outcome, title, summary string, wait bool) string {
	ap := out.Approval
	if e.Ctl == nil {
		e.Log.Error("approval hold requested without control plane client")
		ap.Status = "error"
		return "error"
	}
	hs, err := e.Ctl.CreateHold(ctx, t.Manifest.TenantID, control.HoldRequest{DecisionID: out.DecisionID, AgentID: a.AgentID, Title: title, Summary: summary,
		TimeoutSeconds: ap.TimeoutS, ApprovalChannel: strings.TrimPrefix(ap.Route, "teams:")})
	if err != nil {
		e.Log.Error("approval hold could not be created", "error", err)
		ap.Status = "error"
		return "error"
	}
	ap.RequestID, ap.Status = hs.RequestID, hs.Status
	if !wait {
		return hs.Status
	}
	deadline := time.Now().Add(time.Duration(ap.TimeoutS) * time.Second)
	delay := time.Second
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			ap.Status = "cancelled"
			return "cancelled"
		case <-time.After(delay):
		}
		st, err := e.Ctl.HoldStatus(ctx, t.Manifest.TenantID, hs.RequestID)
		if err == nil && st.Status != "pending" {
			ap.Status = st.Status
			return st.Status
		}
		if delay < 5*time.Second {
			delay += time.Second
		}
	}
	ap.Status = "expired"
	return "expired"
}
