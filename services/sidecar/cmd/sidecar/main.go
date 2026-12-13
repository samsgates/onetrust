// Command sidecar runs next to an agent and routes its provider and MCP calls through the
// governed gateway with no change to the agent's code. See package proxy.
//
// Environment:
//
//	CT_GATEWAY_URL           gateway base URL (required)
//	CT_AGENT_KEY[_FILE]      the agent's ak_ key; mount it into the sidecar only (required)
//	SIDECAR_REVERSE_ADDR     base-URL listener, default 127.0.0.1:15000
//	SIDECAR_PROXY_ADDR       HTTP(S) forward proxy listener, default 127.0.0.1:15001
//	SIDECAR_TRANSPARENT_ADDR transparent TLS listener for iptables REDIRECT, default off
//	SIDECAR_CA_CERT_FILE / SIDECAR_CA_KEY_FILE   CA to issue intercept certificates with;
//	                         generated per pod when unset
//	SIDECAR_CA_OUT           where to write the CA certificate for the agent to trust
//	SIDECAR_RULES            JSON list of {host, upstream | mcp_server}; default provider hosts
//	SIDECAR_STRICT           true: refuse hosts with no rule
//	SIDECAR_FORWARD_PROVIDER_KEY  true: pass the agent's own provider key as x-provider-authorization
package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"platform/sidecar/internal/proxy"
)

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func secret(k string) func() string {
	var (
		mu      sync.Mutex
		cached  string
		modTime time.Time
		size    int64
	)
	return func() string {
		if v := os.Getenv(k); v != "" {
			return v
		}
		if f := os.Getenv(k + "_FILE"); f != "" {
			mu.Lock()
			defer mu.Unlock()
			st, err := os.Stat(f)
			if err != nil {
				return cached
			}
			if cached != "" && st.ModTime().Equal(modTime) && st.Size() == size {
				return cached
			}
			if b, err := os.ReadFile(f); err == nil {
				cached = strings.TrimSpace(string(b))
				modTime = st.ModTime()
				size = st.Size()
				return cached
			}
		}
		return ""
	}
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		c := &http.Client{Timeout: 3 * time.Second}
		resp, err := c.Get("http://" + env("SIDECAR_REVERSE_ADDR", "127.0.0.1:15000") + "/__sidecar/healthz")
		if err != nil || resp.StatusCode != http.StatusOK {
			os.Exit(1)
		}
		os.Exit(0)
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil)).With("service", "sidecar")
	fail := func(msg string, args ...any) { log.Error(msg, args...); os.Exit(2) }
	gw, err := url.Parse(strings.TrimRight(os.Getenv("CT_GATEWAY_URL"), "/"))
	if err != nil || gw.Host == "" {
		fail("CT_GATEWAY_URL must be the gateway's base URL")
	}
	key := secret("CT_AGENT_KEY")
	if !strings.HasPrefix(key(), "ak_") {
		fail("CT_AGENT_KEY or CT_AGENT_KEY_FILE must hold the agent's ak_ key")
	}
	rules := proxy.DefaultRules()
	if raw := os.Getenv("SIDECAR_RULES"); raw != "" {
		if rules, err = proxy.ParseRules(raw); err != nil {
			fail("SIDECAR_RULES", "error", err)
		}
	}
	var ca *proxy.CA
	cf, kf := os.Getenv("SIDECAR_CA_CERT_FILE"), os.Getenv("SIDECAR_CA_KEY_FILE")
	if (cf == "") != (kf == "") {
		fail("SIDECAR_CA_CERT_FILE and SIDECAR_CA_KEY_FILE must both be set or both empty")
	}
	if cf != "" && kf != "" {
		cb, err1 := os.ReadFile(cf)
		kb, err2 := os.ReadFile(kf)
		if err := errors.Join(err1, err2); err != nil {
			fail("sidecar CA files", "error", err)
		}
		if ca, err = proxy.LoadCA(cb, kb); err != nil {
			fail("sidecar CA", "error", err)
		}
	} else if ca, err = proxy.NewCA(); err != nil {
		fail("sidecar CA", "error", err)
	}
	if out := os.Getenv("SIDECAR_CA_OUT"); out != "" {
		if err := os.WriteFile(out, ca.CertPEM, 0o644); err != nil {
			fail("SIDECAR_CA_OUT", "error", err)
		}
	}
	p := proxy.New(proxy.Config{Gateway: gw, AgentKey: key, Rules: rules, CA: ca, Log: log,
		Strict: os.Getenv("SIDECAR_STRICT") == "true", ForwardProviderKey: os.Getenv("SIDECAR_FORWARD_PROVIDER_KEY") == "true"})

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	servers := []*http.Server{
		{Addr: env("SIDECAR_REVERSE_ADDR", "127.0.0.1:15000"), Handler: p.ReverseHandler(), ReadHeaderTimeout: 30 * time.Second},
		{Addr: env("SIDECAR_PROXY_ADDR", "127.0.0.1:15001"), Handler: p.ForwardHandler(), ReadHeaderTimeout: 30 * time.Second},
	}
	errc := make(chan error, 3)
	for _, s := range servers {
		go func() { errc <- s.ListenAndServe() }()
	}
	if addr := os.Getenv("SIDECAR_TRANSPARENT_ADDR"); addr != "" {
		l, err := net.Listen("tcp", addr)
		if err != nil {
			fail("transparent listener", "error", err)
		}
		go func() { errc <- p.ServeTransparent(l) }()
		defer l.Close()
	}
	log.Info("sidecar ready", "gateway", gw.String(), "rules", len(rules), "strict", os.Getenv("SIDECAR_STRICT") == "true")
	select {
	case <-ctx.Done():
	case err := <-errc:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("listener stopped", "error", err)
		}
	}
	sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for _, s := range servers {
		_ = s.Shutdown(sctx)
	}
}
