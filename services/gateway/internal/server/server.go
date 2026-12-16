// Package server exposes the gateway's public (agent-facing) and internal (control-plane
// facing) HTTP interfaces.
package server

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"platform/gateway/internal/bundle"
	"platform/gateway/internal/config"
	"platform/gateway/internal/creds"
	"platform/gateway/internal/events"
	"platform/gateway/internal/fga"
	"platform/gateway/internal/policy"
)

type Server struct {
	Cfg      *config.Config
	Engine   *Engine
	Store    *bundle.Store
	FGACache *fga.OpenFGA
	Upstream *http.Client
	Log      *slog.Logger
	Registry *prometheus.Registry
	Creds    *creds.Resolver
	Google   *creds.GoogleTokens
	// MCPCalls records every MCP tools/call (telemetry.mcp_calls); nil or disabled skips it.
	MCPCalls *events.MCPSink

	decisions *prometheus.CounterVec
	latency   *prometheus.HistogramVec
	upstreams *prometheus.CounterVec
	// credentials counts upstream calls by where the provider credential came from.
	credentials *prometheus.CounterVec
}

func New(cfg *config.Config, eng *Engine, store *bundle.Store, f *fga.OpenFGA, log *slog.Logger) *Server {
	s := &Server{Cfg: cfg, Engine: eng, Store: store, FGACache: f, Log: log, Registry: prometheus.NewRegistry(),
		Upstream: &http.Client{
			Timeout:       cfg.UpstreamTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
			Transport:     &http.Transport{Proxy: http.ProxyFromEnvironment, MaxIdleConnsPerHost: 256, IdleConnTimeout: 90 * time.Second, ResponseHeaderTimeout: cfg.UpstreamTimeout},
		}}
	s.decisions = prometheus.NewCounterVec(prometheus.CounterOpts{Name: "gateway_decisions_total", Help: "Guardrail decisions by phase and result."}, []string{"phase", "decision"})
	s.latency = prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: "gateway_decision_seconds", Help: "Policy decision latency excluding upstream calls.",
		Buckets: []float64{0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25}}, []string{"phase"})
	s.upstreams = prometheus.NewCounterVec(prometheus.CounterOpts{Name: "gateway_upstream_requests_total", Help: "Upstream calls by provider and status class."}, []string{"upstream", "status"})
	s.credentials = prometheus.NewCounterVec(prometheus.CounterOpts{Name: "gateway_upstream_credentials_total", Help: "Upstream calls by credential source (control_plane, vault, env, passthrough, none, missing)."}, []string{"upstream", "source"})
	s.Creds = creds.NewResolver(nil, "", 0, cfg.ProviderPassthrough)
	s.Google = creds.NewGoogleTokens()
	s.Registry.MustRegister(s.credentials, s.decisions, s.latency, s.upstreams, prometheus.NewGoCollector(), prometheus.NewProcessCollector(prometheus.ProcessCollectorOpts{}))
	if eng.Sink != nil {
		sink := eng.Sink
		s.Registry.MustRegister(prometheus.NewCounterFunc(prometheus.CounterOpts{Name: "gateway_events_dropped_total", Help: "Guardrail events dropped because the queue was full."}, func() float64 { return float64(sink.Dropped.Load()) }))
		s.Registry.MustRegister(prometheus.NewCounterFunc(prometheus.CounterOpts{Name: "gateway_events_written_total", Help: "Guardrail events written to ClickHouse."}, func() float64 { return float64(sink.Written.Load()) }))
	}
	return s
}

func (s *Server) observe(o Outcome, phase string) {
	s.decisions.WithLabelValues(phase, o.Decision).Inc()
	s.latency.WithLabelValues(phase).Observe(o.LatencyMS / 1000)
}

// Public is the agent-facing handler.
func (s *Server) Public() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, map[string]any{"status": "ok"}) })
	mux.HandleFunc("GET /readyz", s.ready)
	mux.HandleFunc("POST /v1/decide", s.decide)
	mux.HandleFunc("POST /decide", s.decide)
	mux.HandleFunc("GET /v1/holds/{id}", s.holdStatus)
	for _, p := range []string{"/v1/chat/completions", "/v1/completions", "/v1/embeddings", "/v1/responses", "/openai/deployments/{deployment}/chat/completions", "/openai/deployments/{deployment}/embeddings"} {
		mux.HandleFunc("POST "+p, s.proxyModel("openai"))
	}
	mux.HandleFunc("POST /v1/messages", s.proxyModel("anthropic"))
	mux.HandleFunc("POST /mcp/{server}", s.proxyMCP)
	// Native provider wire formats.
	mux.HandleFunc("POST /model/{model}/{op}", s.proxyBedrock)
	mux.HandleFunc("POST /v1/projects/{project}/locations/{location}/publishers/{publisher}/models/{rest}", s.proxyVertex)
	return s.recoverer(limitBody(s.Cfg.MaxBodyBytes, s.withCaller(mux)))
}

