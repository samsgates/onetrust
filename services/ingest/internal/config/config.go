// Package config reads the ingest service's settings from the environment.
package config

import (
	"fmt"
	"os"
	"strings"
	"time"
)

type Config struct {
	HTTPAddr, GRPCAddr string
	APIURL, Token      string
	ClickHouseURL      string
	ClickHouseUser     string
	ClickHousePassword string
	ClickHouseDatabase string
	BrandSlug          string
	OutcomeRefAttr     string
	DirectoryRefresh   time.Duration
	MigrateOnStart     bool
	LogLevel           string
}

// env reads NAME, or the file named by NAME_FILE (Docker and Kubernetes secrets).
func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	if f := os.Getenv(k + "_FILE"); f != "" {
		if b, err := os.ReadFile(f); err == nil {
			return strings.TrimRight(string(b), "\r\n")
		}
	}
	return d
}

func Load() (*Config, error) {
	c := &Config{
		HTTPAddr: env("INGEST_HTTP_ADDR", ":4318"), GRPCAddr: env("INGEST_GRPC_ADDR", ":4317"),
		APIURL: strings.TrimRight(env("API_INTERNAL_URL", "http://api:8080"), "/"), Token: env("INTERNAL_SERVICE_TOKEN", ""),
		ClickHouseURL: os.Getenv("CLICKHOUSE_URL"), ClickHouseUser: env("CLICKHOUSE_USER", "default"), ClickHousePassword: env("CLICKHOUSE_PASSWORD", ""),
		ClickHouseDatabase: env("CLICKHOUSE_DATABASE", "telemetry"), BrandSlug: env("BRAND_SLUG", "onetrust"),
		OutcomeRefAttr: env("OUTCOME_REF_ATTRIBUTE", env("BRAND_SLUG", "onetrust")+".outcome.ref"),
		MigrateOnStart: env("CLICKHOUSE_MIGRATE_ON_START", "true") == "true", LogLevel: env("LOG_LEVEL", "info"),
	}
	d, err := time.ParseDuration(env("DIRECTORY_REFRESH_INTERVAL", "60s"))
	if err != nil || d < time.Second {
		return nil, fmt.Errorf("DIRECTORY_REFRESH_INTERVAL must be a duration of at least 1s")
	}
	c.DirectoryRefresh = d
	if len(c.Token) < 32 {
		return nil, fmt.Errorf("INTERNAL_SERVICE_TOKEN must be set (at least 32 characters)")
	}
	if c.ClickHouseURL == "" {
		return nil, fmt.Errorf("CLICKHOUSE_URL must be set")
	}
	return c, nil
}
