package server

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"platform/gateway/internal/bundle"
	"platform/gateway/internal/config"
	"platform/gateway/internal/creds"
	"platform/gateway/internal/detect"
)

// Keys whose string values carry prompt or completion text, across the OpenAI, Azure
// OpenAI, Anthropic, Responses and MCP payload shapes.
var textKeys = map[string]bool{"content": true, "text": true, "input": true, "prompt": true, "system": true, "instructions": true,
	"arguments": true, "output_text": true, "query": true, "description": true, "body": true, "comment": true, "message": true, "value": true}

// walkText visits every text-bearing string. fn returns the replacement value.
func walkText(v any, key string, fn func(string) string) any {
	switch x := v.(type) {
	case map[string]any:
		for k, val := range x {
			x[k] = walkText(val, k, fn)
		}
		return x
	case []any:
		for i, val := range x {
			x[i] = walkText(val, key, fn)
		}
		return x
	case string:
		if textKeys[key] {
			return fn(x)
		}
		return x
	}
	return v
}

func collectText(v any) []string {
	var out []string
	walkText(v, "", func(s string) string { out = append(out, s); return s })
	return out
}

// collectAll gathers every string value (tool arguments can hold text under any key).
func collectAll(v any, out *[]string) {
	switch x := v.(type) {
	case map[string]any:
		for _, val := range x {
			collectAll(val, out)
		}
	case []any:
		for _, val := range x {
			collectAll(val, out)
		}
	case string:
		*out = append(*out, x)
	}
}

func redactAll(v any, ents []string) any {
	switch x := v.(type) {
	case map[string]any:
		for k, val := range x {
			x[k] = redactAll(val, ents)
		}
		return x
	case []any:
		for i, val := range x {
			x[i] = redactAll(val, ents)
		}
		return x
	case string:
		return detect.Redact(x, ents)
	}
	return v
}

func decodeJSON(b []byte) (any, error) {
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	var v any
	if err := d.Decode(&v); err != nil {
		return nil, err
	}
	return v, nil
}

func providerError(style string, code int, msg, decisionID string) (int, map[string]any) {
	switch style {
	case "bedrock":
		return code, map[string]any{"message": msg, "decision_id": decisionID}
	case "vertex":
		status := "PERMISSION_DENIED"
		if code == 429 {
			status = "RESOURCE_EXHAUSTED"
		} else if code >= 500 {
			status = "UNAVAILABLE"
		}
		return code, map[string]any{"error": map[string]any{"code": code, "message": msg, "status": status}, "decision_id": decisionID}
	}
	if style == "anthropic" {
		t := "permission_error"
		if code == 429 {
			t = "rate_limit_error"
		} else if code >= 500 {
			t = "api_error"
		}
		return code, map[string]any{"type": "error", "error": map[string]any{"type": t, "message": msg}, "decision_id": decisionID}
	}
	t := "guardrail_denied"
	if code == 429 {
		t = "guardrail_throttled"
	} else if code >= 500 {
		t = "gateway_error"
	}
	return code, map[string]any{"error": map[string]any{"message": msg, "type": t, "code": t, "decision_id": decisionID}}
}

func reasonText(o Outcome, fallback string) string {
	if len(o.Reasons) > 0 {
		return strings.Join(o.Reasons, "; ")
	}
	return fallback
}

// gate applies a pre-call decision. It returns false when the response has been written.
func (s *Server) gate(w http.ResponseWriter, r *http.Request, t *bundle.Tenant, a *bundle.Agent, o *Outcome, req DecideRequest, onBlock func(code int, msg string)) bool {
	switch o.Decision {
	case "deny":
		onBlock(403, "Blocked by policy: "+reasonText(*o, "denied"))
		return false
	case "throttle":
		w.Header().Set("retry-after", strconv.Itoa(max(o.RetryAfterS, 1)))
		onBlock(429, "Throttled by policy: "+reasonText(*o, "throttled"))
		return false
	case "require_approval":
		status := s.Engine.Hold(r.Context(), t, a, o, holdTitle(req), holdSummary(req, *o), true)
		if status == "approved" {
			o.Decision = "allow"
			return true
		}
		if status == "expired" && o.Approval != nil && o.Approval.OnTimeout == "allow" {
			o.Decision = "allow"
			return true
		}
		onBlock(403, "Approval "+status+" for this call")
		return false
	}
	return true
}

