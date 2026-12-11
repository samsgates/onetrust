package server

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"

	"platform/gateway/internal/bundle"
	"platform/gateway/internal/config"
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
	if style == "anthropic" {
		t := "permission_error"
		if code == 429 {
			t = "rate_limit_error"
		}
		return code, map[string]any{"type": "error", "error": map[string]any{"type": t, "message": msg}, "decision_id": decisionID}
	}
	t := "guardrail_denied"
	if code == 429 {
		t = "guardrail_throttled"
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

func (s *Server) upstreamFor(r *http.Request, def string) (config.Upstream, bool) {
	name := r.Header.Get("x-upstream")
	if name == "" {
		name = def
	}
	u, ok := s.Cfg.Upstreams[name]
	return u, ok
}

var forwardHeaders = []string{"content-type", "accept", "anthropic-version", "anthropic-beta", "openai-organization", "openai-project", "openai-beta", "user-agent", "traceparent", "tracestate", "idempotency-key"}

func (s *Server) setUpstreamAuth(out *http.Request, in *http.Request, u config.Upstream) {
	key := ""
	if u.APIKeyEnv != "" {
		key = os.Getenv(u.APIKeyEnv)
	}
	if key == "" {
		// No gateway-held credential: forward the caller's provider credential.
		pa := in.Header.Get("x-provider-authorization")
		if pa == "" {
			return
		}
		key = strings.TrimPrefix(pa, "Bearer ")
	}
	switch strings.ToLower(u.AuthHeader) {
	case "api-key":
		out.Header.Set("api-key", key)
	case "x-api-key":
		out.Header.Set("x-api-key", key)
	default:
		out.Header.Set("authorization", "Bearer "+key)
	}
}

func usageOf(v any) (in, out int64) {
	m, ok := v.(map[string]any)
	if !ok {
		return
	}
	u, ok := m["usage"].(map[string]any)
	if !ok {
		return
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
	in = num("prompt_tokens") + num("input_tokens")
	out = num("completion_tokens") + num("output_tokens")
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

// proxyModel handles OpenAI-compatible and Anthropic model calls.
func (s *Server) proxyModel(def string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		t, a, ok := s.identify(w, r)
		if !ok {
			return
		}
		up, ok := s.upstreamFor(r, def)
		if !ok {
			writeJSON(w, 400, errBody("unknown upstream"))
			return
		}
		raw, err := readAll(r)
		if err != nil {
			writeJSON(w, 413, errBody(err.Error()))
			return
		}
		body, err := decodeJSON(raw)
		m, isObj := body.(map[string]any)
		if err != nil || !isObj {
			writeJSON(w, 400, errBody("request body must be a JSON object"))
			return
		}
		model, _ := m["model"].(string)
		if dep := r.PathValue("deployment"); dep != "" && model == "" {
			model = dep
		}
		stream, _ := m["stream"].(bool)
		req := DecideRequest{Phase: "model_call", Model: model, Content: collectText(m["messages"]), TraceID: traceID(r), Delegation: delegationFrom(r)}
		for _, k := range []string{"system", "input", "prompt", "instructions"} {
			req.Content = append(req.Content, collectText(map[string]any{k: m[k]})...)
		}
		o := s.Engine.Decide(r.Context(), t, a, req)
		s.observe(o, "model_call")
		w.Header().Set("x-guardrail-decision-id", o.DecisionID)
		block := func(code int, msg string) {
			c, b := providerError(up.Style, code, msg, o.DecisionID)
			w.Header().Set("x-guardrail-decision", o.Decision)
			writeJSON(w, c, b)
		}
		if !s.gate(w, r, t, a, &o, req, block) {
			return
		}
		if o.TargetModel != "" && o.TargetModel != model {
			m["model"] = o.TargetModel
			model = o.TargetModel
			w.Header().Set("x-guardrail-routed-model", o.TargetModel)
		}
		if len(o.RedactEntities) > 0 {
			for _, k := range []string{"messages", "system", "input", "prompt", "instructions"} {
				if v, ok := m[k]; ok {
					m[k] = walkText(v, k, func(s string) string { return detect.Redact(s, o.RedactEntities) })
				}
			}
		}
		w.Header().Set("x-guardrail-decision", o.Decision)
		fwd, _ := json.Marshal(m)
		ureq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, up.BaseURL+r.URL.Path+query(r), bytes.NewReader(fwd))
		if err != nil {
			writeJSON(w, 500, errBody("could not build upstream request"))
			return
		}
		for _, h := range forwardHeaders {
			if v := r.Header.Get(h); v != "" {
				ureq.Header.Set(h, v)
			}
		}
		ureq.Header.Set("content-type", "application/json")
		s.setUpstreamAuth(ureq, r, up)
		res, err := s.Upstream.Do(ureq)
		if err != nil {
			s.upstreams.WithLabelValues(up.Name, "error").Inc()
			c, b := providerError(up.Style, 502, "Upstream provider unreachable", o.DecisionID)
			writeJSON(w, c, b)
			return
		}
		defer res.Body.Close()
		s.upstreams.WithLabelValues(up.Name, strconv.Itoa(res.StatusCode/100)+"xx").Inc()
		copyResponseHeaders(w, res)
		if stream && strings.HasPrefix(res.Header.Get("content-type"), "text/event-stream") {
			// Streams are relayed as they arrive. Usage is read from the final chunk when the
			// provider includes it; output policies apply to buffered responses only.
			w.WriteHeader(res.StatusCode)
			s.relayStream(w, res.Body, func(line []byte) {
				if bytes.Contains(line, []byte(`"usage"`)) {
					if v, err := decodeJSON(bytes.TrimPrefix(bytes.TrimSpace(line), []byte("data: "))); err == nil {
						in, out := usageOf(v)
						if mm, ok := v.(map[string]any); ok {
							if msg, ok := mm["message"].(map[string]any); ok { // anthropic message_start
								i2, o2 := usageOf(msg)
								in, out = in+i2, out+o2
							}
						}
						s.accrue(t, billTo(t, a, req.Delegation), model, in, out)
					}
				}
			})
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

// proxyMCP governs MCP tool calls over streamable HTTP (JSON-RPC 2.0).
func (s *Server) proxyMCP(w http.ResponseWriter, r *http.Request) {
	t, a, ok := s.identify(w, r)
	if !ok {
		return
	}
	server := r.PathValue("server")
	target, ok := s.Cfg.MCPServers[server]
	if !ok {
		writeJSON(w, 404, errBody("unknown MCP server "+server))
		return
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
	toolOf := map[any]string{}
	for _, c := range calls {
		if c["method"] != "tools/call" {
			continue
		}
		params, _ := c["params"].(map[string]any)
		name, _ := params["name"].(string)
		args, _ := params["arguments"].(map[string]any)
		tool := server + "." + name
		var content []string
		collectAll(args, &content)
		op := ""
		if meta, ok := params["_meta"].(map[string]any); ok {
			op, _ = meta["operation"].(string)
		}
		req := DecideRequest{Phase: "tool_call", Action: Action{Tool: tool, Operation: op}, Resource: args, Content: content, TraceID: traceID(r), Delegation: delegationFrom(r)}
		o := s.Engine.Decide(r.Context(), t, a, req)
		s.observe(o, "tool_call")
		blocked := false
		if !s.gate(w, r, t, a, &o, req, func(code int, m string) {
			blocked = true
			w.Header().Set("x-guardrail-decision", o.Decision)
			writeJSON(w, 200, rpcError(c["id"], -32001-boolInt(code == 429), m, o.DecisionID))
		}) || blocked {
			return
		}
		if len(o.RedactEntities) > 0 && args != nil {
			params["arguments"] = redactAll(args, o.RedactEntities)
		}
		toolOf[idKey(c["id"])] = tool
		w.Header().Set("x-guardrail-decision-id", o.DecisionID)
	}
	fwd := raw
	if len(toolOf) > 0 {
		fwd, _ = json.Marshal(msg)
	}
	ureq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, target, bytes.NewReader(fwd))
	if err != nil {
		writeJSON(w, 500, errBody("could not build upstream request"))
		return
	}
	for _, h := range []string{"content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id", "traceparent"} {
		if v := r.Header.Get(h); v != "" {
			ureq.Header.Set(h, v)
		}
	}
	if pa := r.Header.Get("x-provider-authorization"); pa != "" {
		ureq.Header.Set("authorization", pa)
	}
	res, err := s.Upstream.Do(ureq)
	if err != nil {
		s.upstreams.WithLabelValues("mcp:"+server, "error").Inc()
		writeJSON(w, 502, rpcError(nil, -32003, "MCP server unreachable", ""))
		return
	}
	defer res.Body.Close()
	s.upstreams.WithLabelValues("mcp:"+server, strconv.Itoa(res.StatusCode/100)+"xx").Inc()
	copyResponseHeaders(w, res)
	if strings.HasPrefix(res.Header.Get("content-type"), "text/event-stream") || len(toolOf) == 0 {
		w.WriteHeader(res.StatusCode)
		s.relayStream(w, res.Body, func([]byte) {})
		return
	}
	respRaw, _ := io.ReadAll(io.LimitReader(res.Body, 64<<20))
	resp, err := decodeJSON(respRaw)
	if err != nil {
		w.WriteHeader(res.StatusCode)
		_, _ = w.Write(respRaw)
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
		tool, ok := toolOf[idKey(rm["id"])]
		if !ok || rm["result"] == nil {
			continue
		}
		var content []string
		collectAll(rm["result"], &content)
		oo := s.Engine.Decide(r.Context(), t, a, DecideRequest{Phase: "output", Action: Action{Tool: tool}, Content: content, TraceID: traceID(r), Delegation: delegationFrom(r)})
		s.observe(oo, "output")
		switch {
		case oo.Decision == "deny" || oo.Decision == "throttle" || oo.Decision == "require_approval":
			delete(rm, "result")
			rm["error"] = map[string]any{"code": -32001, "message": "Tool result blocked by policy: " + reasonText(oo, "denied"), "data": map[string]any{"decision_id": oo.DecisionID}}
		case len(oo.RedactEntities) > 0:
			rm["result"] = redactAll(rm["result"], oo.RedactEntities)
		}
	}
	out, _ := json.Marshal(resp)
	w.Header().Del("content-length")
	w.WriteHeader(res.StatusCode)
	_, _ = w.Write(out)
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func idKey(v any) any {
	if n, ok := v.(json.Number); ok {
		return n.String()
	}
	return v
}

func rpcError(id any, code int, msg, decisionID string) map[string]any {
	e := map[string]any{"code": code, "message": msg}
	if decisionID != "" {
		e["data"] = map[string]any{"decision_id": decisionID}
	}
	return map[string]any{"jsonrpc": "2.0", "id": id, "error": e}
}
