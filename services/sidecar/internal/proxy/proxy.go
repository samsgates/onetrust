// Package proxy is the transparent sidecar: it sits next to an agent and sends the agent's
// model and MCP calls through the governed gateway without any change to the agent's code.
//
// Three ways in, all on localhost inside the pod:
//
//   - Forward proxy (HTTPS_PROXY=http://127.0.0.1:15001). CONNECT requests to provider hosts
//     are terminated with a per-pod CA the agent trusts; every other host is tunnelled as is
//     (or refused in strict mode).
//   - Transparent TLS (iptables REDIRECT of outbound :443 to 127.0.0.1:15002). The host is
//     read from the TLS ClientHello (SNI); provider hosts are intercepted, others spliced.
//   - Base URL (OPENAI_BASE_URL=http://127.0.0.1:15000/v1). Plain reverse proxy.
//
// In every mode the sidecar strips whatever provider credential the agent sent, adds the
// agent's ak_ key (from a mounted secret the agent container cannot read), and names the
// upstream with x-upstream. The agent never holds a provider key or its gateway key.
package proxy

import (
	"bufio"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"path"
	"strings"
	"sync"
	"time"
)

// Rule maps a host pattern to the gateway upstream (model calls) or MCP server (tool calls).
type Rule struct {
	Host      string `json:"host"`               // exact host or glob such as *.openai.azure.com
	Upstream  string `json:"upstream,omitempty"` // gateway upstream name (x-upstream)
	MCPServer string `json:"mcp_server,omitempty"`
}

// DefaultRules intercept the public provider endpoints.
func DefaultRules() []Rule {
	return []Rule{
		{Host: "api.openai.com", Upstream: "openai"},
		{Host: "api.anthropic.com", Upstream: "anthropic"},
		{Host: "*.openai.azure.com", Upstream: "azure"},
		{Host: "bedrock-runtime.*.amazonaws.com", Upstream: "bedrock"},
		{Host: "*-aiplatform.googleapis.com", Upstream: "vertex"},
		{Host: "aiplatform.googleapis.com", Upstream: "vertex"},
	}
}

// ParseRules reads SIDECAR_RULES (JSON list of Rule).
func ParseRules(raw string) ([]Rule, error) {
	var rs []Rule
	if err := json.Unmarshal([]byte(raw), &rs); err != nil {
		return nil, err
	}
	for _, r := range rs {
		if r.Host == "" || (r.Upstream == "" && r.MCPServer == "") {
			return nil, errors.New("each rule needs host and upstream or mcp_server")
		}
	}
	return rs, nil
}

type Config struct {
	Gateway  *url.URL
	AgentKey func() string // read on each call so a rotated key file is picked up
	Rules    []Rule
	// Strict refuses CONNECT and transparent connections to hosts with no rule.
	Strict bool
	// ForwardProviderKey sends the agent's own provider key as x-provider-authorization. The
	// gateway ignores it unless passthrough is enabled for the gateway and the tenant.
	ForwardProviderKey bool
	CA                 *CA
	Log                *slog.Logger
	// Transport to the gateway; DialUpstream opens tunnels for hosts with no rule.
	Transport    http.RoundTripper
	DialUpstream func(network, addr string) (net.Conn, error)
}

type Proxy struct {
	cfg      Config
	rp       *httputil.ReverseProxy
	directRP *httputil.ReverseProxy
}

func New(c Config) *Proxy {
	if c.Log == nil {
		c.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if c.Transport == nil {
		c.Transport = &http.Transport{Proxy: nil, MaxIdleConnsPerHost: 64, IdleConnTimeout: 90 * time.Second, ForceAttemptHTTP2: true}
	}
	if c.DialUpstream == nil {
		d := &net.Dialer{Timeout: 10 * time.Second}
		c.DialUpstream = d.Dial
	}
	p := &Proxy{cfg: c}
	p.rp = &httputil.ReverseProxy{Transport: c.Transport, FlushInterval: -1, Rewrite: p.rewrite,
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			c.Log.Warn("gateway unreachable", "error", err)
			w.Header().Set("content-type", "application/json")
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte(`{"error":{"message":"agent gateway unreachable from the sidecar","type":"sidecar_error"}}`))
		}}
	p.directRP = &httputil.ReverseProxy{
		Transport:     &http.Transport{Proxy: nil, MaxIdleConnsPerHost: 32, IdleConnTimeout: 90 * time.Second},
		Rewrite:       func(pr *httputil.ProxyRequest) { pr.Out.URL = pr.In.URL; pr.Out.Host = pr.In.Host },
		FlushInterval: -1,
	}
	return p
}

// Match returns the rule for host (without port).
func (p *Proxy) Match(host string) (Rule, bool) {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	for _, r := range p.cfg.Rules {
		if ok, _ := path.Match(strings.ToLower(r.Host), host); ok {
			return r, true
		}
	}
	return Rule{}, false
}