func (s *Server) upstreamFor(r *http.Request, t *bundle.Tenant, def string) (config.Upstream, bool) {
	name := r.Header.Get("x-upstream")
	if name == "" {
		name = def
	}
	u, ok := s.Cfg.Upstreams[name]
	if t != nil && s.Creds != nil {
		if cp, found, err := s.Creds.LookupControlPlane(r.Context(), t.Manifest.TenantID, name); err == nil && found {
			if !ok {
				u = config.Upstream{Name: name}
			}
			if cp.Style != "" {
				u.Style = cp.Style
			}
			if cp.BaseURL != "" {
				u.BaseURL = strings.TrimRight(cp.BaseURL, "/")
			}
			if cp.Region != "" {
				u.Region = cp.Region
			}
			if cp.AuthHeader != "" {
				u.AuthHeader = cp.AuthHeader
			}
			if u.AuthHeader == "" {
				u.AuthHeader = "authorization"
			}
			if u.BaseURL != "" && config.ValidStyle(u.Style) {
				ok = true
			}
		}
	}
	return u, ok
}

var forwardHeaders = []string{"content-type", "accept", "anthropic-version", "anthropic-beta", "openai-organization", "openai-project", "openai-beta", "user-agent", "traceparent", "tracestate", "idempotency-key",
	"x-amzn-bedrock-guardrailidentifier", "x-amzn-bedrock-guardrailversion", "x-amzn-bedrock-trace", "x-goog-user-project"}

// authorize sets the upstream credential on out. Agents never supply it: it comes from the
// tenant's encrypted Model API Key Manager, Vault, or optional env, and the caller's
// x-provider-authorization header is used only when passthrough is enabled for both the gateway
// and the tenant.
func (s *Server) authorize(ctx context.Context, out *http.Request, in *http.Request, body []byte, t *bundle.Tenant, u config.Upstream) (creds.Source, error) {
	key, src, err := s.Creds.Resolve(ctx, creds.Request{TenantID: t.Manifest.TenantID, TenantSlug: t.Manifest.TenantSlug, Name: u.Name, EnvVar: u.APIKeyEnv,
		CallerCredential: in.Header.Get("x-provider-authorization"), TenantAllowsPassthrough: t.Manifest.ProviderPassthrough})
	if err != nil {
		if errors.Is(err, creds.ErrNoCredential) && u.NoAuth {
			return creds.SourceNone, nil
		}
		return src, err
	}
	switch u.Style {
	case "bedrock":
		if c, ok := creds.ParseAWS(key); ok {
			creds.SignV4(out, body, c, u.Region, "bedrock", time.Now())
			return src, nil
		}
		out.Header.Set("authorization", "Bearer "+key) // Bedrock API key
		return src, nil
	case "vertex":
		tok, err := s.Google.AccessToken(ctx, key)
		if err != nil {
			return src, err
		}
		out.Header.Set("authorization", "Bearer "+tok)
		return src, nil
	}
	switch strings.ToLower(u.AuthHeader) {
	case "api-key":
		out.Header.Set("api-key", key)
	case "x-api-key":
		out.Header.Set("x-api-key", key)
	default:
		out.Header.Set("authorization", "Bearer "+key)
	}
	return src, nil
}

var errNoUpstreamCredential = errors.New("credential")

// sendUpstream builds, authorizes and sends the upstream request. A 401 or 403 from the
// provider with a stored credential drops the cached value and retries once, which is how a
// key rotated in Vault takes effect.
func (s *Server) sendUpstream(r *http.Request, t *bundle.Tenant, u config.Upstream, target string, body []byte, headers []string) (*http.Response, error) {
	for attempt := 0; ; attempt++ {
		ureq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, target, bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		for _, h := range headers {
			if v := r.Header.Get(h); v != "" {
				ureq.Header.Set(h, v)
			}
		}
		if ureq.Header.Get("content-type") == "" {
			ureq.Header.Set("content-type", "application/json")
		}
		src, err := s.authorize(r.Context(), ureq, r, body, t, u)
		if err != nil {
			s.Log.Warn("no upstream credential", "tenant", t.Manifest.TenantSlug, "upstream", u.Name, "error", err)
			s.credentials.WithLabelValues(u.Name, "missing").Inc()
			return nil, fmt.Errorf("%w: %v", errNoUpstreamCredential, err)
		}
		s.credentials.WithLabelValues(u.Name, string(src)).Inc()
		res, err := s.Upstream.Do(ureq)
		if err != nil {
			return nil, err
		}
		if (res.StatusCode == 401 || res.StatusCode == 403) && attempt == 0 && (src == creds.SourceControlPlane || src == creds.SourceVault || src == creds.SourceEnv) {
			_ = res.Body.Close()
			s.Creds.Invalidate(t.Manifest.TenantSlug, u.Name)
			s.Creds.Invalidate(t.Manifest.TenantID, u.Name)
			s.Google.Forget()
			continue
		}
		return res, nil
	}
}

