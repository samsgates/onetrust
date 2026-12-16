// Command gateway is the inline guardrail gateway: it authenticates agents, evaluates the
// tenant's signed policy bundle with embedded OPA, and proxies model and MCP tool calls.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
	_ "time/tzdata" // policies use time zones; do not depend on the image's zoneinfo

	"platform/gateway/internal/bundle"
	"platform/gateway/internal/config"
	"platform/gateway/internal/control"
	"platform/gateway/internal/creds"
	"platform/gateway/internal/events"
	"platform/gateway/internal/fga"
	"platform/gateway/internal/moderation"
	"platform/gateway/internal/server"
)

func main() {
	cfg, err := config.Load()
	level := slog.LevelInfo
	if cfg != nil && strings.EqualFold(cfg.LogLevel, "debug") {
		level = slog.LevelDebug
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: level})).With("service", "gateway")
	if err != nil {
		log.Error("configuration error", "error", err)
		os.Exit(2)
	}
	ctl := control.New(cfg.APIURL, cfg.InternalToken)
	var pub []byte
	if cfg.BundlePublicKeyPEM != "" {
		k, err := bundle.ParsePublicKey(cfg.BundlePublicKeyPEM)
		if err != nil {
			log.Error("bundle public key", "error", err)
			os.Exit(2)
		}
		pub = k
	} else {
		// Only reachable with ALLOW_UNPINNED_BUNDLE_KEY=true (development): trust on first use.
		var out struct {
			PublicKeyPEM string `json:"public_key_pem"`
		}
		for {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			_, err := ctl.Do(ctx, http.MethodGet, "/internal/signing-key", "", nil, &out)
			cancel()
			if err == nil {
				break
			}
			log.Warn("waiting for the control plane signing key", "error", err)
			time.Sleep(3 * time.Second)
		}
		k, err := bundle.ParsePublicKey(out.PublicKeyPEM)
		if err != nil {
			log.Error("signing key", "error", err)
			os.Exit(2)
		}
		log.Warn("bundle signing key fetched from the control plane (unpinned); pin BUNDLE_PUBLIC_KEY_PEM in production")
		pub = k
	}
	store := bundle.NewStore(ctl, pub, log)
	f := fga.New(cfg.OpenFGAURL, cfg.OpenFGAStoreID, cfg.OpenFGAModelID, cfg.OpenFGAToken, cfg.FGACacheTTL)
	store.OnReload = func(string, int64) { f.Invalidate() }
	sink := events.NewSink(cfg.ClickHouseURL, cfg.ClickHouseUser, cfg.ClickHousePassword, cfg.ClickHouseDatabase, log)
	eng := server.NewEngine(store, f, sink, ctl, log, cfg.RecordDecisionInput)
	eng.FGARequired = cfg.OpenFGARequired
	if m := cfg.Moderation; m.URL != "" {
		eng.Moderator = &moderation.Client{URL: m.URL, Model: m.Model, APIKey: m.APIKey, Timeout: m.Timeout, MaxChars: m.MaxChars,
			HTTP: &http.Client{Timeout: m.Timeout + time.Second}}
		log.Info("output shield moderation model configured", "url", m.URL, "model", m.Model)
	} else {
		log.Warn("MODERATION_URL not set: the output shield checks attack code only, not harmful content or jailbreaks")
	}
	srv := server.New(cfg, eng, store, f, log)
	mcpSink := events.NewMCPSink(cfg.ClickHouseURL, cfg.ClickHouseUser, cfg.ClickHousePassword, cfg.ClickHouseDatabase, log)
	srv.MCPCalls = mcpSink
	if cfg.Vault.Addr != "" {
		v, err := creds.NewVault(creds.VaultConfig{Addr: cfg.Vault.Addr, Mount: cfg.Vault.Mount, Namespace: cfg.Vault.Namespace, Token: cfg.Vault.Token,
			K8sRole: cfg.Vault.K8sRole, K8sMount: cfg.Vault.K8sMount})
		if err != nil {
			log.Error("vault", "error", err)
			os.Exit(2)
		}
		srv.Creds = creds.NewResolver(v, cfg.Vault.Path, cfg.Vault.CacheTTL, cfg.ProviderPassthrough)
	}
	srv.Creds.SetControlPlane(controlPlaneCreds{ctl: ctl}, 60*time.Second)
	if cfg.ProviderPassthrough {
		log.Warn("PROVIDER_PASSTHROUGH=true: tenants that opt in may send their own provider keys; agents then hold provider credentials")
	}

	certFile, keyFile := os.Getenv("TLS_CERT_FILE"), os.Getenv("TLS_KEY_FILE")
	if (certFile == "") != (keyFile == "") {
		log.Error("configuration error", "error", "TLS_CERT_FILE and TLS_KEY_FILE must both be set or both empty")
		os.Exit(2)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	bgCtx, bgCancel := context.WithCancel(context.Background())
	defer bgCancel()
	go store.Run(bgCtx, cfg.BundleRefresh, cfg.DirectoryRefresh)
	sinkDone := make(chan struct{})
	mcpDone := make(chan struct{})
	go func() { sink.Run(bgCtx); close(sinkDone) }()
	go func() { mcpSink.Run(bgCtx); close(mcpDone) }()

	public := &http.Server{Addr: cfg.ListenAddr, Handler: srv.Public(), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 120 * time.Second}
	internal := &http.Server{Addr: cfg.InternalListenAddr, Handler: srv.Internal(), ReadHeaderTimeout: 10 * time.Second}
	errc := make(chan error, 2)
	go func() { errc <- serve(public, certFile, keyFile) }()
	go func() { errc <- internal.ListenAndServe() }()
	log.Info("gateway listening", "public", cfg.ListenAddr, "internal", cfg.InternalListenAddr, "events", sink.Enabled(), "fga", f.Configured(), "fga_required", cfg.OpenFGARequired,
		"model_key_manager", true, "vault", cfg.Vault.Addr != "", "provider_passthrough", cfg.ProviderPassthrough, "stream_output_check", cfg.StreamOutputCheck)
	select {
	case <-ctx.Done():
	case err := <-errc:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("server stopped", "error", err)
		}
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = public.Shutdown(shutdown)
	_ = internal.Shutdown(shutdown)
	// Cancel background loops only after HTTP servers finish draining in-flight requests.
	bgCancel()
	<-sinkDone
	<-mcpDone
	log.Info("gateway stopped")
}

func serve(s *http.Server, cert, key string) error {
	if cert != "" && key != "" {
		return s.ListenAndServeTLS(cert, key)
	}
	return s.ListenAndServe()
}

type controlPlaneCreds struct{ ctl *control.Client }

func (c controlPlaneCreds) Fetch(ctx context.Context, tenantID string) ([]creds.ControlPlaneCred, error) {
	items, err := c.ctl.ProviderCredentials(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	out := make([]creds.ControlPlaneCred, 0, len(items))
	for _, it := range items {
		out = append(out, creds.ControlPlaneCred{
			Provider:     it.Provider,
			UpstreamName: it.UpstreamName,
			APIKey:       it.APIKey,
			Style:        it.Style,
			BaseURL:      it.BaseURL,
			Region:       it.Region,
			AuthHeader:   it.AuthHeader,
		})
	}
	return out, nil
}
