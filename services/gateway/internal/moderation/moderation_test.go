package moderation

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestClientParsesOpenAIModerationFormat(t *testing.T) {
	var got request
	var auth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth = r.Header.Get("authorization")
		_ = json.NewDecoder(r.Body).Decode(&got)
		_ = json.NewEncoder(w).Encode(map[string]any{"results": []any{
			map[string]any{"flagged": false, "categories": map[string]bool{"violence": false}, "category_scores": map[string]float64{"violence": 0.01}},
			map[string]any{"flagged": true, "categories": map[string]bool{"violence": true, "hate": false}, "category_scores": map[string]float64{"violence": 0.97}},
		}})
	}))
	defer srv.Close()
	c := &Client{URL: srv.URL, Model: "omni-moderation-latest", APIKey: "k", MaxChars: 5}
	v, err := c.Moderate(context.Background(), []string{"first", "", "second-longer"})
	if err != nil {
		t.Fatal(err)
	}
	if !v.Flagged || len(v.Categories) != 1 || v.Categories[0] != "violence" || v.Scores["violence"] != 0.97 {
		t.Fatalf("verdict %+v", v)
	}
	if auth != "Bearer k" || got.Model != "omni-moderation-latest" || len(got.Input) != 2 || got.Input[1] != "onger" {
		t.Fatalf("request %+v auth %q", got, auth)
	}
}

func TestClientErrors(t *testing.T) {
	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(500) }))
	defer bad.Close()
	if _, err := (&Client{URL: bad.URL}).Moderate(context.Background(), []string{"x"}); err == nil {
		t.Fatal("500 not reported")
	}
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { time.Sleep(200 * time.Millisecond) }))
	defer slow.Close()
	if _, err := (&Client{URL: slow.URL, Timeout: 20 * time.Millisecond}).Moderate(context.Background(), []string{"x"}); err == nil {
		t.Fatal("timeout not reported")
	}
	v, err := (&Client{URL: "http://unused.invalid"}).Moderate(context.Background(), []string{"  "})
	if err != nil || v.Flagged {
		t.Fatalf("empty input should not call the model: %+v %v", v, err)
	}
}