func usageOf(v any) (in, out int64) {
	m, ok := v.(map[string]any)
	if !ok {
		return
	}
	u, ok := m["usage"].(map[string]any)
	if !ok {
		u, ok = m["usageMetadata"].(map[string]any) // Gemini
		if !ok {
			if mt, ok2 := m["metadata"].(map[string]any); ok2 { // Bedrock converse-stream metadata event
				u, ok = mt["usage"].(map[string]any)
			}
			if !ok {
				return
			}
		}
	}
	num := func(k string) int64 {
		if n, ok := u[k].(json.Number); ok {
			i, _ := n.Int64()
			return i
		}
		if f, ok := u[k].(float64); ok {
			return int64(f)
		}
		return 0
	}
	in = num("prompt_tokens") + num("input_tokens") + num("inputTokens") + num("promptTokenCount")
	out = num("completion_tokens") + num("output_tokens") + num("outputTokens") + num("candidatesTokenCount")
	return
}

func (s *Server) accrue(t *bundle.Tenant, a *bundle.Agent, model string, in, out int64) {
	if in == 0 && out == 0 {
		return
	}
	p, ok := s.Store.Price(t.Manifest.TenantID, model)
	if !ok {
		return
	}
	s.Store.Accrue(a.AgentID, float64(in)/1000*p.InputPer1K+float64(out)/1000*p.OutputPer1K)
}

// modelCall is one governed model request in any supported wire format.
type modelCall struct {
	up     config.Upstream
	model  string
	stream bool
	body   map[string]any
	// path builds the upstream path for a (possibly re-routed) model.
	path func(model string) string
	// textKeys are the top-level request fields that carry prompt text; nil means the whole body.
	textKeys []string
}

// proxyModel handles OpenAI-compatible and Anthropic model calls.
func (s *Server) proxyModel(def string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		t, a, ok := s.identify(w, r)
		if !ok {
			return
		}
		up, ok := s.upstreamFor(r, t, def)
		if !ok || (up.Style != "openai" && up.Style != "anthropic") {
			writeJSON(w, 400, errBody("unknown upstream"))
			return
		}
		m, ok := s.readObject(w, r)
		if !ok {
			return
		}
		model, _ := m["model"].(string)
		dep := r.PathValue("deployment")
		if dep != "" && model == "" {
			model = dep
		}
		stream, _ := m["stream"].(bool)
		path := r.URL.Path
		pathFn := func(targetModel string) string {
			if dep != "" && targetModel != "" && targetModel != dep {
				return strings.Replace(path, "/openai/deployments/"+dep+"/", "/openai/deployments/"+url.PathEscape(targetModel)+"/", 1)
			}
			return path
		}
		s.governModel(w, r, t, a, modelCall{up: up, model: model, stream: stream, body: m, path: pathFn,
			textKeys: []string{"messages", "system", "input", "prompt", "instructions"}})
	}
}

// proxyBedrock handles the native Bedrock runtime API: Converse, ConverseStream, InvokeModel
// and InvokeModelWithResponseStream. The model id is in the path.
func (s *Server) proxyBedrock(w http.ResponseWriter, r *http.Request) {
	t, a, ok := s.identify(w, r)
	if !ok {
		return
	}
	op := r.PathValue("op")
	switch op {
	case "converse", "converse-stream", "invoke", "invoke-with-response-stream":
	default:
		writeJSON(w, 404, errBody("unsupported Bedrock operation "+op))
		return
	}
	up, ok := s.upstreamFor(r, t, "bedrock")
	if !ok || up.Style != "bedrock" {
		writeJSON(w, 400, errBody("no bedrock upstream is configured (add a Bedrock key in Admin -> Model API keys or set GATEWAY_UPSTREAMS_JSON)"))
		return
	}
	m, ok := s.readObject(w, r)
	if !ok {
		return
	}
	s.governModel(w, r, t, a, modelCall{up: up, model: r.PathValue("model"), stream: strings.Contains(op, "stream"), body: m,
		path: func(model string) string { return "/model/" + url.PathEscape(model) + "/" + op }})
}