type ruleKey struct{}

var stripHeaders = []string{"authorization", "x-api-key", "api-key", "x-goog-api-key", "x-amz-date", "x-amz-security-token", "x-amz-content-sha256",
	"x-agent-key", "x-provider-authorization", "x-upstream", "proxy-authorization", "proxy-connection"}

func (p *Proxy) rewrite(pr *httputil.ProxyRequest) {
	in := pr.In
	rule, _ := in.Context().Value(ruleKey{}).(Rule)
	out := pr.Out
	providerKey := in.Header.Get("authorization")
	if providerKey == "" {
		providerKey = in.Header.Get("x-api-key")
	}
	if providerKey == "" {
		providerKey = in.Header.Get("api-key")
	}
	for _, h := range stripHeaders {
		out.Header.Del(h)
	}
	pr.SetURL(p.cfg.Gateway)
	out.URL.Path = joinPath(p.cfg.Gateway.Path, in.URL.Path)
	if in.URL.RawPath != "" {
		out.URL.RawPath = joinPath(p.cfg.Gateway.EscapedPath(), in.URL.RawPath)
	} else {
		out.URL.RawPath = ""
	}
	if rule.MCPServer != "" {
		out.URL.Path = joinPath(p.cfg.Gateway.Path, "/mcp/"+url.PathEscape(rule.MCPServer))
		out.URL.RawPath = ""
	}
	out.URL.RawQuery = in.URL.RawQuery
	out.Host = p.cfg.Gateway.Host
	out.Header.Set("x-agent-key", p.cfg.AgentKey())
	if rule.Upstream != "" {
		out.Header.Set("x-upstream", rule.Upstream)
	}
	if p.cfg.ForwardProviderKey && providerKey != "" && !strings.HasPrefix(strings.TrimPrefix(providerKey, "Bearer "), "ak_") {
		out.Header.Set("x-provider-authorization", providerKey)
	}
	out.Header.Set("x-forwarded-by", "agent-sidecar")
}

func joinPath(base, p string) string {
	if base == "" || base == "/" {
		return p
	}
	return strings.TrimRight(base, "/") + "/" + strings.TrimLeft(p, "/")
}

func (p *Proxy) toGateway(w http.ResponseWriter, r *http.Request, rule Rule) {
	ctx := r.Context()
	r = r.WithContext(contextWith(ctx, rule))
	p.rp.ServeHTTP(w, r)
}

// ReverseHandler serves base-URL mode: every request goes to the gateway with the agent key.
// The upstream comes from the first path segment when it names one ("/anthropic/v1/messages"),
// otherwise the gateway's default for the path is used.
func (p *Proxy) ReverseHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/__sidecar/healthz":
			w.WriteHeader(200)
			_, _ = w.Write([]byte("ok"))
			return
		case "/__sidecar/ca.pem":
			if p.cfg.CA != nil {
				w.Header().Set("content-type", "application/x-pem-file")
				_, _ = w.Write(p.cfg.CA.CertPEM)
				return
			}
			http.NotFound(w, r)
			return
		}
		rule := Rule{}
		if seg, rest, ok := strings.Cut(strings.TrimPrefix(r.URL.Path, "/"), "/"); ok && strings.HasPrefix(seg, "@") {
			rule.Upstream = strings.TrimPrefix(seg, "@")
			r.URL.Path = "/" + rest
		}
		p.toGateway(w, r, rule)
	})
}

// ForwardHandler serves the HTTP proxy protocol: CONNECT for HTTPS and absolute URIs for HTTP.
func (p *Proxy) ForwardHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodConnect {
			p.connect(w, r)
			return
		}
		if r.URL.Host == "" {
			p.ReverseHandler().ServeHTTP(w, r)
			return
		}
		if rule, ok := p.Match(r.URL.Hostname()); ok {
			p.toGateway(w, r, rule)
			return
		}
		if p.cfg.Strict {
			http.Error(w, "host not allowed by the agent sidecar", http.StatusForbidden)
			return
		}
		p.directRP.ServeHTTP(w, r)
	})
}

func (p *Proxy) connect(w http.ResponseWriter, r *http.Request) {
	host, port, err := net.SplitHostPort(r.Host)
	if err != nil {
		host, port = r.Host, "443"
	}
	rule, intercept := p.Match(host)
	if !intercept && p.cfg.Strict {
		http.Error(w, "host not allowed by the agent sidecar", http.StatusForbidden)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijacking not supported", http.StatusInternalServerError)
		return
	}
	conn, brw, err := hj.Hijack()
	if err != nil {
		return
	}
	_, _ = conn.Write([]byte("HTTP/1.1 200 Connection established\r\n\r\n"))
	var c net.Conn = conn
	if brw != nil && brw.Reader.Buffered() > 0 {
		buf, _ := brw.Reader.Peek(brw.Reader.Buffered())
		c = &prefixConn{Conn: conn, r: io.MultiReader(strings.NewReader(string(buf)), conn)}
	}
	if intercept {
		p.serveTLS(c, host, rule)
		return
	}
	p.tunnel(c, net.JoinHostPort(host, port), nil)
}

