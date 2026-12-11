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
	"platform/gateway/internal/events"
	"platform/gateway/internal/fga"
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
	srv := server.New(cfg, eng, store, f, log)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go store.Run(ctx, cfg.BundleRefresh, cfg.DirectoryRefresh)
	sinkDone := make(chan struct{})
	go func() { sink.Run(ctx); close(sinkDone) }()

	public := &http.Server{Addr: cfg.ListenAddr, Handler: srv.Public(), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 120 * time.Second}
	internal := &http.Server{Addr: cfg.InternalListenAddr, Handler: srv.Internal(), ReadHeaderTimeout: 10 * time.Second}
	errc := make(chan error, 2)
	go func() { errc <- serve(public, os.Getenv("TLS_CERT_FILE"), os.Getenv("TLS_KEY_FILE")) }()
	go func() { errc <- internal.ListenAndServe() }()
	log.Info("gateway listening", "public", cfg.ListenAddr, "internal", cfg.InternalListenAddr, "events", sink.Enabled(), "fga", f.Configured())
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
	stop()
	<-sinkDone
	log.Info("gateway stopped")
}

func serve(s *http.Server, cert, key string) error {
	if cert != "" && key != "" {
		return s.ListenAndServeTLS(cert, key)
	}
	return s.ListenAndServe()
}