// proxyVertex handles the native Vertex AI API: generateContent and streamGenerateContent for
// Gemini, and rawPredict / streamRawPredict for partner models.
func (s *Server) proxyVertex(w http.ResponseWriter, r *http.Request) {
	t, a, ok := s.identify(w, r)
	if !ok {
		return
	}
	model, method, ok := strings.Cut(r.PathValue("rest"), ":")
	if !ok {
		writeJSON(w, 404, errBody("expected models/{model}:{method}"))
		return
	}
	switch method {
	case "generateContent", "streamGenerateContent", "rawPredict", "streamRawPredict", "countTokens":
	default:
		writeJSON(w, 404, errBody("unsupported Vertex method "+method))
		return
	}
	up, ok := s.upstreamFor(r, t, "vertex")
	if !ok || up.Style != "vertex" {
		writeJSON(w, 400, errBody("no vertex upstream is configured (add a Vertex AI key in Admin -> Model API keys or set GATEWAY_UPSTREAMS_JSON)"))
		return
	}
	m, ok := s.readObject(w, r)
	if !ok {
		return
	}
	prefix := "/v1/projects/" + url.PathEscape(r.PathValue("project")) + "/locations/" + url.PathEscape(r.PathValue("location")) + "/publishers/" + url.PathEscape(r.PathValue("publisher")) + "/models/"
	stream := strings.HasPrefix(method, "stream")
	if sb, ok := m["stream"].(bool); ok && method == "rawPredict" {
		stream = sb
	}
	s.governModel(w, r, t, a, modelCall{up: up, model: model, stream: stream, body: m,
		path: func(model string) string { return prefix + url.PathEscape(model) + ":" + method }})
}

func (s *Server) readObject(w http.ResponseWriter, r *http.Request) (map[string]any, bool) {
	raw, err := readAll(r)
	if err != nil {
		writeJSON(w, 413, errBody(err.Error()))
		return nil, false
	}
	body, err := decodeJSON(raw)
	m, isObj := body.(map[string]any)
	if err != nil || !isObj {
		writeJSON(w, 400, errBody("request body must be a JSON object"))
		return nil, false
	}
	return m, true
}

func (s *Server) governModel(w http.ResponseWriter, r *http.Request, t *bundle.Tenant, a *bundle.Agent, mc modelCall) {
	up, m, model := mc.up, mc.body, mc.model
	req := DecideRequest{Phase: "model_call", Model: model, TraceID: traceID(r), Delegation: delegationFrom(r)}
	if mc.textKeys == nil {
		req.Content = collectText(m)
	} else {
		for _, k := range mc.textKeys {
			req.Content = append(req.Content, collectText(map[string]any{k: m[k]})...)
		}
	}
	o := s.Engine.Decide(r.Context(), t, a, req)
	s.observe(o, "model_call")
	w.Header().Set("x-guardrail-decision-id", o.DecisionID)
	block := func(code int, msg string) {
		c, b := providerError(up.Style, code, msg, o.DecisionID)
		w.Header().Set("x-guardrail-decision", o.Decision)
		if up.Style == "bedrock" {
			w.Header().Set("x-amzn-errortype", map[bool]string{true: "ThrottlingException", false: "AccessDeniedException"}[code == 429])
		}
		writeJSON(w, c, b)
	}
	if !s.gate(w, r, t, a, &o, req, block) {
		return
	}
	if o.TargetModel != "" && o.TargetModel != model {
		if _, inBody := m["model"]; inBody || mc.textKeys != nil {
			m["model"] = o.TargetModel
		}
		model = o.TargetModel
		w.Header().Set("x-guardrail-routed-model", o.TargetModel)
	} else if exp := t.ExperimentFor(a.AgentID); exp != nil {
		// Deterministic experiment traffic splitting (sticky per trace/session when present).
		seed := req.TraceID
		if seed == "" {
			seed = r.Header.Get("x-session-id")
		}
		if seed == "" {
			seed = o.DecisionID
		}
		if v, ok := pickExperimentVariant(exp, seed); ok {
			w.Header().Set("x-guardrail-experiment", exp.ExperimentID)
			w.Header().Set("x-guardrail-variant", v.Key)
			if v.Model != "" && v.Model != model {
				if _, inBody := m["model"]; inBody || mc.textKeys != nil {
					m["model"] = v.Model
				}
				model = v.Model
				w.Header().Set("x-guardrail-routed-model", v.Model)
			}
		}
	}
	if len(o.RedactEntities) > 0 {
		redact := func(s string) string { return detect.Redact(s, o.RedactEntities) }
		if mc.textKeys == nil {
			walkText(m, "", redact)
		} else {
			for _, k := range mc.textKeys {
				if v, ok := m[k]; ok {
					m[k] = walkText(v, k, redact)
				}
			}
		}
	}
	w.Header().Set("x-guardrail-decision", o.Decision)
	fwd, _ := json.Marshal(m)
	res, err := s.sendUpstream(r, t, up, up.BaseURL+mc.path(model)+query(r), fwd, forwardHeaders)
	if err != nil {
		if errors.Is(err, errNoUpstreamCredential) {
			c, b := providerError(up.Style, 502, "The gateway holds no provider credential for this upstream, and agents may not supply their own", o.DecisionID)
			writeJSON(w, c, b)
			return
		}
		s.upstreams.WithLabelValues(up.Name, "error").Inc()
		c, b := providerError(up.Style, 502, "Upstream provider unreachable", o.DecisionID)
		writeJSON(w, c, b)
		return
	}
	defer res.Body.Close()
	s.upstreams.WithLabelValues(up.Name, strconv.Itoa(res.StatusCode/100)+"xx").Inc()
	copyResponseHeaders(w, res)
	ct := res.Header.Get("content-type")
	isSSE := strings.HasPrefix(ct, "text/event-stream")
	isES := strings.HasPrefix(ct, "application/vnd.amazon.eventstream")
	if res.StatusCode < 300 && (isSSE || isES) {
		s.streamModel(w, r, t, a, up, model, req, res, isES)
		return
	}
	respRaw, err := io.ReadAll(io.LimitReader(res.Body, 64<<20))
	if err != nil {
		c, b := providerError(up.Style, 502, "Upstream response could not be read", o.DecisionID)
		writeJSON(w, c, b)
		return
	}
	if res.StatusCode >= 300 {
		w.WriteHeader(res.StatusCode)
		_, _ = w.Write(respRaw)
		return
	}
	resp, err := decodeJSON(respRaw)
	if err != nil {
		w.WriteHeader(res.StatusCode)
		_, _ = w.Write(respRaw)
		return
	}
	in, out := usageOf(resp)
	s.accrue(t, billTo(t, a, req.Delegation), model, in, out)
	// Output phase.
	texts := collectText(resp)
	oo := s.Engine.Decide(r.Context(), t, a, DecideRequest{Phase: "output", Model: model, Content: texts, TraceID: req.TraceID, Delegation: req.Delegation})
	s.observe(oo, "output")
	w.Header().Set("x-guardrail-output-decision", oo.Decision)
	switch {
	case oo.Decision == "deny" || oo.Decision == "throttle" || oo.Decision == "require_approval":
		c, b := providerError(up.Style, 403, "Response blocked by policy: "+reasonText(oo, "denied"), oo.DecisionID)
		writeJSON(w, c, b)
		return
	case len(oo.RedactEntities) > 0:
		resp = walkText(resp, "", func(s string) string { return detect.Redact(s, oo.RedactEntities) })
		respRaw, _ = json.Marshal(resp)
	}
	w.Header().Del("content-length")
	w.WriteHeader(res.StatusCode)
	_, _ = w.Write(respRaw)
}

