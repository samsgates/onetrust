// Package server receives OTLP traces over HTTP (protobuf or JSON) and gRPC.
package server

import (
	"compress/gzip"
	"context"
	"crypto/subtle"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	coltracepb "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	"platform/ingest/internal/assemble"
	"platform/ingest/internal/directory"
	"platform/ingest/internal/mapper"
)

type Server struct {
	coltracepb.UnimplementedTraceServiceServer
	Dir        *directory.Directory
	Asm        *assemble.Assembler
	W          *assemble.Writer
	Mapper     *mapper.Mapper
	Token      string
	MaxBody    int64
	MaxPending int64
	Log        *slog.Logger
	Registry   *prometheus.Registry
	spans      *prometheus.CounterVec
	rejected   *prometheus.CounterVec
}

func New(dir *directory.Directory, asm *assemble.Assembler, w *assemble.Writer, m *mapper.Mapper, token string, log *slog.Logger) *Server {
	s := &Server{Dir: dir, Asm: asm, W: w, Mapper: m, Token: token, MaxBody: 32 << 20, MaxPending: 500_000, Log: log, Registry: prometheus.NewRegistry()}
	s.spans = prometheus.NewCounterVec(prometheus.CounterOpts{Name: "ingest_spans_total", Help: "Spans received by transport."}, []string{"transport"})
	s.rejected = prometheus.NewCounterVec(prometheus.CounterOpts{Name: "ingest_rejected_total", Help: "Export requests rejected by reason."}, []string{"reason"})
	s.Registry.MustRegister(s.spans, s.rejected, prometheus.NewGoCollector(),
		prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: "ingest_pending_rows", Help: "Rows waiting to be written."}, func() float64 { return float64(w.Pending()) }),
		prometheus.NewCounterFunc(prometheus.CounterOpts{Name: "ingest_rows_written_total", Help: "Rows written to ClickHouse."}, func() float64 { return float64(w.Written.Load()) }),
		prometheus.NewCounterFunc(prometheus.CounterOpts{Name: "ingest_rows_failed_total", Help: "Rows that failed to write."}, func() float64 { return float64(w.Failed.Load()) }))
	return s
}

var errAuth = errors.New("unauthenticated")

// principal resolves the caller: an agent key (tenant and agent fixed) or the internal
// service token plus x-tenant-id (a collector forwarding many agents).
func (s *Server) principal(get func(string) string) (string, *directory.Agent, error) {
	auth := get("authorization")
	key := get("x-agent-key")
	if key == "" && strings.HasPrefix(auth, "Bearer ak_") {
		key = strings.TrimPrefix(auth, "Bearer ")
	}
	if key != "" {
		t, a := s.Dir.AuthenticateKey(key)
		if a == nil {
			return "", nil, errAuth
		}
		return t.TenantID, a, nil
	}
	tok := strings.TrimPrefix(auth, "Bearer ")
	if tok != "" && subtle.ConstantTimeCompare([]byte(tok), []byte(s.Token)) == 1 {
		tenant := get("x-tenant-id")
		if tenant == "" || s.Dir.Tenant(tenant) == nil {
			return "", nil, errors.New("unknown tenant")
		}
		return tenant, nil, nil
	}
	return "", nil, errAuth
}

func (s *Server) accept(tenant string, agent *directory.Agent, req *coltracepb.ExportTraceServiceRequest, transport string) int {
	n := 0
	for _, rs := range req.ResourceSpans {
		spans := s.Mapper.Map(rs)
		n += len(spans)
		s.Asm.Add(tenant, agent, spans)
	}
	s.spans.WithLabelValues(transport).Add(float64(n))
	return n
}

// Export implements the OTLP gRPC trace service.
func (s *Server) Export(ctx context.Context, req *coltracepb.ExportTraceServiceRequest) (*coltracepb.ExportTraceServiceResponse, error) {
	md, _ := metadata.FromIncomingContext(ctx)
	get := func(k string) string {
		if v := md.Get(k); len(v) > 0 {
			return v[0]
		}
		return ""
	}
	tenant, agent, err := s.principal(get)
	if err != nil {
		s.rejected.WithLabelValues("auth").Inc()
		return nil, status.Error(codes.Unauthenticated, err.Error())
	}
	if s.W.Pending() > s.MaxPending {
		s.rejected.WithLabelValues("backpressure").Inc()
		return nil, status.Error(codes.ResourceExhausted, "ingest is catching up; retry with backoff")
	}
	s.accept(tenant, agent, req, "grpc")
	return &coltracepb.ExportTraceServiceResponse{}, nil
}

// HTTP returns the OTLP/HTTP handler plus health and metrics.
func (s *Server) HTTP() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(`{"status":"ok"}`)) })
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		if !s.Dir.Ready() {
			http.Error(w, `{"status":"directory not loaded"}`, 503)
			return
		}
		w.Write([]byte(`{"status":"ready"}`))
	})
	mux.Handle("GET /metrics", promhttp.HandlerFor(s.Registry, promhttp.HandlerOpts{}))
	mux.HandleFunc("POST /v1/traces", s.traces)
	return mux
}

func (s *Server) traces(w http.ResponseWriter, r *http.Request) {
	tenant, agent, err := s.principal(r.Header.Get)
	if err != nil {
		s.rejected.WithLabelValues("auth").Inc()
		http.Error(w, err.Error(), http.StatusUnauthorized)
		return
	}
	if s.W.Pending() > s.MaxPending {
		s.rejected.WithLabelValues("backpressure").Inc()
		w.Header().Set("retry-after", "5")
		http.Error(w, "ingest is catching up", http.StatusServiceUnavailable)
		return
	}
	var body io.Reader = http.MaxBytesReader(w, r.Body, s.MaxBody)
	if strings.EqualFold(r.Header.Get("content-encoding"), "gzip") {
		gz, err := gzip.NewReader(body)
		if err != nil {
			http.Error(w, "invalid gzip body", http.StatusBadRequest)
			return
		}
		defer gz.Close()
		body = io.LimitReader(gz, s.MaxBody*4)
	}
	raw, err := io.ReadAll(body)
	if err != nil {
		http.Error(w, "body too large or unreadable", http.StatusRequestEntityTooLarge)
		return
	}
	req := &coltracepb.ExportTraceServiceRequest{}
	isJSON := strings.HasPrefix(r.Header.Get("content-type"), "application/json")
	if isJSON {
		err = protojson.UnmarshalOptions{DiscardUnknown: true}.Unmarshal(raw, req)
	} else {
		err = proto.Unmarshal(raw, req)
	}
	if err != nil {
		s.rejected.WithLabelValues("decode").Inc()
		http.Error(w, "invalid OTLP payload: "+err.Error(), http.StatusBadRequest)
		return
	}
	s.accept(tenant, agent, req, "http")
	resp := &coltracepb.ExportTraceServiceResponse{}
	if isJSON {
		b, _ := protojson.Marshal(resp)
		w.Header().Set("content-type", "application/json")
		w.Write(b)
		return
	}
	b, _ := proto.Marshal(resp)
	w.Header().Set("content-type", "application/x-protobuf")
	w.Write(b)
}
