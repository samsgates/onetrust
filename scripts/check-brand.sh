#!/usr/bin/env bash
# The product name lives in brand.config.json. The API, web console and CLI read it at build or
# start time. Three places cannot read JSON at runtime (the Go ingest defaults and the two SDKs),
# so they carry the slug as a fallback; this script checks they match, and --fix rewrites them.
# It also fails if the display name is hard-coded anywhere in source.
set -euo pipefail
cd "$(dirname "$0")/.."
slug=$(python3 -c 'import json;print(json.load(open("brand.config.json"))["slug"])')
name=$(python3 -c 'import json;print(json.load(open("brand.config.json"))["name"])')
fallbacks=(services/ingest/internal/config/config.go sdk/python/controltower/telemetry.py sdk/typescript/src/telemetry.ts)
status=0
for f in "${fallbacks[@]}"; do
  current=$(grep -oE '"BRAND_SLUG", "[a-z0-9-]+"|"CT_BRAND_SLUG", "[a-z0-9-]+"|CT_BRAND_SLUG'"'"'\) \?\? '"'"'[a-z0-9-]+' "$f" | head -1 | grep -oE '[a-z0-9-]+["'"'"']?$' | tr -d "\"'")
  if [ "$current" != "$slug" ]; then
    if [ "${1:-}" = "--fix" ]; then
      sed -i -E "s/(\"BRAND_SLUG\", \")$current\"/\1$slug\"/g; s/(\"CT_BRAND_SLUG\", \")$current\"/\1$slug\"/; s/(CT_BRAND_SLUG'\) \?\? ')$current'/\1$slug'/" "$f"
      echo "fixed  $f ($current -> $slug)"
    else
      echo "MISMATCH $f has slug '$current', brand.config.json has '$slug' (run with --fix)"; status=1
    fi
  fi
done
# The Java and .NET SDKs: System.getenv("CT_BRAND_SLUG"), "<slug>" and GetEnvironmentVariable("CT_BRAND_SLUG") ?? "<slug>".
for f in sdk/java/src/main/java/io/controltower/sdk/Telemetry.java sdk/dotnet/src/ControlTower.Sdk/Telemetry.cs; do
  current=$(grep -oE 'CT_BRAND_SLUG"\)(, | \?\? )"[a-z0-9-]+"' "$f" | head -1 | grep -oE '"[a-z0-9-]+"$' | tr -d '"')
  if [ "$current" != "$slug" ]; then
    if [ "${1:-}" = "--fix" ]; then
      sed -i -E "s/(CT_BRAND_SLUG\"\\))(, | \\?\\? )\"$current\"/\1\2\"$slug\"/" "$f"
      echo "fixed  $f ($current -> $slug)"
    else
      echo "MISMATCH $f has slug '$current', brand.config.json has '$slug' (run with --fix)"; status=1
    fi
  fi
done
hits=$(grep -rIl --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=.venv --exclude-dir=docs --exclude-dir=target --exclude-dir=bin --exclude-dir=obj \
  --exclude=brand.config.json --exclude=README.md --exclude='*.test.*' --exclude='*_test.go' --exclude=package-lock.json \
  -e "$name" services sdk cli deploy 2>/dev/null || true)
if [ -n "$hits" ]; then echo "Display name \"$name\" is hard-coded in:"; echo "$hits"; status=1; fi
[ $status -eq 0 ] && echo "Brand check passed: name \"$name\", slug \"$slug\""
exit $status
