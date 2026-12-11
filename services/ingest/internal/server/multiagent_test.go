package server

import (
	"crypto/sha256"
	"encoding/hex"
	"io"
	"log/slog"
	"testing"
	"time"

	coltracepb "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	resourcepb "go.opentelemetry.io/proto/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"

	"platform/ingest/internal/assemble"
	"platform/ingest/internal/directory"
	"platform/ingest/internal/mapper"
)

const (
	orch     = "00000000-0000-4000-8000-0000000000b1"
	research = "00000000-0000-4000-8000-0000000000b2"
	writer   = "00000000-0000-4000-8000-0000000000b3"
	checker  = "00000000-0000-4000-8000-0000000000b4"
	stranger = "00000000-0000-4000-8000-0000000000b5"
	orchKey  = "ak_orch0001"
	wrKey    = "ak_writ0001"
)

// Orchestrator → research and writer; writer → checker (nested team). stranger is unrelated.
func setupTeam(t *testing.T) (*Server, *memSink, *assemble.Assembler, *assemble.Writer) {
	sum := sha256.Sum256([]byte(secret))
	h := hex.EncodeToString(sum[:])
	dir := directory.New("http://unused", token, slog.New(slog.NewTextHandler(io.Discard, nil)))
	dir.Set(directory.NewTenant(tenant, []directory.Agent{
		{AgentID: orch, Slug: "research-orchestrator", SamplingRate: 1, Members: []string{research, writer}, Keys: []directory.Key{{Prefix: orchKey, SHA256: h}}},
		{AgentID: research, Slug: "web-researcher", SamplingRate: 1},
		{AgentID: writer, Slug: "report-writer", SamplingRate: 1, Members: []string{checker}, Keys: []directory.Key{{Prefix: wrKey, SHA256: h}}},
		{AgentID: checker, Slug: "fact-checker", SamplingRate: 1},
		{AgentID: stranger, Slug: "stranger", SamplingRate: 1},
	}, []directory.Model{{Name: "gpt-4.1", InputPer1K: 0.002, OutputPer1K: 0.008}}))
	sink := &memSink{rows: map[string][]map[string]any{}}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	w := assemble.NewWriter(sink, log)
	asm := assemble.New(dir, w, log)
	return New(dir, asm, w, mapper.New("onetrust", "onetrust.outcome.ref"), token, log), sink, asm, w
}

type sp struct {
	id, parent  int
	name, agent string
	in, out     int64
}

func teamRequest(trace int, resource []*commonpb.KeyValue, spans []sp) *coltracepb.ExportTraceServiceRequest {
	now := uint64(time.Now().UnixNano())
	var out []*tracepb.Span
	for i, s := range spans {
		attrs := []*commonpb.KeyValue{}
		switch s.name {
		case "chat":
			attrs = append(attrs, str("gen_ai.operation.name", "chat"), str("gen_ai.request.model", "gpt-4.1"), num("gen_ai.usage.input_tokens", s.in), num("gen_ai.usage.output_tokens", s.out))
		case "invoke_agent":
			attrs = append(attrs, str("gen_ai.operation.name", "invoke_agent"))
		case "tool":
			attrs = append(attrs, str("gen_ai.operation.name", "execute_tool"), str("gen_ai.tool.name", "web.search"))
		}
		if s.agent != "" {
			attrs = append(attrs, str("gen_ai.agent.id", s.agent))
		}
		x := &tracepb.Span{TraceId: id(trace, 16), SpanId: id(s.id, 8), Name: s.name, StartTimeUnixNano: now + uint64(i), EndTimeUnixNano: now + uint64(i) + 1_000_000_000, Attributes: attrs}
		if s.parent > 0 {
			x.ParentSpanId = id(s.parent, 8)
		}
		out = append(out, x)
	}
	return &coltracepb.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{{
		Resource: &resourcepb.Resource{Attributes: resource}, ScopeSpans: []*tracepb.ScopeSpans{{Spans: out}},
	}}}
}

func runsBy(rows []map[string]any) map[string]map[string]any {
	out := map[string]map[string]any{}
	for _, r := range rows {
		out[r["agent_id"].(string)] = r
	}
	return out
}

