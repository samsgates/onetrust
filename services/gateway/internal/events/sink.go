// Package events writes guardrail decision events to ClickHouse asynchronously. The request
// path only enqueues; a full queue drops events and counts them rather than adding latency.
package events

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"sync/atomic"
	"time"
)

// Row matches telemetry.guardrail_events.
type Row struct {
	TenantID       string `json:"tenant_id"`
	TS             string `json:"ts"`
	DecisionID     string `json:"decision_id"`
	AgentID        string `json:"agent_id"`
	AgentSlug      string `json:"agent_slug"`
	Phase          string `json:"phase"`
	Decision       string `json:"decision"`
	Policy         string `json:"policy"`
	RuleDecision   string `json:"rule_decision"`
	RuleID         string `json:"rule_id"`
	Reason         string `json:"reason"`
	Detector       string `json:"detector"`
	Mode           string `json:"mode"`
	LatencyUS      uint32 `json:"latency_us"`
	FGAChecked     uint8  `json:"fga_checked"`
	Model          string `json:"model"`
	Tool           string `json:"tool"`
	BundleRevision uint64 `json:"bundle_revision"`
	TraceID        string `json:"trace_id"`
	InputJSON      string `json:"input_json"`
	// Multi-agent systems.
	ParentAgentID   string `json:"parent_agent_id"`
	TargetAgentID   string `json:"target_agent_id"`
	DelegationDepth uint8  `json:"delegation_depth"`
}

type Sink struct {
	url, user, password, database string
	http                          *http.Client
	q                             chan Row
	log                           *slog.Logger
	Dropped                       atomic.Int64
	Written                       atomic.Int64
	Failed                        atomic.Int64
}

func NewSink(chURL, user, password, database string, log *slog.Logger) *Sink {
	return &Sink{url: chURL, user: user, password: password, database: database, http: &http.Client{Timeout: 10 * time.Second}, q: make(chan Row, 100_000), log: log}
}

func (s *Sink) Enabled() bool { return s.url != "" }

// Add enqueues rows without blocking.
func (s *Sink) Add(rows ...Row) {
	if !s.Enabled() {
		return
	}
	for _, r := range rows {
		select {
		case s.q <- r:
		default:
			s.Dropped.Add(1)
		}
	}
}

// Run flushes every second or every 5,000 rows until ctx ends, then drains.
func (s *Sink) Run(ctx context.Context) {
	if !s.Enabled() {
		<-ctx.Done()
		return
	}
	buf := make([]Row, 0, 5000)
	t := time.NewTicker(time.Second)
	defer t.Stop()
	flush := func() {
		if len(buf) == 0 {
			return
		}
		if err := s.insert(context.Background(), buf); err != nil {
			s.Failed.Add(int64(len(buf)))
			s.log.Error("guardrail event insert failed", "rows", len(buf), "error", err)
		} else {
			s.Written.Add(int64(len(buf)))
		}
		buf = buf[:0]
	}
	for {
		select {
		case r := <-s.q:
			buf = append(buf, r)
			if len(buf) >= 5000 {
				flush()
			}
		case <-t.C:
			flush()
		case <-ctx.Done():
			for {
				select {
				case r := <-s.q:
					buf = append(buf, r)
				default:
					flush()
					return
				}
			}
		}
	}
}

func (s *Sink) insert(ctx context.Context, rows []Row) error {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	for _, r := range rows {
		if err := enc.Encode(r); err != nil {
			return err
		}
	}
	q := url.Values{}
	q.Set("query", fmt.Sprintf("INSERT INTO %s.guardrail_events FORMAT JSONEachRow", s.database))
	q.Set("date_time_input_format", "best_effort")
	q.Set("async_insert", "1")
	q.Set("wait_for_async_insert", "1")
	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.url+"/?"+q.Encode(), bytes.NewReader(b.Bytes()))
		if err != nil {
			return err
		}
		req.SetBasicAuth(s.user, s.password)
		res, err := s.http.Do(req)
		if err == nil {
			body, _ := io.ReadAll(io.LimitReader(res.Body, 2000))
			res.Body.Close()
			if res.StatusCode == http.StatusOK {
				return nil
			}
			lastErr = fmt.Errorf("clickhouse %d: %s", res.StatusCode, body)
			if res.StatusCode < 500 {
				return lastErr
			}
		} else {
			lastErr = err
		}
		time.Sleep(time.Duration(attempt+1) * 500 * time.Millisecond)
	}
	return lastErr
}
