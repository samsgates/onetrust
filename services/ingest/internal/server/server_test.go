package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	coltracepb "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	resourcepb "go.opentelemetry.io/proto/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"

	"platform/ingest/internal/assemble"
	"platform/ingest/internal/directory"
	"platform/ingest/internal/mapper"
)

const (
	tenant = "00000000-0000-4000-8000-000000000001"
	agent  = "00000000-0000-4000-8000-0000000000a1"
	other  = "00000000-0000-4000-8000-0000000000a2"
	secret = "abcdefghijklmnopqrstuvwxyz012345"
	token  = "internal-token-0123456789abcdefghijkl"
)

type memSink struct {
	mu   sync.Mutex
	rows map[string][]map[string]any
}

func (m *memSink) Insert(_ context.Context, table string, rows []any) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, r := range rows {
		m.rows[table] = append(m.rows[table], r.(map[string]any))
	}
	return nil
}

func str(k, v string) *commonpb.KeyValue {
	return &commonpb.KeyValue{Key: k, Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: v}}}
}
func num(k string, v int64) *commonpb.KeyValue {
	return &commonpb.KeyValue{Key: k, Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: v}}}
}

func id(n int, size int) []byte { b := make([]byte, size); b[size-1] = byte(n); return b }

func setup(t *testing.T) (*Server, *memSink, *assemble.Assembler, *assemble.Writer) {
	sum := sha256.Sum256([]byte(secret))
	retention := 7
	pid, ident, fp := "copilot-bot-17", "spn-42", "svc-recon"
	dir := directory.New("http://unused", token, slog.New(slog.NewTextHandler(io.Discard, nil)))
	dir.Set(directory.NewTenant(tenant, []directory.Agent{
		{AgentID: agent, Slug: "l1-resolver", Platform: "servicenow", SamplingRate: 0, ContentCapture: true, ContentRetentionDays: &retention,
			Keys: []directory.Key{{Prefix: "ak_abc12345", SHA256: hex.EncodeToString(sum[:])}}, Links: []directory.Link{{Platform: "copilot", PlatformAgentID: &pid}}},
		{AgentID: other, Slug: "recon", Platform: "azure", SamplingRate: 1, Links: []directory.Link{{IdentityID: &ident}, {Fingerprint: &fp}}},
	}, []directory.Model{{Name: "gpt-4.1", InputPer1K: 0.002, OutputPer1K: 0.008}}))
	sink := &memSink{rows: map[string][]map[string]any{}}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	w := assemble.NewWriter(sink, log)
	asm := assemble.New(dir, w, log)
	return New(dir, asm, w, mapper.New("onetrust", "onetrust.outcome.ref"), token, log), sink, asm, w
}

// A run: root agent span, an LLM call (legacy attribute names) and a tool call (new names).
func runRequest(trace int, rootAttrs []*commonpb.KeyValue, errored bool) *coltracepb.ExportTraceServiceRequest {
	now := uint64(time.Now().UnixNano())
	st := &tracepb.Status{}
	if errored {
		st = &tracepb.Status{Code: tracepb.Status_STATUS_CODE_ERROR, Message: "timeout"}
	}
	return &coltracepb.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{{
		Resource: &resourcepb.Resource{Attributes: []*commonpb.KeyValue{str("service.name", "svc-recon"), str("deployment.environment.name", "production")}},
		ScopeSpans: []*tracepb.ScopeSpans{{Spans: []*tracepb.Span{
			{TraceId: id(trace, 16), SpanId: id(1, 8), Name: "invoke_agent resolver", StartTimeUnixNano: now, EndTimeUnixNano: now + 2_000_000_000, Status: st,
				Attributes: append([]*commonpb.KeyValue{str("gen_ai.operation.name", "invoke_agent"), str("onetrust.outcome.ref", "INC0012345")}, rootAttrs...)},
			{TraceId: id(trace, 16), SpanId: id(2, 8), ParentSpanId: id(1, 8), Name: "chat gpt-4.1", StartTimeUnixNano: now + 1, EndTimeUnixNano: now + 900_000_000,
				Attributes: []*commonpb.KeyValue{str("gen_ai.operation.name", "chat"), str("gen_ai.system", "openai"), str("gen_ai.request.model", "gpt-4.1"),
					num("gen_ai.usage.prompt_tokens", 1000), num("gen_ai.usage.completion_tokens", 500), str("gen_ai.prompt", "user jane@example.com asked")}},
			{TraceId: id(trace, 16), SpanId: id(3, 8), ParentSpanId: id(2, 8), Name: "execute_tool kb.search", StartTimeUnixNano: now + 2, EndTimeUnixNano: now + 100_000_000,
				Attributes: []*commonpb.KeyValue{str("gen_ai.operation.name", "execute_tool"), str("gen_ai.tool.name", "kb.search")}},
		}}},
	}}}
}

