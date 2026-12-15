// Package mapper converts OTLP spans to the internal span model. The OpenTelemetry GenAI
// semantic conventions are still marked Development, so attribute names have changed
// between releases. The mapper is versioned and accepts old and new names together
// (FR-TEL-01): for each internal field it tries the names newest first.
package mapper

import (
	"encoding/hex"
	"hash/fnv"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	resourcepb "go.opentelemetry.io/proto/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"

	"platform/ingest/internal/redact"
)

// Version identifies this mapping table; it is stored on every run.
const Version = "genai-map-5"

// Names is the attribute lookup table. The prefix "{brand}" is replaced with the brand slug.
var Names = map[string][]string{
	"operation":     {"gen_ai.operation.name"},
	"provider":      {"gen_ai.provider.name", "gen_ai.system"},
	"model":         {"gen_ai.response.model", "gen_ai.request.model", "llm.model_name"},
	"input_tokens":  {"gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens", "llm.token_count.prompt"},
	"output_tokens": {"gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens", "llm.token_count.completion"},
	"agent_id":      {"{brand}.agent.id", "gen_ai.agent.id", "agent.id"},
	"agent_name":    {"gen_ai.agent.name", "agent.name"},
	// Multi-agent systems: the agent that delegated work to this span's agent (when the span says so).
	"parent_agent_id": {"{brand}.agent.parent.id", "agent.parent.id"},
	"tool":            {"gen_ai.tool.name", "tool.name"},
	"content_in":      {"gen_ai.input.messages", "gen_ai.prompt", "llm.input_messages", "input.value"},
	"content_out":     {"gen_ai.output.messages", "gen_ai.completion", "llm.output_messages", "output.value"},
	"environment":     {"deployment.environment.name", "deployment.environment"},
	"service":         {"service.name"},
	"platform":        {"{brand}.platform", "cloud.platform"},
	"identity":        {"{brand}.identity.id", "microsoft.agent.identity_id", "aws.iam.role.arn", "gcp.service_account"},
	"endpoint":        {"server.address", "url.full", "http.url"},
	"experiment":      {"{brand}.experiment.key"},
	"variant":         {"{brand}.experiment.variant"},
	"quality":         {"{brand}.quality.score", "gen_ai.evaluation.score.value", "gen_ai.evaluation.score"},
	"hitl":            {"{brand}.hitl"},
	// A run is one unit of work (one trace by default). A session groups the runs of one
	// multi-turn conversation, so each turn stays a separate run with its own spans.
	"run_id":     {"{brand}.run.id"},
	"session_id": {"{brand}.session.id", "session.id", "gen_ai.conversation.id"},
	"user_id":    {"{brand}.user.id", "user.id", "enduser.id"},
}

// legacy names, used to report which convention generation a span used.
var legacy = map[string]bool{"gen_ai.system": true, "gen_ai.usage.prompt_tokens": true, "gen_ai.usage.completion_tokens": true, "gen_ai.prompt": true, "gen_ai.completion": true}

type Span struct {
	TraceID, SpanID, ParentSpanID string
	Name, Kind, Operation         string
	StartNano, EndNano            uint64
	Status, StatusMessage         string
	Provider, Model, Tool         string
	InputTokens, OutputTokens     uint64
	AgentRef, AgentName           string
	ContentIn, ContentOut         string
	OutcomeRef                    string
	Experiment, Variant           string
	Quality                       *float64
	HITL                          bool
	Environment, Service          string
	Platform, Identity, Endpoint  string
	RunRef                        string
	SessionRef, UserRef           string
	Semconv                       string
	// Multi-agent attribution: OwnAgentRef is an agent id set on the span itself (not inherited
	// from the resource), ParentAgentRef the delegating agent when the span names it, and
	// ResourceKey identifies the process (resource) that exported the span.
	OwnAgentRef, ParentAgentRef string
	ResourceKey                 string
	Attributes                  map[string]string
}

type Mapper struct {
	Brand      string // brand slug, e.g. "onetrust"
	OutcomeRef string // brand outcome reference attribute
	names      map[string][]string
}

func New(brandSlug, outcomeRefAttr string) *Mapper {
	m := &Mapper{Brand: brandSlug, OutcomeRef: outcomeRefAttr, names: map[string][]string{}}
	for k, list := range Names {
		for _, n := range list {
			m.names[k] = append(m.names[k], strings.ReplaceAll(n, "{brand}", brandSlug))
		}
	}
	m.names["outcome_ref"] = []string{outcomeRefAttr, "outcome.ref"}
	return m
}

