// Command ingest receives OpenTelemetry traces, attributes them to agents and writes runs
// and spans to ClickHouse.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	coltracepb "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/encoding/gzip"

	"platform/ingest/internal/assemble"
	"platform/ingest/internal/chstore"
	"platform/ingest/internal/config"
	"platform/ingest/internal/directory"
	"platform/ingest/internal/mapper"
	"platform/ingest/internal/server"
)

var _ = gzip.Name // registers the gzip compressor for gRPC clients that compress

func main() {
	cfg, err := config.Load()
	level := slog.LevelInfo
	if cfg != nil && strings.EqualFold(cfg.LogLevel, "debug") {
		level = slog.LevelDebug
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: level})).With("service", "ingest")
	if err != nil {
		log.Error("configuration error", "error", err)
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	store := chstore.New(cfg.ClickHouseURL, cfg.ClickHouseUser, cfg.ClickHousePassword, cfg.ClickHouseDatabase)
	if cfg.MigrateOnStart {
		for attempt := 1; ; attempt++ {
			mctx, cancel := context.WithTimeout(ctx, 60*time.Second)
			err := store.Migrate(mctx)
			cancel()
			if err == nil {
				break
			}
			if attempt >= 20 || ctx.Err() != nil {
				log.Error("clickhouse schema could not be applied", "error", err)
				os.Exit(1)
			}
			log.Warn("waiting for clickhouse", "error", err)
			select {
			case <-ctx.Done():
				log.Info("ingest stopped during migration wait")
				os.Exit(1)
			case <-time.After(3 * time.Second):
			}
		}
	}
	dir := directory.New(cfg.APIURL, cfg.Token, log)
	w := assemble.NewWriter(store, log)
	asm := assemble.New(dir, w, log)
	srv := server.New(dir, asm, w, mapper.New(cfg.BrandSlug, cfg.OutcomeRefAttr), cfg.Token, log)

	go dir.Run(ctx, cfg.DirectoryRefresh)
	writerDone := make(chan struct{})
	asmDone := make(chan struct{})
	wctx, wcancel := context.WithCancel(context.Background())
	go func() { w.Run(wctx); close(writerDone) }()
	go func() { asm.Run(ctx); close(asmDone) }()

	httpSrv := &http.Server{Addr: cfg.HTTPAddr, Handler: srv.HTTP(), ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 60 * time.Second, WriteTimeout: 60 * time.Second, IdleTimeout: 120 * time.Second}
	gs := grpc.NewServer(grpc.MaxRecvMsgSize(32<<20), grpc.MaxConcurrentStreams(256))
	coltracepb.RegisterTraceServiceServer(gs, srv)
	lis, err := net.Listen("tcp", cfg.GRPCAddr)
	if err != nil {
		log.Error("grpc listen", "error", err)
		os.Exit(1)
	}
	errc := make(chan error, 2)
	go func() { errc <- httpSrv.ListenAndServe() }()
	go func() { errc <- gs.Serve(lis) }()
	log.Info("ingest listening", "http", cfg.HTTPAddr, "grpc", cfg.GRPCAddr)
	exitCode := 0
	select {
	case <-ctx.Done():
	case err := <-errc:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("server stopped", "error", err)
			exitCode = 1
		}
	}
	sctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	_ = httpSrv.Shutdown(sctx)
	grpcDone := make(chan struct{})
	go func() { gs.GracefulStop(); close(grpcDone) }()
	select {
	case <-grpcDone:
	case <-time.After(10 * time.Second):
		gs.Stop()
	}
	stop()
	<-asmDone // finalizes open traces into the writer
	wcancel()
	<-writerDone // final flush
	log.Info("ingest stopped")
	if exitCode != 0 {
		os.Exit(exitCode)
	}
}