func post(t *testing.T, h http.Handler, req *coltracepb.ExportTraceServiceRequest, headers map[string]string) int {
	b, _ := proto.Marshal(req)
	r := httptest.NewRequest("POST", "/v1/traces", bytes.NewReader(b))
	r.Header.Set("content-type", "application/x-protobuf")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w.Code
}

func flush(asm *assemble.Assembler, w *assemble.Writer) {
	asm.FlushAll()
	w.Flush(context.Background())
}

func TestAgentKeyRunAggregationCostAndContent(t *testing.T) {
	s, sink, asm, w := setup(t)
	if c := post(t, s.HTTP(), runRequest(1, nil, false), map[string]string{"x-agent-key": "ak_abc12345." + secret}); c != 200 {
		t.Fatalf("status %d", c)
	}
	flush(asm, w)
	runs := sink.rows["runs"]
	if len(runs) != 1 {
		t.Fatalf("runs = %d", len(runs))
	}
	r := runs[0]
	if r["agent_id"] != agent || r["attribution"] != "explicit" || r["input_tokens"] != uint64(1000) || r["output_tokens"] != uint64(500) ||
		r["tool_calls"] != 1 || r["llm_calls"] != 1 || r["max_depth"] != 3 || r["outcome_ref"] != "INC0012345" || r["provider"] != "openai" ||
		r["environment"] != "production" || r["duration_ms"] != uint64(2000) {
		t.Fatalf("run = %+v", r)
	}
	if c := r["cost"].(float64); c != 0.006 { // 1000 × 0.002/1k + 500 × 0.008/1k
		t.Fatalf("cost = %v", c)
	}
	if !strings.Contains(r["semconv_version"].(string), "legacy") && !strings.Contains(r["semconv_version"].(string), "mixed") {
		t.Fatalf("semconv = %v", r["semconv_version"])
	}
	// Sampling rate 0: spans dropped, run still counted.
	if len(sink.rows["spans"]) != 0 || r["sampled"] != 0 {
		t.Fatalf("spans kept at sampling 0: %d", len(sink.rows["spans"]))
	}
}

func TestErrorRunsKeepSpansWithRedactedContent(t *testing.T) {
	s, sink, asm, w := setup(t)
	post(t, s.HTTP(), runRequest(2, nil, true), map[string]string{"x-agent-key": "ak_abc12345." + secret})
	flush(asm, w)
	if sink.rows["runs"][0]["status"] != "error" || len(sink.rows["spans"]) != 3 {
		t.Fatalf("error run: %+v spans=%d", sink.rows["runs"][0], len(sink.rows["spans"]))
	}
	for _, sp := range sink.rows["spans"] {
		if sp["kind"] == "llm" {
			if sp["content_in"] != "user [EMAIL] asked" || sp["content_expires"] == nil {
				t.Fatalf("content = %q expires %v", sp["content_in"], sp["content_expires"])
			}
			if _, leaked := sp["attributes"].(map[string]string)["gen_ai.prompt"]; leaked {
				t.Fatal("prompt kept in attributes")
			}
		}
	}
}

func TestCollectorAttributionMethods(t *testing.T) {
	s, sink, asm, w := setup(t)
	hdr := map[string]string{"authorization": "Bearer " + token, "x-tenant-id": tenant}
	post(t, s.HTTP(), runRequest(3, []*commonpb.KeyValue{str("gen_ai.agent.id", "copilot-bot-17")}, false), hdr)
	post(t, s.HTTP(), runRequest(4, []*commonpb.KeyValue{str("onetrust.identity.id", "spn-42")}, false), hdr)
	post(t, s.HTTP(), runRequest(5, nil, false), hdr) // service.name fingerprint
	flush(asm, w)
	got := map[string]string{}
	for _, r := range sink.rows["runs"] {
		got[r["trace_id"].(string)[30:]] = r["attribution"].(string) + ":" + r["agent_id"].(string)[34:]
	}
	if got["03"] != "platform_id:a1" || got["04"] != "identity:a2" || got["05"] != "fingerprint:a2" {
		t.Fatalf("attribution = %v", got)
	}
}

func TestUnattributedBucket(t *testing.T) {
	s, sink, asm, w := setup(t)
	req := runRequest(6, nil, false)
	req.ResourceSpans[0].Resource.Attributes[0] = str("service.name", "mystery-svc")
	post(t, s.HTTP(), req, map[string]string{"authorization": "Bearer " + token, "x-tenant-id": tenant})
	flush(asm, w)
	if len(sink.rows["runs"]) != 0 || len(sink.rows["unattributed"]) != 3 || sink.rows["unattributed"][0]["service_name"] != "mystery-svc" {
		t.Fatalf("runs=%d unattributed=%v", len(sink.rows["runs"]), sink.rows["unattributed"])
	}
}