// streamModel relays a streamed model response with output policies applied per window.
func (s *Server) streamModel(w http.ResponseWriter, r *http.Request, t *bundle.Tenant, a *bundle.Agent, up config.Upstream, model string, req DecideRequest, res *http.Response, eventStream bool) {
	w.Header().Del("content-length")
	w.Header().Set("x-guardrail-output-check", s.Cfg.StreamOutputCheck)
	w.WriteHeader(res.StatusCode)
	fl, _ := w.(http.Flusher)
	flush := func() {
		if fl != nil {
			fl.Flush()
		}
	}
	var maxIn, maxOut int64
	meter := func(obj map[string]any) {
		if obj == nil {
			return
		}
		in, out := usageOf(obj)
		if msg, ok := obj["message"].(map[string]any); ok { // Anthropic message_start
			i2, o2 := usageOf(msg)
			in, out = in+i2, out+o2
		}
		// Providers report usage cumulatively or once; the largest value seen is the total.
		maxIn, maxOut = max(maxIn, in), max(maxOut, out)
	}
	g := &streamGuard{write: func(b []byte) error { _, err := w.Write(b); return err }}
	switch s.Cfg.StreamOutputCheck {
	case "off":
		g.window = -1
	case "buffer":
		g.window = 0
	default:
		g.window = s.Cfg.StreamWindowChars
	}
	g.decide = func(text string) Outcome {
		if g.window < 0 {
			return Outcome{Decision: "allow"}
		}
		oo := s.Engine.Decide(r.Context(), t, a, DecideRequest{Phase: "output", Model: model, Content: []string{text}, TraceID: req.TraceID, Delegation: req.Delegation})
		s.observe(oo, "output")
		return oo
	}
	g.onBlock = func(o Outcome) []byte {
		msg := "Response blocked by policy: " + reasonText(o, "denied")
		if eventStream {
			return eventStreamError(msg, o.DecisionID)
		}
		return sseError(up.Style, msg, o.DecisionID)
	}
	if eventStream {
		relayEventStream(res.Body, g, flush, func(m *esMessage) { meter(m.obj) })
	} else {
		relaySSE(res.Body, g, flush, func(e *sseEvent) { meter(e.obj) })
	}
	s.accrue(t, billTo(t, a, req.Delegation), model, maxIn, maxOut)
}