// Internal is the control-plane facing handler (cluster-internal only).
func (s *Server) Internal() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, map[string]any{"status": "ok"}) })
	mux.Handle("GET /metrics", promhttp.HandlerFor(s.Registry, promhttp.HandlerOpts{}))
	mux.HandleFunc("POST /internal/policy/compile", s.auth(s.compile))
	mux.HandleFunc("POST /internal/policy/test", s.auth(s.test))
	mux.HandleFunc("POST /internal/policy/evaluate", s.auth(s.evaluate))
	mux.HandleFunc("POST /internal/bundle/refresh", s.auth(func(w http.ResponseWriter, r *http.Request) {
		s.Store.Refresh()
		s.FGACache.Invalidate()
		writeJSON(w, 202, map[string]any{"refreshing": true})
	}))
	mux.HandleFunc("POST /internal/credentials/refresh", s.auth(func(w http.ResponseWriter, r *http.Request) {
		// Called after a model API key is created, rotated or deleted in Tenant Admin (or Vault) so every replica picks up the change immediately.
		s.Creds.Invalidate("", "")
		s.Google.Forget()
		writeJSON(w, 202, map[string]any{"refreshing": true})
	}))
	mux.HandleFunc("GET /internal/bundles", s.auth(func(w http.ResponseWriter, r *http.Request) {
		var out []map[string]any
		for _, t := range s.Store.All() {
			out = append(out, map[string]any{"tenant_id": t.Manifest.TenantID, "revision": t.Revision, "sha256": t.SHA256, "loaded_at": t.LoadedAt, "checked_at": t.CheckedAt,
				"stale": t.Stale(time.Now()), "policies": len(t.Manifest.Policies), "agents": len(t.Manifest.Agents), "policy_errors": t.Policies.Errors,
				"mcp_enforcement": t.MCPMode(), "mcp_servers": len(t.Manifest.MCPServers)})
		}
		writeJSON(w, 200, map[string]any{"items": out})
	}))
	return s.recoverer(limitBody(64<<20, mux))
}

func (s *Server) ready(w http.ResponseWriter, r *http.Request) {
	if !s.Store.Ready() {
		writeJSON(w, 503, map[string]any{"status": "no policy bundle loaded yet"})
		return
	}
	writeJSON(w, 200, map[string]any{"status": "ready"})
}

func (s *Server) auth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.Cfg.InternalToken == "" {
			writeJSON(w, 401, map[string]any{"error": "unauthorized"})
			return
		}
		raw := strings.TrimSpace(r.Header.Get("authorization"))
		got := raw
		if len(raw) >= 7 && strings.EqualFold(raw[:7], "Bearer ") {
			got = strings.TrimSpace(raw[7:])
		}
		if subtle.ConstantTimeCompare([]byte(got), []byte(s.Cfg.InternalToken)) != 1 {
			writeJSON(w, 401, map[string]any{"error": "unauthorized"})
			return
		}
		next(w, r)
	}
}

// agentKey reads the agent credential: x-agent-key, or a Bearer token with the ak_ prefix.
func agentKey(r *http.Request) string {
	if k := r.Header.Get("x-agent-key"); k != "" {
		return k
	}
	if a := strings.TrimSpace(r.Header.Get("authorization")); len(a) >= 7 && strings.EqualFold(a[:7], "Bearer ") {
		if tok := strings.TrimSpace(a[7:]); strings.HasPrefix(tok, "ak_") {
			return tok
		}
	}
	if k := r.Header.Get("x-api-key"); strings.HasPrefix(k, "ak_") {
		return k
	}
	return ""
}

func (s *Server) identify(w http.ResponseWriter, r *http.Request) (*bundle.Tenant, *bundle.Agent, bool) {
	key := agentKey(r)
	if key == "" {
		writeJSON(w, 401, errBody("missing agent credential (x-agent-key)"))
		return nil, nil, false
	}
	t, a := s.Store.Authenticate(key, time.Now())
	if a == nil {
		writeJSON(w, 401, errBody("unknown, revoked or expired agent key"))
		return nil, nil, false
	}
	return t, a, true
}