func TestRejectsUnknownCallers(t *testing.T) {
	s, _, _, _ := setup(t)
	if c := post(t, s.HTTP(), runRequest(7, nil, false), map[string]string{"x-agent-key": "ak_abc12345.wrong"}); c != 401 {
		t.Fatalf("bad key: %d", c)
	}
	if c := post(t, s.HTTP(), runRequest(7, nil, false), map[string]string{"authorization": "Bearer " + token, "x-tenant-id": "00000000-0000-4000-8000-00000000ffff"}); c != 401 {
		t.Fatalf("unknown tenant: %d", c)
	}
}

func TestJSONEncodingAndLateSpans(t *testing.T) {
	s, sink, asm, w := setup(t)
	body := `{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"svc-recon"}}]},"scopeSpans":[{"spans":[` +
		`{"traceId":"0000000000000000000000000000000a","spanId":"0000000000000001","name":"invoke_agent","startTimeUnixNano":"1700000000000000000","endTimeUnixNano":"1700000001000000000"}]}]}]}`
	r := httptest.NewRequest("POST", "/v1/traces", strings.NewReader(body))
	r.Header.Set("content-type", "application/json")
	r.Header.Set("authorization", "Bearer "+token)
	r.Header.Set("x-tenant-id", tenant)
	rec := httptest.NewRecorder()
	s.HTTP().ServeHTTP(rec, r)
	if rec.Code != 200 {
		t.Fatalf("json status %d %s", rec.Code, rec.Body.String())
	}
	asm.Now = func() time.Time { return time.Now().Add(time.Minute) }
	asm.Sweep(false)
	// A late child span must not create a second run.
	late := strings.Replace(body, `"spanId":"0000000000000001","name":"invoke_agent"`, `"spanId":"0000000000000002","parentSpanId":"0000000000000001","name":"chat"`, 1)
	r = httptest.NewRequest("POST", "/v1/traces", strings.NewReader(late))
	r.Header.Set("content-type", "application/json")
	r.Header.Set("authorization", "Bearer "+token)
	r.Header.Set("x-tenant-id", tenant)
	s.HTTP().ServeHTTP(httptest.NewRecorder(), r)
	flush(asm, w)
	if len(sink.rows["runs"]) != 1 || len(sink.rows["spans"]) != 2 {
		t.Fatalf("runs=%d spans=%d", len(sink.rows["runs"]), len(sink.rows["spans"]))
	}
}

// Multi-turn conversations: each turn (trace) is its own run; gen_ai.conversation.id and
// session.id group the turns into a session instead of collapsing them into one run.
func TestConversationTurnsAreSeparateRunsInOneSession(t *testing.T) {
	s, sink, asm, w := setup(t)
	key := map[string]string{"x-agent-key": "ak_abc12345." + secret}
	post(t, s.HTTP(), runRequest(11, []*commonpb.KeyValue{str("gen_ai.conversation.id", "conv-42"), str("user.id", "u-7")}, false), key)
	post(t, s.HTTP(), runRequest(12, []*commonpb.KeyValue{str("gen_ai.conversation.id", "conv-42")}, true), key)
	post(t, s.HTTP(), runRequest(13, []*commonpb.KeyValue{str("session.id", "other")}, false), key)
	post(t, s.HTTP(), runRequest(14, nil, false), key)
	flush(asm, w)
	runs := sink.rows["runs"]
	if len(runs) != 4 {
		t.Fatalf("runs = %d, want one per turn", len(runs))
	}
	ids, sess := map[string]bool{}, map[string]int{}
	for _, r := range runs {
		ids[r["run_id"].(string)] = true
		sess[r["session_id"].(string)]++
		if r["run_id"] == "conv-42" {
			t.Fatal("conversation id used as run id")
		}
		if r["session_id"] == "conv-42" && r["trace_id"] == hex.EncodeToString(id(11, 16)) && r["user_id"] != "u-7" {
			t.Fatalf("user id = %v", r["user_id"])
		}
	}
	if len(ids) != 4 || sess["conv-42"] != 2 || sess["other"] != 1 || sess[""] != 1 {
		t.Fatalf("run ids %v sessions %v", ids, sess)
	}
	// The error turn keeps its spans, each tagged with the session.
	n := 0
	for _, sp := range sink.rows["spans"] {
		if sp["trace_id"] == hex.EncodeToString(id(12, 16)) {
			n++
			if sp["session_id"] != "conv-42" {
				t.Fatalf("span session = %v", sp["session_id"])
			}
		}
	}
	if n != 3 {
		t.Fatalf("spans of error turn = %d", n)
	}
}

// An explicit run id still wins over the trace id.
func TestExplicitRunIDKept(t *testing.T) {
	s, sink, asm, w := setup(t)
	post(t, s.HTTP(), runRequest(15, []*commonpb.KeyValue{str("onetrust.run.id", "job-9"), str("gen_ai.conversation.id", "c1")}, false), map[string]string{"x-agent-key": "ak_abc12345." + secret})
	flush(asm, w)
	if r := sink.rows["runs"][0]; r["run_id"] != "job-9" || r["session_id"] != "c1" {
		t.Fatalf("run = %v session = %v", r["run_id"], r["session_id"])
	}
}
