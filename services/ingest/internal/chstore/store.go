// Package chstore writes telemetry to ClickHouse over its HTTP interface and applies the
// schema at start-up.
package chstore

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

var validIdent = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

//go:embed schema.sql
var Schema string

type Store struct {
	URL, User, Password, Database string
	HTTP                          *http.Client
}

func New(u, user, pw, db string) *Store {
	if !validIdent.MatchString(db) {
		db = "telemetry"
	}
	return &Store{URL: strings.TrimRight(u, "/"), User: user, Password: pw, Database: db, HTTP: &http.Client{Timeout: 30 * time.Second}}
}

func (s *Store) exec(ctx context.Context, query string, body io.Reader, settings map[string]string) error {
	q := url.Values{}
	q.Set("query", query)
	for k, v := range settings {
		q.Set(k, v)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.URL+"/?"+q.Encode(), body)
	if err != nil {
		return err
	}
	req.SetBasicAuth(s.User, s.Password)
	res, err := s.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(res.Body, 2000))
		return fmt.Errorf("clickhouse %d: %s", res.StatusCode, msg)
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
	return nil
}

// Migrate applies the idempotent schema statement by statement, honoring s.Database.
func (s *Store) Migrate(ctx context.Context) error {
	if !validIdent.MatchString(s.Database) {
		return fmt.Errorf("invalid clickhouse database name %q", s.Database)
	}
	schema := Schema
	if s.Database != "telemetry" {
		schema = strings.ReplaceAll(schema, "DATABASE IF NOT EXISTS telemetry", "DATABASE IF NOT EXISTS "+s.Database)
		schema = strings.ReplaceAll(schema, "telemetry.", s.Database+".")
	}
	for _, stmt := range Statements(schema) {
		if err := s.exec(ctx, stmt, nil, nil); err != nil {
			return fmt.Errorf("schema: %w (statement: %.80s)", err, stmt)
		}
	}
	return nil
}

// Statements splits SQL on semicolons that end a line, dropping comment-only chunks.
func Statements(sql string) []string {
	var out []string
	var cur strings.Builder
	for _, line := range strings.Split(sql, "\n") {
		t := strings.TrimSpace(line)
		if strings.HasPrefix(t, "--") || t == "" {
			continue
		}
		cur.WriteString(line)
		cur.WriteString("\n")
		if strings.HasSuffix(t, ";") {
			stmt := strings.TrimSuffix(strings.TrimSpace(cur.String()), ";")
			out = append(out, stmt)
			cur.Reset()
		}
	}
	if s := strings.TrimSpace(cur.String()); s != "" {
		out = append(out, s)
	}
	return out
}

// Insert writes rows as JSONEachRow with retries on server errors.
func (s *Store) Insert(ctx context.Context, table string, rows []any) error {
	if len(rows) == 0 {
		return nil
	}
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	for _, r := range rows {
		if err := enc.Encode(r); err != nil {
			return err
		}
	}
	if !validIdent.MatchString(s.Database) || !validIdent.MatchString(table) {
		return fmt.Errorf("invalid clickhouse identifier %q.%q", s.Database, table)
	}
	settings := map[string]string{"date_time_input_format": "best_effort", "input_format_skip_unknown_fields": "1"}
	var err error
	for attempt := 0; attempt < 4; attempt++ {
		err = s.exec(ctx, fmt.Sprintf("INSERT INTO %s.%s FORMAT JSONEachRow", s.Database, table), bytes.NewReader(b.Bytes()), settings)
		if err == nil {
			return nil
		}
		// Retry on 5xx, 429, 408 and network errors; fail fast on other 4xx client errors.
		msg := err.Error()
		if strings.Contains(msg, "clickhouse 4") && !strings.Contains(msg, "clickhouse 429") && !strings.Contains(msg, "clickhouse 408") {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Duration(1<<attempt) * 500 * time.Millisecond):
		}
	}
	return err
}