func (s *Server) decide(w http.ResponseWriter, r *http.Request) {
	t, a, ok := s.identify(w, r)
	if !ok {
		return
	}
	var req DecideRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, 400, errBody("invalid JSON body"))
		return
	}
	if req.Phase != "model_call" && req.Phase != "tool_call" && req.Phase != "output" && req.Phase != "delegate" {
		writeJSON(w, 400, errBody("phase must be model_call, tool_call, output or delegate"))
		return
	}
	if req.Phase == "delegate" && strings.TrimSpace(req.TargetAgent) == "" {
		writeJSON(w, 400, errBody("phase delegate needs target_agent (id or slug of the sub-agent)"))
		return
	}
	if !req.Delegation.present() {
		req.Delegation = delegationFrom(r)
	}
	if req.AgentID != "" && req.AgentID != a.AgentID {
		writeJSON(w, 403, errBody("agent_id does not match the credential"))
		return
	}
	if req.TraceID == "" {
		req.TraceID = traceID(r)
	}
	out := s.Engine.Decide(r.Context(), t, a, req)
	if out.Decision == "require_approval" && out.Approval != nil {
		// SDK callers get the request id at once and poll GET /v1/holds/{id}.
		s.Engine.Hold(r.Context(), t, a, &out, holdTitle(req), holdSummary(req, out), false)
	}
	s.observe(out, req.Phase)
	writeJSON(w, 200, out)
}

func (s *Server) holdStatus(w http.ResponseWriter, r *http.Request) {
	t, _, ok := s.identify(w, r)
	if !ok {
		return
	}
	if s.Engine.Ctl == nil {
		writeJSON(w, 503, errBody("approval status unavailable"))
		return
	}
	st, err := s.Engine.Ctl.HoldStatus(r.Context(), t.Manifest.TenantID, r.PathValue("id"))
	if err != nil {
		writeJSON(w, 502, errBody("approval status unavailable"))
		return
	}
	writeJSON(w, 200, st)
}

func holdTitle(req DecideRequest) string {
	if req.Phase == "delegate" {
		return "Approve delegation to " + req.TargetAgent
	}
	if req.Action.Tool != "" {
		return "Approve " + req.Action.Tool
	}
	return "Approve " + req.Phase
}

func holdSummary(req DecideRequest, o Outcome) string {
	b, _ := json.Marshal(map[string]any{"tool": req.Action.Tool, "operation": req.Action.Operation, "resource": req.Resource, "model": req.Model, "rules": ruleNames(o.Decisions),
		"target_agent": req.TargetAgent, "delegation": req.Delegation})
	return string(b)
}

func ruleNames(ds []policy.Decision) []string {
	out := []string{}
	for _, d := range ds {
		out = append(out, d.Policy+"/"+d.Rule)
	}
	return out
}

func traceID(r *http.Request) string {
	// W3C traceparent: version-traceid-spanid-flags
	if tp := r.Header.Get("traceparent"); len(tp) >= 55 {
		return tp[3:35]
	}
	return ""
}

func (s *Server) compile(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Rego string `json:"rego"`
	}
	if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
		writeJSON(w, 400, map[string]any{"error": "invalid JSON"})
		return
	}
	writeJSON(w, 200, policy.Compile(b.Rego))
}

func (s *Server) test(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Rego  string `json:"rego"`
		Tests string `json:"tests"`
	}
	if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
		writeJSON(w, 400, map[string]any{"error": "invalid JSON"})
		return
	}
	res, err := policy.Test(r.Context(), b.Rego, b.Tests)
	if err != nil {
		writeJSON(w, 200, policy.TestResult{Passed: 0, Failed: 1, Results: []policy.TestCase{{Name: "compile", Pass: false, Error: err.Error()}}})
		return
	}
	writeJSON(w, 200, res)
}

func (s *Server) evaluate(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Rego   string `json:"rego"`
		Inputs []any  `json:"inputs"`
	}
	if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
		writeJSON(w, 400, map[string]any{"error": "invalid JSON"})
		return
	}
	if len(b.Inputs) > 100_000 {
		writeJSON(w, 400, map[string]any{"error": "at most 100000 inputs per call"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 55*time.Second)
	defer cancel()
	ds, errs := policy.EvaluateMany(ctx, b.Rego, b.Inputs)
	writeJSON(w, 200, map[string]any{"decisions": ds, "errors": errs})
}

func errBody(msg string) map[string]any {
	return map[string]any{"error": map[string]any{"message": msg, "type": "guardrail_error"}}
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("content-type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func limitBody(n int64, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, n)
		next.ServeHTTP(w, r)
	})
}

func (s *Server) recoverer(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if v := recover(); v != nil {
				if v == http.ErrAbortHandler {
					panic(v)
				}
				s.Log.Error("panic in handler", "panic", v, "path", r.URL.Path)
				writeJSON(w, 500, errBody("internal gateway error"))
			}
		}()
		next.ServeHTTP(w, r)
	})
}

func readAll(r *http.Request) ([]byte, error) {
	b, err := io.ReadAll(r.Body)
	var mbe *http.MaxBytesError
	if errors.As(err, &mbe) {
		return nil, errors.New("request body too large")
	}
	return b, err
}
