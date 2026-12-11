package creds

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// GoogleServiceAccount is the JSON key file of a Google Cloud service account.
type GoogleServiceAccount struct {
	Type         string `json:"type"`
	ClientEmail  string `json:"client_email"`
	PrivateKey   string `json:"private_key"`
	PrivateKeyID string `json:"private_key_id"`
	TokenURI     string `json:"token_uri"`
}

// GoogleTokens exchanges service account keys for OAuth access tokens (Vertex AI) and caches
// them until shortly before they expire. A stored value that is not a service account JSON is
// treated as an access token and used as is.
type GoogleTokens struct {
	HTTP  *http.Client
	Now   func() time.Time
	mu    sync.Mutex
	cache map[string]googleToken
}

type googleToken struct {
	token   string
	expires time.Time
}

func NewGoogleTokens() *GoogleTokens {
	return &GoogleTokens{HTTP: &http.Client{Timeout: 10 * time.Second}, Now: time.Now, cache: map[string]googleToken{}}
}

const cloudPlatformScope = "https://www.googleapis.com/auth/cloud-platform"

// AccessToken returns a bearer token for the stored credential.
func (g *GoogleTokens) AccessToken(ctx context.Context, stored string) (string, error) {
	stored = strings.TrimSpace(stored)
	if !strings.HasPrefix(stored, "{") {
		return stored, nil
	}
	var sa GoogleServiceAccount
	if err := json.Unmarshal([]byte(stored), &sa); err != nil || sa.ClientEmail == "" || sa.PrivateKey == "" {
		return "", errors.New("vertex credential is JSON but not a service account key")
	}
	ck := sa.ClientEmail + "|" + sa.PrivateKeyID
	g.mu.Lock()
	if t, ok := g.cache[ck]; ok && g.Now().Before(t.expires) {
		g.mu.Unlock()
		return t.token, nil
	}
	g.mu.Unlock()
	assertion, err := signGoogleJWT(sa, g.Now())
	if err != nil {
		return "", err
	}
	tokenURI := sa.TokenURI
	if tokenURI == "" {
		tokenURI = "https://oauth2.googleapis.com/token"
	}
	form := url.Values{"grant_type": {"urn:ietf:params:oauth:grant-type:jwt-bearer"}, "assertion": {assertion}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenURI, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("content-type", "application/x-www-form-urlencoded")
	res, err := g.HTTP.Do(req)
	if err != nil {
		return "", fmt.Errorf("google token exchange: %w", err)
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("google token exchange: status %d", res.StatusCode)
	}
	var out struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	if err := json.Unmarshal(data, &out); err != nil || out.AccessToken == "" {
		return "", errors.New("google token exchange: no access token")
	}
	life := time.Duration(out.ExpiresIn) * time.Second
	if life <= 0 {
		life = time.Hour
	}
	g.mu.Lock()
	g.cache[ck] = googleToken{token: out.AccessToken, expires: g.Now().Add(life - time.Minute)}
	g.mu.Unlock()
	return out.AccessToken, nil
}

// Forget drops cached tokens (after a 401 from Vertex).
func (g *GoogleTokens) Forget() {
	g.mu.Lock()
	g.cache = map[string]googleToken{}
	g.mu.Unlock()
}

func signGoogleJWT(sa GoogleServiceAccount, now time.Time) (string, error) {
	block, _ := pem.Decode([]byte(sa.PrivateKey))
	if block == nil {
		return "", errors.New("service account private key: no PEM block")
	}
	k, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		if k2, err2 := x509.ParsePKCS1PrivateKey(block.Bytes); err2 == nil {
			k = k2
		} else {
			return "", fmt.Errorf("service account private key: %w", err)
		}
	}
	rk, ok := k.(*rsa.PrivateKey)
	if !ok {
		return "", errors.New("service account private key is not RSA")
	}
	aud := sa.TokenURI
	if aud == "" {
		aud = "https://oauth2.googleapis.com/token"
	}
	hdr := map[string]string{"alg": "RS256", "typ": "JWT"}
	if sa.PrivateKeyID != "" {
		hdr["kid"] = sa.PrivateKeyID
	}
	claims := map[string]any{"iss": sa.ClientEmail, "scope": cloudPlatformScope, "aud": aud, "iat": now.Unix(), "exp": now.Add(time.Hour).Unix()}
	enc := func(v any) string { b, _ := json.Marshal(v); return base64.RawURLEncoding.EncodeToString(b) }
	unsigned := enc(hdr) + "." + enc(claims)
	sum := sha256.Sum256([]byte(unsigned))
	sig, err := rsa.SignPKCS1v15(rand.Reader, rk, crypto.SHA256, sum[:])
	if err != nil {
		return "", err
	}
	return unsigned + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}
