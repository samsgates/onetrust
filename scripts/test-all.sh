#!/usr/bin/env bash
# Builds and tests every component. Needs Node 22, Go 1.26, Python 3.12+, Java 17+ with Maven,
# .NET 8 SDK, and a Postgres 16+
# reachable at TEST_DATABASE_URL (default postgres://platform:platform@127.0.0.1:5432/platform_test)
# for the API integration tests. ClickHouse is not needed: telemetry calls are tested against fakes.
set -euo pipefail
cd "$(dirname "$0")/.."
step() { printf '\n== %s\n' "$*"; }
step "brand";        ./scripts/check-brand.sh
step "api";          (cd services/api && npm ci --no-audit --no-fund && npm run typecheck && npm run build && npm test)
step "gateway";      (cd services/gateway && go vet ./... && go test ./... && go build ./...)
step "sidecar";      (cd services/sidecar && go vet ./... && go test ./... && go build ./...)
step "ingest";       (cd services/ingest && go vet ./... && go test ./... && go build ./...)
step "intelligence"; (cd services/intelligence && python3 -m pip install -q -r requirements-dev.txt && python3 -m pytest -q)
step "web";          (cd services/web && npm ci --no-audit --no-fund && npm test && npm run build)
step "sdk python";   (cd sdk/python && python3 -m pip install -q -e '.[dev]' && python3 -m pytest -q)
step "sdk ts";       (cd sdk/typescript && npm ci --no-audit --no-fund && npm run build && npm test)
step "sdk java";     (cd sdk/java && mvn -B -q test)
step "sdk dotnet";   (cd sdk/dotnet && dotnet test tests/ControlTower.Sdk.Tests --nologo)
step "cli";          (cd cli && npm ci --no-audit --no-fund && npm run build && npm test)
printf '\nAll components built and tested.\n'
