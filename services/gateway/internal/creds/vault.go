package creds

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

// Vault reads KV v2 secrets. It authenticates with a static token (VAULT_TOKEN) or with the
// Kubernetes auth method (VAULT_K8S_ROLE plus the pod's service account token), logging in
// again when the token's lease is close to expiry or Vault answers 403.
type Vault struct {
	Addr      string
	Mount     string // KV v2 mount, default "secret"
	Namespace string // Vault Enterprise namespace, optional
	HTTP      *http.Client

	staticToken string
	k8sRole     string
	k8sMount    string
	jwtPath     string

	mu      sync.Mutex
	token   string
	expires time.Time
	now     func() time.Time
}

// VaultConfig carries the settings for NewVault.
type VaultConfig struct {
	Addr, Mount, Namespace, Token, K8sRole, K8sMount, JWTPath string
	Timeout                                                   time.Duration
}

func NewVault(c VaultConfig) (*Vault, error) {
	if c.Addr == "" {
		return nil, fmt.Errorf("vault address is empty")
	}
	if c.Token == "" && c.K8sRole == "" {
		return nil, fmt.Errorf("vault needs VAULT_TOKEN or VAULT_K8S_ROLE")
	}
	if c.Mount == "" {
		c.Mount = "secret"
	}
	if c.K8sMount == "" {
		c.K8sMount = "kubernetes"
	}
	if c.JWTPath == "" {
		c.JWTPath = "/var/run/secrets/kubernetes.io/serviceaccount/token"
	}
	if c.Timeout <= 0 {
		c.Timeout = 5 * time.Second
	}
	return &Vault{
		Addr:      strings.TrimRight(c.Addr, "/"),
		Mount:     strings.Trim(c.Mount, "/"),
		Namespace: c.Namespace,
		HTTP: &http.Client{
			Timeout: c.Timeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		staticToken: c.Token, k8sRole: c.K8sRole, k8sMount: strings.Trim(c.K8sMount, "/"), jwtPath: c.JWTPath, now: time.Now,
	}, nil
}

func (v *Vault) do(ctx context.Context, method, path, token string, body any) (int, []byte, error) {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, v.Addr+"/v1/"+path, rd)
	if err != nil {
		return 0, nil, err
	}
	if token != "" {
		req.Header.Set("X-Vault-Token", token)
	}
	if v.Namespace != "" {
		req.Header.Set("X-Vault-Namespace", v.Namespace)
	}
	if body != nil {
		req.Header.Set("content-type", "application/json")
	}
	res, err := v.HTTP.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	return res.StatusCode, data, nil
}

func (v *Vault) currentToken(ctx context.Context, failedToken string) (string, error) {
	if v.staticToken != "" {
		return v.staticToken, nil
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	// Reuse the token if it is still valid and wasn't the specific token that just got rejected.
	if v.token != "" && v.token != failedToken && v.now().Before(v.expires) {
		return v.token, nil
	}
	jwt, err := os.ReadFile(v.jwtPath)
	if err != nil {
		return "", fmt.Errorf("vault kubernetes auth: %w", err)
	}
	code, data, err := v.do(ctx, http.MethodPost, "auth/"+v.k8sMount+"/login", "", map[string]string{"role": v.k8sRole, "jwt": strings.TrimSpace(string(jwt))})
	if err != nil {
		return "", fmt.Errorf("vault login: %w", err)
	}
	if code != http.StatusOK {
		return "", fmt.Errorf("vault login: status %d", code)
	}
	var out struct {
		Auth struct {
			ClientToken   string `json:"client_token"`
			LeaseDuration int    `json:"lease_duration"`
		} `json:"auth"`
	}
	if err := json.Unmarshal(data, &out); err != nil || out.Auth.ClientToken == "" {
		return "", fmt.Errorf("vault login: no client token")
	}
	lease := time.Duration(out.Auth.LeaseDuration) * time.Second
	if lease <= 0 {
		lease = time.Hour
	}
	v.token = out.Auth.ClientToken
	v.expires = v.now().Add(lease * 8 / 10) // renew by logging in again before the lease ends
	return v.token, nil
}

// Read implements Fetcher for a KV v2 path (without the mount and "data/").
func (v *Vault) Read(ctx context.Context, path string) (map[string]string, error) {
	esc, err := escapePath(path)
	if err != nil {
		return nil, err
	}
	p := v.Mount + "/data/" + esc
	var failedTok string
	for attempt := 0; attempt < 2; attempt++ {
		tok, err := v.currentToken(ctx, failedTok)
		if err != nil {
			return nil, err
		}
		code, data, err := v.do(ctx, http.MethodGet, p, tok, nil)
		if err != nil {
			return nil, fmt.Errorf("vault read: %w", err)
		}
		switch code {
		case http.StatusOK:
			var out struct {
				Data struct {
					Data map[string]any `json:"data"`
				} `json:"data"`
			}
			if err := json.Unmarshal(data, &out); err != nil {
				return nil, fmt.Errorf("vault read: %w", err)
			}
			fields := map[string]string{}
			for k, val := range out.Data.Data {
				if s, ok := val.(string); ok {
					fields[k] = s
				}
			}
			return fields, nil
		case http.StatusNotFound:
			return nil, nil
		case http.StatusForbidden:
			if v.staticToken == "" && attempt == 0 {
				failedTok = tok
				continue // token revoked or expired early: log in again once
			}
		}
		return nil, fmt.Errorf("vault read %s: status %d", path, code)
	}
	return nil, fmt.Errorf("vault read %s: forbidden", path)
}

func escapePath(p string) (string, error) {
	trimmed := strings.Trim(p, "/")
	if trimmed == "" {
		return "", fmt.Errorf("vault path is empty")
	}
	parts := strings.Split(trimmed, "/")
	for i, s := range parts {
		if s == "" || s == "." || s == ".." || strings.Contains(s, "\\") {
			return "", fmt.Errorf("invalid vault path segment %q", s)
		}
		parts[i] = url.PathEscape(s)
	}
	return strings.Join(parts, "/"), nil
}