// serveTLS terminates TLS for an intercepted host and serves HTTP/1.1 requests to the gateway.
func (p *Proxy) serveTLS(c net.Conn, host string, rule Rule) {
	if p.cfg.CA == nil {
		_ = c.Close()
		return
	}
	cfg := &tls.Config{MinVersion: tls.VersionTLS12, NextProtos: []string{"http/1.1"},
		GetCertificate: func(h *tls.ClientHelloInfo) (*tls.Certificate, error) {
			name := strings.TrimSuffix(h.ServerName, ".")
			expected := strings.TrimSuffix(host, ".")
			if name != "" && expected != "" && !strings.EqualFold(name, expected) {
				return nil, errors.New("sidecar: TLS SNI does not match CONNECT host")
			}
			if name == "" {
				name = expected
			}
			return p.cfg.CA.Leaf(name)
		}}
	tc := tls.Server(c, cfg)
	srv := &http.Server{ReadHeaderTimeout: 30 * time.Second, IdleTimeout: 90 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p.toGateway(w, r, rule)
	})}
	_ = srv.Serve(&oneConn{c: tc})
}

func (p *Proxy) tunnel(c net.Conn, addr string, first []byte) {
	up, err := p.cfg.DialUpstream("tcp", addr)
	if err != nil {
		p.cfg.Log.Warn("tunnel dial failed", "addr", addr, "error", err)
		_ = c.Close()
		return
	}
	if len(first) > 0 {
		if _, err := up.Write(first); err != nil {
			_ = up.Close()
			_ = c.Close()
			return
		}
	}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); _, _ = io.Copy(up, c); closeWrite(up) }()
	go func() { defer wg.Done(); _, _ = io.Copy(c, up); closeWrite(c) }()
	wg.Wait()
	_ = up.Close()
	_ = c.Close()
}

func closeWrite(c net.Conn) {
	if cw, ok := c.(interface{ CloseWrite() error }); ok {
		_ = cw.CloseWrite()
	}
}

// ServeTransparent accepts connections redirected by iptables. The destination host comes
// from the ClientHello's server name.
func (p *Proxy) ServeTransparent(l net.Listener) error {
	for {
		c, err := l.Accept()
		if err != nil {
			return err
		}
		go p.handleTransparent(c)
	}
}

func (p *Proxy) handleTransparent(c net.Conn) {
	_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
	br := bufio.NewReaderSize(c, 20<<10)
	hello, sni, err := peekClientHello(br)
	_ = c.SetReadDeadline(time.Time{})
	if err != nil || sni == "" {
		p.cfg.Log.Warn("transparent connection without a readable server name", "error", err)
		_ = c.Close()
		return
	}
	pc := &prefixConn{Conn: c, r: br}
	if rule, ok := p.Match(sni); ok {
		p.serveTLS(pc, sni, rule)
		return
	}
	if p.cfg.Strict {
		_ = c.Close()
		return
	}
	// Splice: the ClientHello is still buffered in br and goes out first.
	_ = hello
	p.tunnel(pc, net.JoinHostPort(sni, "443"), nil)
}

type prefixConn struct {
	net.Conn
	r io.Reader
}

func (p *prefixConn) Read(b []byte) (int, error) { return p.r.Read(b) }
func (p *prefixConn) CloseWrite() error {
	if cw, ok := p.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

// oneConn is a listener that yields a single connection, then reports closed once it ends.
type oneConn struct {
	c    net.Conn
	once sync.Once
	done chan struct{}
	mu   sync.Mutex
}

func (o *oneConn) Accept() (net.Conn, error) {
	o.mu.Lock()
	if o.done == nil {
		o.done = make(chan struct{})
	}
	done := o.done
	o.mu.Unlock()
	var c net.Conn
	o.once.Do(func() { c = &notifyConn{Conn: o.c, done: done} })
	if c != nil {
		return c, nil
	}
	<-done
	return nil, net.ErrClosed
}
func (o *oneConn) Close() error   { return nil }
func (o *oneConn) Addr() net.Addr { return o.c.LocalAddr() }

type notifyConn struct {
	net.Conn
	once sync.Once
	done chan struct{}
}

func (n *notifyConn) Close() error {
	err := n.Conn.Close()
	n.once.Do(func() { close(n.done) })
	return err
}