func query(r *http.Request) string {
	if r.URL.RawQuery == "" {
		return ""
	}
	return "?" + r.URL.RawQuery
}

var hopHeaders = map[string]bool{"connection": true, "keep-alive": true, "transfer-encoding": true, "upgrade": true, "proxy-authenticate": true, "proxy-authorization": true, "te": true, "trailer": true, "content-length": true}

func copyResponseHeaders(w http.ResponseWriter, res *http.Response) {
	for k, vs := range res.Header {
		if hopHeaders[strings.ToLower(k)] {
			continue
		}
		for _, v := range vs {
			w.Header().Add(k, v)
		}
	}
}

func (s *Server) relayStream(w http.ResponseWriter, body io.Reader, onLine func([]byte)) {
	fl, _ := w.(http.Flusher)
	br := bufio.NewReaderSize(body, 64<<10)
	for {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			onLine(line)
			if _, werr := w.Write(line); werr != nil {
				return
			}
			if fl != nil && (bytes.Equal(bytes.TrimSpace(line), nil) || bytes.HasSuffix(line, []byte("\n"))) {
				fl.Flush()
			}
		}
		if err != nil {
			return
		}
	}
}

// proxyMCP governs MCP traffic over streamable HTTP (JSON-RPC 2.0): the server must be registered
// and approved, every tools/call is decided (registry, OpenFGA, detectors, policies), tool
// results get the output phase, tools/list responses are catalogued and filtered to approved
// tools, and every call is recorded with its outcome, latency and price.
func (s *Server) proxyMCP(w http.ResponseWriter, r *http.Request) {
	t, a, ok := s.identify(w, r)
	if !ok {
		return
	}
	server := r.PathValue("server")
	mode := t.MCPMode()
	reg := t.MCPServer(server)
	target, known := s.Cfg.MCPServers[server]
	fromRegistry := false
	if !known && reg != nil && reg.Endpoint != "" && s.Cfg.MCPRegistryEndpoints {
		if err := validateMCPEndpoint(reg.Endpoint, s.Cfg.MCPRegistryPublicOnly); err != nil {
			writeJSON(w, 403, rpcError(nil, -32002, "MCP server endpoint refused: "+err.Error(), ""))
			return
		}
		target, known, fromRegistry = strings.TrimRight(reg.Endpoint, "/"), true, true
	}
	raw, err := readAll(r)
	if err != nil {
		writeJSON(w, 413, errBody(err.Error()))
		return
	}
	msg, err := decodeJSON(raw)
	if err != nil {
		writeJSON(w, 400, rpcError(nil, -32700, "Parse error", ""))
		return
	}
	calls := []map[string]any{}
	switch x := msg.(type) {
	case map[string]any:
		calls = append(calls, x)
	case []any:
		for _, it := range x {
			if m, ok := it.(map[string]any); ok {
				calls = append(calls, m)
			}
		}
	}
	rec := s.newMCPRecorder(r, t, a, server, reg, len(raw))
	defer rec.flush()

	// Registry gate for the whole request: an unregistered or unapproved server gets nothing,
	// not even initialize or tools/list.
	if mode != bundle.MCPOff && (reg == nil || !reg.Callable()) {
		if reg == nil {
			s.reportMCPServer(t, a, server, calls)
		}
		if mode == bundle.MCPEnforce {
			why := "The MCP server " + server + " is not registered. Register it and submit it for approval."
			rule := "mcp_server_unregistered"
			if reg != nil {
				why = "The MCP server " + server + " is " + strings.ToLower(reg.Status) + " in the registry."
				rule = "mcp_server_" + strings.ToLower(reg.Status)
			}
			for _, c := range calls {
				if c["method"] == "tools/call" {
					name, _ := toolCallName(c)
					o := s.Engine.Decide(r.Context(), t, a, DecideRequest{Phase: "tool_call", Action: Action{Tool: server + "." + name}, MCPServer: server, TraceID: traceID(r), Delegation: delegationFrom(r)})
					s.observe(o, "tool_call")
					rec.add(c["id"], name, o).outcome = "blocked"
				}
			}
			w.Header().Set("x-guardrail-decision", "deny")
			w.Header().Set("x-guardrail-rule", rule)
			writeJSON(w, 403, rpcError(firstID(calls), -32002, why, ""))
			return
		}
	}
	if !known {
		writeJSON(w, 404, errBody("unknown MCP server "+server))
		return
	}

	toolOf := map[string]*mcpCall{}
	listIDs := map[string]bool{}
	for _, c := range calls {
		if c["method"] == "tools/list" {
			listIDs[idKey(c["id"])] = true
			continue
		}
		if c["method"] != "tools/call" {
			continue
		}
		params, _ := c["params"].(map[string]any)
		name, _ := toolCallName(c)
		args, _ := params["arguments"].(map[string]any)
		tool := server + "." + name
		var content []string
		collectAll(args, &content)
		op := ""
		if meta, ok := params["_meta"].(map[string]any); ok {
			op, _ = meta["operation"].(string)
		}
		if reg != nil && reg.Tool(name) == nil {
			s.reportMCPTool(t, a, server, name)
		}
		req := DecideRequest{Phase: "tool_call", Action: Action{Tool: tool, Operation: op}, Resource: args, Content: content, TraceID: traceID(r), Delegation: delegationFrom(r), MCPServer: server}
		o := s.Engine.Decide(r.Context(), t, a, req)
		s.observe(o, "tool_call")
		call := rec.add(c["id"], name, o)
		blocked := false
		if !s.gate(w, r, t, a, &o, req, func(code int, m string) {
			blocked = true
			w.Header().Set("x-guardrail-decision", o.Decision)
			writeJSON(w, 200, rpcError(c["id"], -32001-boolInt(code == 429), m, o.DecisionID))
		}) || blocked {
			call.outcome, call.decision = "blocked", o.Decision
			return
		}
		call.decision = o.Decision
		if len(o.RedactEntities) > 0 && args != nil {
			params["arguments"] = redactAll(args, o.RedactEntities)
		}
		call.called = true
		toolOf[idKey(c["id"])] = call
		w.Header().Set("x-guardrail-decision-id", o.DecisionID)
	}
	fwd := raw
	if len(toolOf) > 0 {
		fwd, _ = json.Marshal(msg)
	}
	// MCP server credentials come from Vault (mcp-<server>) or MCP_AUTH_<SERVER>; an agent's own
	// x-provider-authorization is forwarded only when passthrough is allowed. For registry-sourced
	// endpoints, only resolve gateway credentials when the server's auth_mode explicitly requests it.
	authEnv, ok := s.Cfg.MCPAuthEnv[server]
	if !ok && (!fromRegistry || (reg != nil && reg.AuthMode == "gateway_credential")) {
		authEnv = "MCP_AUTH_" + strings.ToUpper(strings.NewReplacer("-", "_", ".", "_").Replace(server))
	}
	mcpUp := config.Upstream{Name: "mcp-" + server, Style: "mcp", APIKeyEnv: authEnv, AuthHeader: "authorization", NoAuth: true}
	rec.start()
	res, err := s.sendUpstream(r, t, mcpUp, target, fwd, []string{"content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id", "traceparent"})
	if err != nil {
		rec.fail()
		if errors.Is(err, errNoUpstreamCredential) {
			writeJSON(w, 502, rpcError(nil, -32003, "MCP server credential unavailable", ""))
			return
		}
		s.upstreams.WithLabelValues("mcp:"+server, "error").Inc()
		writeJSON(w, 502, rpcError(nil, -32003, "MCP server unreachable", ""))
		return
	}
	defer res.Body.Close()
	rec.status = res.StatusCode
	s.upstreams.WithLabelValues("mcp:"+server, strconv.Itoa(res.StatusCode/100)+"xx").Inc()
	copyResponseHeaders(w, res)
	cw := &countingWriter{ResponseWriter: w}
	rec.out = cw
	// checkResult applies the output phase to one JSON-RPC response, and catalogues and filters
	// tools/list results. It reports whether it changed the message.
	checkResult := func(rm map[string]any) bool {
		if listIDs[idKey(rm["id"])] {
			return s.mcpToolsList(t, a, server, reg, mode, rm)
		}
		call, ok := toolOf[idKey(rm["id"])]
		if !ok {
			return false
		}
		if rm["error"] != nil {
			call.outcome = "error"
		}
		if rm["result"] == nil {
			return false
		}
		if res, ok := rm["result"].(map[string]any); ok && res["isError"] == true {
			call.outcome = "error"
		}
		var content []string
		collectAll(rm["result"], &content)
		oo := s.Engine.Decide(r.Context(), t, a, DecideRequest{Phase: "output", Action: Action{Tool: call.tool}, Content: content, TraceID: traceID(r), Delegation: delegationFrom(r), MCPServer: server})
		s.observe(oo, "output")
		switch {
		case oo.Decision == "deny" || oo.Decision == "throttle" || oo.Decision == "require_approval":
			delete(rm, "result")
			rm["error"] = map[string]any{"code": -32001, "message": "Tool result blocked by policy: " + reasonText(oo, "denied"), "data": map[string]any{"decision_id": oo.DecisionID}}
			call.outcome, call.decision = "blocked", oo.Decision
			return true
		case len(oo.RedactEntities) > 0:
			rm["result"] = redactAll(rm["result"], oo.RedactEntities)
			return true
		}
		return false
	}
	isSSE := strings.HasPrefix(res.Header.Get("content-type"), "text/event-stream")
	if (len(toolOf) == 0 && len(listIDs) == 0) || (isSSE && s.Cfg.StreamOutputCheck == "off") {
		cw.WriteHeader(res.StatusCode)
		s.relayStream(cw, res.Body, func([]byte) {})
		return
	}
	if isSSE {
		// Streamable HTTP: each SSE event is a complete JSON-RPC message, checked before release.
		w.Header().Del("content-length")
		cw.WriteHeader(res.StatusCode)
		br := bufio.NewReaderSize(res.Body, 64<<10)
		for {
			ev, err := readSSE(br)
			if ev != nil {
				ev.parse()
				if ev.obj != nil && checkResult(ev.obj) {
					ev.dirty = true
				}
				if _, werr := cw.Write(ev.Encode()); werr != nil {
					return
				}
				cw.Flush()
			}
			if err != nil {
				return
			}
		}
	}
	respRaw, _ := io.ReadAll(io.LimitReader(res.Body, 64<<20))
	resp, err := decodeJSON(respRaw)
	if err != nil {
		cw.WriteHeader(res.StatusCode)
		_, _ = cw.Write(respRaw)
		return
	}
	// Output phase on tool results: injection hidden in tool output is the main risk here.
	results := []map[string]any{}
	switch x := resp.(type) {
	case map[string]any:
		results = append(results, x)
	case []any:
		for _, it := range x {
			if m, ok := it.(map[string]any); ok {
				results = append(results, m)
			}
		}
	}
	for _, rm := range results {
		checkResult(rm)
	}
	out, _ := json.Marshal(resp)
	w.Header().Del("content-length")
	cw.WriteHeader(res.StatusCode)
	_, _ = cw.Write(out)
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func idKey(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return "s:" + x
	case json.Number:
		return "n:" + x.String()
	default:
		b, _ := json.Marshal(v)
		return "j:" + string(b)
	}
}

