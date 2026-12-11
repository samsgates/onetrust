package proxy

import (
	"bufio"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
)

type seen struct {
	mu   sync.Mutex
	reqs []*http.Request
}

func (s *seen) last() *http.Request {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.reqs) == 0 {
		return nil
	}
	return s.reqs[len(s.reqs)-1]
}

func setup(t *testing.T, mut func(*Config)) (*Proxy, *seen, *CA) {
	t.Helper()
	s := &seen{}
	gw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		s.reqs = append(s.reqs, r.Clone(r.Context()))
		s.mu.Unlock()
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"path":"` + r.URL.Path + `"}`))
	}))
	t.Cleanup(gw.Close)
	u, _ := url.Parse(gw.URL + "/base")
	ca, err := NewCA()
	if err != nil {
		t.Fatal(err)
	}
	c := Config{Gateway: u, AgentKey: func() string { return "ak_test.secret" }, Rules: append(DefaultRules(), Rule{Host: "mcp.corp.example", MCPServer: "servicenow"}), CA: ca}
	if mut != nil {
		mut(&c)
	}
	return New(c), s, ca
}

func pool(ca *CA) *x509.CertPool {
	p := x509.NewCertPool()
	p.AddCert(ca.Cert)
	return p
}

func checkGatewayRequest(t *testing.T, r *http.Request, path, upstream string) {
	t.Helper()
	if r == nil {
		t.Fatal("gateway saw no request")
	}
	if r.URL.Path != path {
		t.Fatalf("path %q want %q", r.URL.Path, path)
	}
	if r.Header.Get("x-agent-key") != "ak_test.secret" {
		t.Fatalf("agent key %q", r.Header.Get("x-agent-key"))
	}
	if r.Header.Get("authorization") != "" || r.Header.Get("x-api-key") != "" || r.Header.Get("x-provider-authorization") != "" {
		t.Fatalf("provider credential leaked: %v", r.Header)
	}
	if r.Header.Get("x-upstream") != upstream {
		t.Fatalf("x-upstream %q want %q", r.Header.Get("x-upstream"), upstream)
	}
}

func TestBaseURLMode(t *testing.T) {
	p, s, _ := setup(t, nil)
	srv := httptest.NewServer(p.ReverseHandler())
	defer srv.Close()
	req, _ := http.NewRequest("POST", srv.URL+"/v1/chat/completions?x=1", strings.NewReader(`{}`))
	req.Header.Set("authorization", "Bearer sk-dummy")
	res, err := http.DefaultClient.Do(req)
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("%v %v", res, err)
	}
	checkGatewayRequest(t, s.last(), "/base/v1/chat/completions", "")
	if s.last().URL.RawQuery != "x=1" {
		t.Fatalf("query %q", s.last().URL.RawQuery)
	}
	req, _ = http.NewRequest("POST", srv.URL+"/@anthropic/v1/messages", strings.NewReader(`{}`))
	req.Header.Set("x-api-key", "sk-ant-dummy")
	if _, err := http.DefaultClient.Do(req); err != nil {
		t.Fatal(err)
	}
	checkGatewayRequest(t, s.last(), "/base/v1/messages", "anthropic")
}

func TestForwardProxyInterceptsProviderHosts(t *testing.T) {
	p, s, ca := setup(t, nil)
	fp := httptest.NewServer(p.ForwardHandler())
	defer fp.Close()
	pu, _ := url.Parse(fp.URL)
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(pu), TLSClientConfig: &tls.Config{RootCAs: pool(ca)}}}
	for _, tc := range []struct{ url, path, upstream string }{
		{"https://api.openai.com/v1/chat/completions", "/base/v1/chat/completions", "openai"},
		{"https://api.anthropic.com/v1/messages", "/base/v1/messages", "anthropic"},
		{"https://bedrock-runtime.eu-west-1.amazonaws.com/model/m/converse", "/base/model/m/converse", "bedrock"},
		{"https://europe-west4-aiplatform.googleapis.com/v1/projects/p/locations/l/publishers/google/models/g:generateContent", "/base/v1/projects/p/locations/l/publishers/google/models/g:generateContent", "vertex"},
		{"https://mcp.corp.example/any/path", "/base/mcp/servicenow", ""},
	} {
		req, _ := http.NewRequest("POST", tc.url, strings.NewReader(`{"model":"x"}`))
		req.Header.Set("authorization", "Bearer sk-agent-should-not-pass")
		res, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s: %v", tc.url, err)
		}
		_, _ = io.Copy(io.Discard, res.Body)
		res.Body.Close()
		checkGatewayRequest(t, s.last(), tc.path, tc.upstream)
	}
}

func TestForwardProxyTunnelsOtherHostsAndStrictRefuses(t *testing.T) {
	other := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("direct")) }))
	defer other.Close()
	dial := func(network, addr string) (net.Conn, error) { return net.Dial("tcp", other.Listener.Addr().String()) }
	p, s, _ := setup(t, func(c *Config) { c.DialUpstream = dial })
	fp := httptest.NewServer(p.ForwardHandler())
	defer fp.Close()
	pu, _ := url.Parse(fp.URL)
	roots := x509.NewCertPool()
	roots.AddCert(other.Certificate())
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(pu), TLSClientConfig: &tls.Config{RootCAs: roots, ServerName: "example.com"}}}
	res, err := client.Get("https://example.com/")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(res.Body)
	if string(b) != "direct" || s.last() != nil {
		t.Fatalf("expected a tunnel to the real host, got %q", b)
	}

	ps, _, _ := setup(t, func(c *Config) { c.Strict = true; c.DialUpstream = dial })
	fs := httptest.NewServer(ps.ForwardHandler())
	defer fs.Close()
	su, _ := url.Parse(fs.URL)
	strict := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(su), TLSClientConfig: &tls.Config{RootCAs: roots, ServerName: "example.com"}}}
	if _, err := strict.Get("https://example.com/"); err == nil {
		t.Fatal("strict mode should refuse unlisted hosts")
	}
}

func TestTransparentModeUsesSNI(t *testing.T) {
	p, s, ca := setup(t, nil)
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	go func() { _ = p.ServeTransparent(l) }()
	c, err := tls.Dial("tcp", l.Addr().String(), &tls.Config{ServerName: "api.anthropic.com", RootCAs: pool(ca)})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_, _ = c.Write([]byte("POST /v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\nx-api-key: sk-ant\r\nContent-Length: 2\r\n\r\n{}"))
	res, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("%v %v", res, err)
	}
	checkGatewayRequest(t, s.last(), "/base/v1/messages", "anthropic")
}

func TestForwardProviderKeyOptIn(t *testing.T) {
	p, s, _ := setup(t, func(c *Config) { c.ForwardProviderKey = true })
	srv := httptest.NewServer(p.ReverseHandler())
	defer srv.Close()
	req, _ := http.NewRequest("POST", srv.URL+"/v1/chat/completions", strings.NewReader(`{}`))
	req.Header.Set("authorization", "Bearer sk-own")
	_, _ = http.DefaultClient.Do(req)
	if s.last().Header.Get("x-provider-authorization") != "Bearer sk-own" || s.last().Header.Get("authorization") != "" {
		t.Fatalf("headers %v", s.last().Header)
	}
}

func TestServerNameParser(t *testing.T) {
	// Capture a real ClientHello from crypto/tls.
	a, b := net.Pipe()
	go func() { _ = tls.Client(a, &tls.Config{ServerName: "bedrock-runtime.us-east-1.amazonaws.com", InsecureSkipVerify: true}).Handshake() }()
	br := bufio.NewReader(b)
	_, sni, err := peekClientHello(br)
	if err != nil || sni != "bedrock-runtime.us-east-1.amazonaws.com" {
		t.Fatalf("sni %q err %v", sni, err)
	}
	a.Close()
	b.Close()
}