func value(v *commonpb.AnyValue) string {
	return valueDepth(v, 0)
}

func valueDepth(v *commonpb.AnyValue, depth int) string {
	if v == nil || depth > 16 {
		return ""
	}
	switch x := v.Value.(type) {
	case *commonpb.AnyValue_StringValue:
		return x.StringValue
	case *commonpb.AnyValue_IntValue:
		return strconv.FormatInt(x.IntValue, 10)
	case *commonpb.AnyValue_DoubleValue:
		return strconv.FormatFloat(x.DoubleValue, 'f', -1, 64)
	case *commonpb.AnyValue_BoolValue:
		return strconv.FormatBool(x.BoolValue)
	case *commonpb.AnyValue_ArrayValue:
		vals := x.ArrayValue.GetValues()
		parts := make([]string, 0, len(vals))
		for _, e := range vals {
			parts = append(parts, valueDepth(e, depth+1))
		}
		return "[" + strings.Join(parts, ",") + "]"
	case *commonpb.AnyValue_KvlistValue:
		vals := x.KvlistValue.GetValues()
		parts := make([]string, 0, len(vals))
		for _, kv := range vals {
			if kv == nil {
				continue
			}
			parts = append(parts, strconv.Quote(kv.Key)+":"+strconv.Quote(valueDepth(kv.Value, depth+1)))
		}
		return "{" + strings.Join(parts, ",") + "}"
	case *commonpb.AnyValue_BytesValue:
		return hex.EncodeToString(x.BytesValue)
	}
	return ""
}

func attrs(kvs []*commonpb.KeyValue, into map[string]string) {
	for _, kv := range kvs {
		if kv == nil {
			continue
		}
		into[kv.Key] = value(kv.Value)
	}
}

func (m *Mapper) first(a map[string]string, field string) (string, string) {
	for _, n := range m.names[field] {
		if v, ok := a[n]; ok && v != "" {
			return v, n
		}
	}
	return "", ""
}

func kindOf(op, name string, s *tracepb.Span) string {
	switch op {
	case "chat", "text_completion", "generate_content", "embeddings", "completion":
		return "llm"
	case "execute_tool":
		return "tool"
	case "invoke_agent", "create_agent":
		return "agent"
	}
	ln := strings.ToLower(name)
	switch {
	case strings.Contains(ln, "guardrail"):
		return "guardrail"
	case strings.Contains(ln, "retriev") || strings.Contains(ln, "vector"):
		return "retrieval"
	case strings.HasPrefix(ln, "execute_tool") || strings.HasPrefix(ln, "tool"):
		return "tool"
	case strings.HasPrefix(ln, "chat") || strings.HasPrefix(ln, "llm"):
		return "llm"
	case strings.HasPrefix(ln, "invoke_agent") || strings.HasPrefix(ln, "agent"):
		return "agent"
	}
	return "other"
}

// Map flattens a ResourceSpans message into internal spans.
func (m *Mapper) Map(rs *tracepb.ResourceSpans) []Span {
	res := map[string]string{}
	var r *resourcepb.Resource = rs.GetResource()
	if r != nil {
		attrs(r.Attributes, res)
	}
	rk := resourceKey(res)
	var out []Span
	for _, ss := range rs.GetScopeSpans() {
		schema := ss.GetSchemaUrl()
		if schema == "" {
			schema = rs.GetSchemaUrl()
		}
		for _, sp := range ss.GetSpans() {
			if sp == nil || len(sp.TraceId) == 0 || allZero(sp.TraceId) {
				continue
			}
			a := make(map[string]string, len(res)+len(sp.Attributes))
			for k, v := range res {
				a[k] = v
			}
			attrs(sp.Attributes, a)
			s := m.span(sp, a, schema)
			s.ResourceKey = rk
			if len(sp.Attributes) > 0 {
				own := make(map[string]string, len(sp.Attributes))
				attrs(sp.Attributes, own)
				s.OwnAgentRef, _ = m.first(own, "agent_id")
			}
			out = append(out, s)
		}
	}
	return out
}