func pickExperimentVariant(exp *bundle.Experiment, seed string) (bundle.ExperimentVariant, bool) {
	if exp == nil || len(exp.Variants) == 0 {
		return bundle.ExperimentVariant{}, false
	}
	var total float64
	for _, v := range exp.Variants {
		if v.Weight > 0 {
			total += v.Weight
		}
	}
	if total <= 0 {
		return exp.Variants[0], true
	}
	sum := sha256.Sum256([]byte(exp.ExperimentID + "|" + seed))
	// Map 64-bit hash uniformly into [0, total).
	r := float64(binary.BigEndian.Uint64(sum[:8])) / float64(^uint64(0)) * total
	var acc float64
	for _, v := range exp.Variants {
		if v.Weight <= 0 {
			continue
		}
		acc += v.Weight
		if r <= acc {
			return v, true
		}
	}
	return exp.Variants[len(exp.Variants)-1], true
}

// validateMCPEndpoint guards registry-provided MCP endpoints against SSRF (metadata services,
// non-HTTP schemes, embedded credentials, and private/loopback targets when publicOnly is set).
func validateMCPEndpoint(raw string, publicOnly bool) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return errors.New("invalid URL")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return errors.New("scheme must be http or https")
	}
	if u.User != nil {
		return errors.New("credentials in URL are not allowed")
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" {
		return errors.New("missing host")
	}
	if host == "metadata.google.internal" || host == "metadata" {
		return errors.New("metadata host is not allowed")
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		addr = addr.Unmap()
		if addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsUnspecified() || addr.IsMulticast() {
			return errors.New("link-local or unspecified IP is not allowed")
		}
		if publicOnly && (addr.IsLoopback() || addr.IsPrivate()) {
			return errors.New("private or loopback IP is not allowed")
		}
		return nil
	}
	if publicOnly && (host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local")) {
		return errors.New("local hostname is not allowed")
	}
	return nil
}

func rpcError(id any, code int, msg, decisionID string) map[string]any {
	e := map[string]any{"code": code, "message": msg}
	if decisionID != "" {
		e["data"] = map[string]any{"decision_id": decisionID}
	}
	return map[string]any{"jsonrpc": "2.0", "id": id, "error": e}
}
