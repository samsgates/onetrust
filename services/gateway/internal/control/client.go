// Package control talks to the control plane's internal API with the service token.
package control

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type Client struct {
	BaseURL string
	Token   string
	HTTP    *http.Client
}

func New(baseURL, token string) *Client {
	return &Client{
		BaseURL: baseURL,
		Token:   token,
		HTTP: &http.Client{
			Timeout:       15 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
}

// Do sends a request and decodes a JSON response into out. It returns the status code.
func (c *Client) Do(ctx context.Context, method, path, tenantID string, body, out any) (int, error) {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return 0, err
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.BaseURL+path, rd)
	if err != nil {
		return 0, err
	}
	req.Header.Set("authorization", "Bearer "+c.Token)
	if tenantID != "" {
		req.Header.Set("x-tenant-id", tenantID)
	}
	if body != nil {
		req.Header.Set("content-type", "application/json")
	}
	res, err := c.HTTP.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 256<<20))
	if res.StatusCode >= 300 {
		if res.StatusCode == http.StatusNoContent {
			return res.StatusCode, nil
		}
		return res.StatusCode, fmt.Errorf("%s %s: %d %s", method, path, res.StatusCode, truncate(string(data), 300))
	}
	if out != nil && len(data) > 0 {
		if err := json.Unmarshal(data, out); err != nil {
			return res.StatusCode, fmt.Errorf("%s %s: decode: %w", method, path, err)
		}
	}
	return res.StatusCode, nil
}

func truncate(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

type TenantRef struct {
	TenantID string `json:"tenant_id"`
	Slug     string `json:"slug"`
	Region   string `json:"region"`
}

func (c *Client) Tenants(ctx context.Context) ([]TenantRef, error) {
	var out struct {
		Items []TenantRef `json:"items"`
	}
	_, err := c.Do(ctx, http.MethodGet, "/internal/tenants", "", nil, &out)
	return out.Items, err
}

type ModelPrice struct {
	Provider    string  `json:"provider"`
	Name        string  `json:"name"`
	InputPer1K  float64 `json:"input_price_per_1k"`
	OutputPer1K float64 `json:"output_price_per_1k"`
	Currency    string  `json:"currency"`
}

func (m *ModelPrice) UnmarshalJSON(b []byte) error {
	var raw struct {
		Provider    string          `json:"provider"`
		Name        string          `json:"name"`
		InputPer1K  json.RawMessage `json:"input_price_per_1k"`
		OutputPer1K json.RawMessage `json:"output_price_per_1k"`
		Currency    string          `json:"currency"`
	}
	if err := json.Unmarshal(b, &raw); err != nil {
		return err
	}
	in, err := parseFlexFloat(raw.InputPer1K)
	if err != nil {
		return err
	}
	out, err := parseFlexFloat(raw.OutputPer1K)
	if err != nil {
		return err
	}
	m.Provider = raw.Provider
	m.Name = raw.Name
	m.InputPer1K = in
	m.OutputPer1K = out
	m.Currency = raw.Currency
	return nil
}

func parseFlexFloat(b json.RawMessage) (float64, error) {
	s := strings.TrimSpace(string(b))
	if s == "" || s == "null" || s == `""` {
		return 0, nil
	}
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		var str string
		if err := json.Unmarshal(b, &str); err != nil {
			return 0, err
		}
		if str == "" {
			return 0, nil
		}
		return strconv.ParseFloat(str, 64)
	}
	return strconv.ParseFloat(s, 64)
}

// Hold is an inline approval request (PRD 7.3).
type HoldRequest struct {
	DecisionID      string `json:"decision_id"`
	AgentID         string `json:"agent_id"`
	Title           string `json:"title"`
	Summary         string `json:"summary"`
	TimeoutSeconds  int    `json:"timeout_seconds"`
	ApproverRole    string `json:"approver_role,omitempty"`
	ApprovalChannel string `json:"approval_channel,omitempty"`
}

type HoldStatus struct {
	RequestID string  `json:"request_id"`
	Status    string  `json:"status"`
	DecidedBy *string `json:"decided_by,omitempty"`
}

func (c *Client) CreateHold(ctx context.Context, tenantID string, h HoldRequest) (HoldStatus, error) {
	var out HoldStatus
	_, err := c.Do(ctx, http.MethodPost, "/internal/holds", tenantID, h, &out)
	return out, err
}

func (c *Client) HoldStatus(ctx context.Context, tenantID, requestID string) (HoldStatus, error) {
	var out HoldStatus
	_, err := c.Do(ctx, http.MethodGet, "/internal/holds/"+url.PathEscape(requestID), tenantID, nil, &out)
	return out, err
}

type Event struct {
	Type    string         `json:"type"`
	AgentID *string        `json:"agent_id,omitempty"`
	Detail  map[string]any `json:"detail"`
}

func (c *Client) Events(ctx context.Context, tenantID string, events []Event) error {
	_, err := c.Do(ctx, http.MethodPost, "/internal/gateway/events", tenantID, map[string]any{"events": events}, nil)
	return err
}

type Blocked struct {
	AgentID    string `json:"agent_id"`
	DecisionID string `json:"decision_id"`
	Decision   string `json:"decision"`
	Policy     string `json:"policy,omitempty"`
	Reason     string `json:"reason,omitempty"`
}

func (c *Client) Blocked(ctx context.Context, tenantID string, b Blocked) error {
	_, err := c.Do(ctx, http.MethodPost, "/internal/gateway/blocked", tenantID, b, nil)
	return err
}

// MCPSighting is an MCP server or tool the gateway saw in use that the registry does not know.
type MCPSighting struct {
	Server   string  `json:"server"`
	Endpoint *string `json:"endpoint,omitempty"`
	AgentID  *string `json:"agent_id,omitempty"`
	Tool     *string `json:"tool,omitempty"`
	Calls    int     `json:"calls"`
}

func (c *Client) MCPSightings(ctx context.Context, tenantID string, items []MCPSighting) error {
	_, err := c.Do(ctx, http.MethodPost, "/internal/mcp/sightings", tenantID, map[string]any{"items": items}, nil)
	return err
}

// MCPToolSeen is one tool definition relayed from a server's tools/list response.
type MCPToolSeen struct {
	Name        string         `json:"name"`
	Description string         `json:"description,omitempty"`
	InputSchema map[string]any `json:"input_schema,omitempty"`
	Annotations map[string]any `json:"annotations,omitempty"`
	SHA256      string         `json:"sha256"`
}

func (c *Client) MCPToolsSeen(ctx context.Context, tenantID, server string, tools []MCPToolSeen) error {
	_, err := c.Do(ctx, http.MethodPost, "/internal/mcp/tools-seen", tenantID, map[string]any{"server": server, "tools": tools}, nil)
	return err
}

// ProviderCredential is one tenant-configured model provider API key decrypted by the control plane.
type ProviderCredential struct {
	Provider     string `json:"provider"`
	UpstreamName string `json:"upstream_name"`
	APIKey       string `json:"api_key"`
	Style        string `json:"style"`
	BaseURL      string `json:"base_url,omitempty"`
	Region       string `json:"region,omitempty"`
	AuthHeader   string `json:"auth_header,omitempty"`
}

func (c *Client) ProviderCredentials(ctx context.Context, tenantID string) ([]ProviderCredential, error) {
	var out struct {
		Items []ProviderCredential `json:"items"`
	}
	_, err := c.Do(ctx, http.MethodGet, "/internal/provider-credentials", tenantID, nil, &out)
	return out.Items, err
}