// One process runs the orchestrator and its sub-agents (an in-process harness): each
// invoke_agent span names its sub-agent and the spans below it belong to that sub-agent.
func TestSubAgentSpansGetTheirOwnRuns(t *testing.T) {
	s, sink, asm, w := setupTeam(t)
	req := teamRequest(1, []*commonpb.KeyValue{str("service.name", "research-harness"), str("onetrust.agent.id", "research-orchestrator")}, []sp{
		{id: 1, name: "invoke_agent", agent: "research-orchestrator"},
		{id: 2, parent: 1, name: "chat", in: 1000, out: 500}, // orchestrator planning: 0.006
		{id: 3, parent: 1, name: "invoke_agent", agent: "web-researcher"},
		{id: 4, parent: 3, name: "chat", in: 2000, out: 1000}, // researcher: 0.012
		{id: 5, parent: 3, name: "tool"},
		{id: 6, parent: 1, name: "invoke_agent", agent: "report-writer"},
		{id: 7, parent: 6, name: "chat", in: 500, out: 500}, // writer: 0.005
		{id: 8, parent: 6, name: "invoke_agent", agent: "fact-checker"},
		{id: 9, parent: 8, name: "chat", in: 100, out: 100}, // checker: 0.001
	})
	if c := post(t, s.HTTP(), req, map[string]string{"x-agent-key": orchKey + "." + secret}); c != 200 {
		t.Fatalf("status %d", c)
	}
	flush(asm, w)
	runs := runsBy(sink.rows["runs"])
	if len(sink.rows["runs"]) != 4 {
		t.Fatalf("runs = %d: %+v", len(sink.rows["runs"]), sink.rows["runs"])
	}
	root := runs[orch]
	if root["cost"].(float64) != 0.006 || root["llm_calls"] != 1 || root["input_tokens"] != uint64(1000) || root["parent_agent_id"] != "" ||
		root["delegated_cost"].(float64) != 0.018 || root["sub_agent_runs"] != 3 || root["root_agent_id"] != orch || root["duration_ms"] == uint64(0) {
		t.Fatalf("root run = %+v", root)
	}
	want := map[string][3]any{research: {orch, 1, 0.012}, writer: {orch, 1, 0.005}, checker: {writer, 2, 0.001}}
	for ag, x := range want {
		r := runs[ag]
		if r == nil || r["parent_agent_id"] != x[0] || r["delegation_depth"] != x[1] || r["cost"].(float64) != x[2].(float64) || r["root_agent_id"] != orch ||
			r["root_run_id"] != root["run_id"] || r["attribution"] != "delegated" {
			t.Fatalf("sub-run %s = %+v", ag, r)
		}
	}
	if runs[research]["tool_calls"] != 1 || runs[research]["run_id"] != root["run_id"].(string)+"/research-orchestrator>web-researcher" {
		t.Fatalf("researcher run = %+v", runs[research])
	}
	// Spans are written under the agent and run that produced them.
	for _, row := range sink.rows["spans"] {
		if row["span_id"] == hex.EncodeToString(id(9, 8)) && (row["agent_id"] != checker || row["run_id"] != runs[checker]["run_id"]) {
			t.Fatalf("checker span = %+v", row)
		}
		if row["span_id"] == hex.EncodeToString(id(2, 8)) && row["agent_id"] != orch {
			t.Fatalf("orchestrator span = %+v", row)
		}
	}
}

// An agent key cannot book spans to an agent it does not delegate to.
func TestKeyCannotAttributeToUnrelatedAgents(t *testing.T) {
	s, sink, asm, w := setupTeam(t)
	req := teamRequest(2, []*commonpb.KeyValue{str("service.name", "research-harness")}, []sp{
		{id: 1, name: "invoke_agent"},
		{id: 2, parent: 1, name: "invoke_agent", agent: "stranger"},
		{id: 3, parent: 2, name: "chat", in: 1000, out: 0},
	})
	post(t, s.HTTP(), req, map[string]string{"x-agent-key": orchKey + "." + secret})
	flush(asm, w)
	if len(sink.rows["runs"]) != 1 || sink.rows["runs"][0]["agent_id"] != orch || sink.rows["runs"][0]["cost"].(float64) != 0.002 {
		t.Fatalf("runs = %+v", sink.rows["runs"])
	}
}

// A sub-agent running as its own service continues the orchestrator's trace and exports with
// its own key: its spans become a sub-run of the orchestrator's run.
func TestDistributedSubAgentJoinsTheTrace(t *testing.T) {
	s, sink, asm, w := setupTeam(t)
	post(t, s.HTTP(), teamRequest(3, []*commonpb.KeyValue{str("service.name", "orchestrator-svc")}, []sp{
		{id: 1, name: "invoke_agent"},
		{id: 2, parent: 1, name: "chat", in: 1000, out: 0},
		{id: 3, parent: 1, name: "tool"}, // HTTP call to the writer service
	}), map[string]string{"x-agent-key": orchKey + "." + secret})
	post(t, s.HTTP(), teamRequest(3, []*commonpb.KeyValue{str("service.name", "writer-svc")}, []sp{
		{id: 10, parent: 3, name: "invoke_agent"},
		{id: 11, parent: 10, name: "chat", in: 0, out: 1000},
	}), map[string]string{"x-agent-key": wrKey + "." + secret})
	flush(asm, w)
	runs := runsBy(sink.rows["runs"])
	if len(runs) != 2 || runs[orch]["cost"].(float64) != 0.002 || runs[writer]["cost"].(float64) != 0.008 || runs[writer]["parent_agent_id"] != orch ||
		runs[orch]["delegated_cost"].(float64) != 0.008 {
		t.Fatalf("runs = %+v", sink.rows["runs"])
	}
}

// Without sub-agents a trace still produces exactly one run with no delegation fields set.
func TestSingleAgentTraceUnchanged(t *testing.T) {
	s, sink, asm, w := setupTeam(t)
	post(t, s.HTTP(), teamRequest(4, []*commonpb.KeyValue{str("service.name", "x")}, []sp{
		{id: 1, name: "invoke_agent", agent: "web-researcher"},
		{id: 2, parent: 1, name: "chat", in: 1000, out: 1000},
	}), map[string]string{"authorization": "Bearer " + token, "x-tenant-id": tenant})
	flush(asm, w)
	if len(sink.rows["runs"]) != 1 {
		t.Fatalf("runs = %d", len(sink.rows["runs"]))
	}
	r := sink.rows["runs"][0]
	if r["agent_id"] != research || r["parent_agent_id"] != "" || r["sub_agent_runs"] != 0 || r["cost"].(float64) != 0.01 {
		t.Fatalf("run = %+v", r)
	}
}