// resourceKey is a stable fingerprint of the exporting process's resource attributes.
func resourceKey(res map[string]string) string {
	keys := make([]string, 0, len(res))
	for k := range res {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	h := fnv.New64a()
	for _, k := range keys {
		_, _ = h.Write([]byte(k))
		_, _ = h.Write([]byte{0})
		_, _ = h.Write([]byte(res[k]))
		_, _ = h.Write([]byte{0})
	}
	return strconv.FormatUint(h.Sum64(), 36)
}

func allZero(b []byte) bool {
	for _, c := range b {
		if c != 0 {
			return false
		}
	}
	return true
}

func truncateUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	i := maxBytes
	for i > 0 && !utf8.RuneStart(s[i]) {
		i--
	}
	return s[:i]
}

func (m *Mapper) span(sp *tracepb.Span, a map[string]string, schema string) Span {
	s := Span{TraceID: hex.EncodeToString(sp.TraceId), SpanID: hex.EncodeToString(sp.SpanId), Name: sp.Name,
		StartNano: sp.StartTimeUnixNano, EndNano: sp.EndTimeUnixNano, Attributes: map[string]string{}}
	if len(sp.ParentSpanId) > 0 && !allZero(sp.ParentSpanId) {
		s.ParentSpanID = hex.EncodeToString(sp.ParentSpanId)
	}
	s.Status = "ok"
	if sp.Status != nil && sp.Status.Code == tracepb.Status_STATUS_CODE_ERROR {
		s.Status, s.StatusMessage = "error", sp.Status.Message
	}
	if et := a["error.type"]; et != "" && s.Status != "error" {
		s.Status, s.StatusMessage = "error", et
	}
	usedLegacy, usedNew := false, false
	get := func(f string) string {
		v, n := m.first(a, f)
		if n != "" {
			if legacy[n] {
				usedLegacy = true
			} else if strings.HasPrefix(n, "gen_ai.") {
				usedNew = true
			}
		}
		return v
	}
	s.Operation = get("operation")
	s.Provider = get("provider")
	s.Model = get("model")
	s.InputTokens, _ = strconv.ParseUint(get("input_tokens"), 10, 64)
	s.OutputTokens, _ = strconv.ParseUint(get("output_tokens"), 10, 64)
	s.AgentRef = get("agent_id")
	s.AgentName = get("agent_name")
	s.ParentAgentRef = get("parent_agent_id")
	s.Tool = get("tool")
	s.ContentIn = get("content_in")
	s.ContentOut = get("content_out")
	s.OutcomeRef = get("outcome_ref")
	s.Environment = get("environment")
	s.Service = get("service")
	s.Platform = get("platform")
	s.Identity = get("identity")
	s.Endpoint = get("endpoint")
	s.Experiment = get("experiment")
	s.Variant = get("variant")
	s.RunRef = get("run_id")
	s.SessionRef = truncateUTF8(get("session_id"), 256)
	s.UserRef = truncateUTF8(get("user_id"), 256)
	if q := get("quality"); q != "" {
		if f, err := strconv.ParseFloat(q, 64); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) && math.Abs(f) <= math.MaxFloat32 {
			s.Quality = &f
		}
	}
	s.HITL = get("hitl") == "true"
	s.Kind = kindOf(s.Operation, sp.Name, sp)
	switch {
	case schema != "":
		s.Semconv = schema[strings.LastIndex(schema, "/")+1:]
	case usedLegacy && usedNew:
		s.Semconv = "mixed"
	case usedLegacy:
		s.Semconv = "legacy"
	case usedNew:
		s.Semconv = "current"
	default:
		s.Semconv = "none"
	}
	// Keep non-content attributes for drill-down; content goes only to the content columns.
	// Secrets are always redacted from retained attributes before UTF-8-safe truncation.
	for k, v := range a {
		if isContent(k) {
			continue
		}
		if len(v) > 16384 {
			v = truncateUTF8(v, 16384)
		}
		v = redact.RedactSecrets(v)
		s.Attributes[k] = truncateUTF8(v, 2048)
	}
	return s
}

func isContent(k string) bool {
	for _, n := range append(append([]string{}, Names["content_in"]...), Names["content_out"]...) {
		if k == n {
			return true
		}
	}
	for _, p := range []string{
		"gen_ai.prompt.", "gen_ai.completion.",
		"gen_ai.input.", "gen_ai.output.",
		"gen_ai.system_instructions", "gen_ai.tool.call.", "gen_ai.content.",
		"llm.input_messages.", "llm.output_messages.",
		"input.value.", "output.value.",
	} {
		if strings.HasPrefix(k, p) {
			return true
		}
	}
	return false
}
