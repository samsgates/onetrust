// Package moderation calls a hosted moderation model to classify agent output for harmful
// content and jailbreaks. The gateway keeps no harmful-content signatures of its own: the model
// is pluggable, chosen by the operator, and spoken to over the OpenAI moderation wire format
// (POST {base}/moderations), which OpenAI serves and which self-hosted classifiers such as
// Llama Guard or a Prompt Guard model can expose through a thin adapter.
package moderation

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"time"

	"platform/gateway/internal/detect"
)

// Moderator classifies a batch of texts. Implementations must be safe for concurrent use.
type Moderator interface {
	Moderate(ctx context.Context, texts []string) (detect.Moderation, error)
}

// Client is a Moderator for an OpenAI-compatible /moderations endpoint.
type Client struct {
	URL     string // full endpoint, e.g. https://api.openai.com/v1/moderations
	Model   string // optional, e.g. omni-moderation-latest
	APIKey  string // optional bearer token
	Timeout time.Duration
	HTTP    *http.Client
	// MaxChars bounds the text sent per call; longer output is sent in its last MaxChars.
	MaxChars int
}

type request struct {
	Model string   `json:"model,omitempty"`
	Input []string `json:"input"`
}

type response struct {
	Results []struct {
		Flagged        bool               `json:"flagged"`
		Categories     map[string]bool    `json:"categories"`
		CategoryScores map[string]float64 `json:"category_scores"`
	} `json:"results"`
}

func (c *Client) Moderate(ctx context.Context, texts []string) (detect.Moderation, error) {
	out := detect.Moderation{Categories: []string{}}
	input := make([]string, 0, len(texts))
	for _, t := range texts {
		if strings.TrimSpace(t) == "" {
			continue
		}
		if c.MaxChars > 0 && len(t) > c.MaxChars {
			t = t[len(t)-c.MaxChars:]
		}
		input = append(input, t)
	}
	if len(input) == 0 {
		return out, nil
	}
	timeout := c.Timeout
	if timeout <= 0 {
		timeout = 2 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	body, _ := json.Marshal(request{Model: c.Model, Input: input})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.URL, bytes.NewReader(body))
	if err != nil {
		return out, err
	}
	req.Header.Set("content-type", "application/json")
	if c.APIKey != "" {
		req.Header.Set("authorization", "Bearer "+c.APIKey)
	}
	hc := c.HTTP
	if hc == nil {
		hc = http.DefaultClient
	}
	res, err := hc.Do(req)
	if err != nil {
		return out, err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode != http.StatusOK {
		return out, fmt.Errorf("moderation model returned %d", res.StatusCode)
	}
	var r response
	if err := json.Unmarshal(raw, &r); err != nil {
		return out, fmt.Errorf("moderation response: %w", err)
	}
	if len(r.Results) == 0 {
		return out, fmt.Errorf("moderation response has no results")
	}
	cats := map[string]bool{}
	scores := map[string]float64{}
	for _, res := range r.Results {
		out.Flagged = out.Flagged || res.Flagged
		for k, v := range res.Categories {
			if v {
				cats[k] = true
			}
		}
		for k, v := range res.CategoryScores {
			scores[k] = max(scores[k], v)
		}
	}
	for k := range cats {
		out.Categories = append(out.Categories, k)
	}
	sort.Strings(out.Categories)
	if len(scores) > 0 {
		out.Scores = scores
	}
	return out, nil
}
