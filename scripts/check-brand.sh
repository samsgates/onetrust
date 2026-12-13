#!/usr/bin/env bash
# The product name lives in brand.config.json. The API, web console and CLI read it at build or
# start time. Five places cannot read JSON at runtime (the Go ingest defaults and the four SDKs),
# so they carry the slug as a fallback; this script checks they match, and --fix rewrites them.
# It also fails if the display name is hard-coded anywhere in source.
set -euo pipefail
cd "$(dirname "$0")/.."
python3 - "${1:-}" <<'PY'
import json, pathlib, re, sys

fix = len(sys.argv) > 1 and sys.argv[1] == "--fix"
cfg = json.loads(pathlib.Path("brand.config.json").read_text("utf-8"))
slug = cfg["slug"]
name = cfg["name"]

patterns = [
    ("services/ingest/internal/config/config.go", r'("BRAND_SLUG",\s*")([a-z0-9-]+)(")'),
    ("sdk/python/controltower/telemetry.py", r'("CT_BRAND_SLUG",\s*")([a-z0-9-]+)(")'),
    ("sdk/typescript/src/telemetry.ts", r"(CT_BRAND_SLUG'\)\s*\?\?\s*')([a-z0-9-]+)(')"),
    ("sdk/java/src/main/java/io/controltower/sdk/Telemetry.java", r'(CT_BRAND_SLUG"\),\s*")([a-z0-9-]+)(")'),
    ("sdk/dotnet/src/ControlTower.Sdk/Telemetry.cs", r'(CT_BRAND_SLUG"\)\s*\?\?\s*")([a-z0-9-]+)(")'),
]

status = 0
for rel, pat in patterns:
    p = pathlib.Path(rel)
    text = p.read_text("utf-8")
    m = re.search(pat, text)
    if not m:
        print(f"MISMATCH {rel}: fallback slug pattern not found")
        status = 1
        continue
    cur = m.group(2)
    if cur != slug:
        if fix:
            updated = re.sub(pat, rf"\g<1>{slug}\g<3>", text)
            p.write_text(updated, "utf-8")
            print(f"fixed  {rel} ({cur} -> {slug})")
        else:
            print(f"MISMATCH {rel} has slug '{cur}', brand.config.json has '{slug}' (run with --fix)")
            status = 1

skip_dirs = {"node_modules", "dist", ".venv", "docs", "target", "bin", "obj", ".git"}
skip_files = {"brand.config.json", "README.md", "package-lock.json"}
hits = []
for root_name in ("services", "sdk", "cli", "deploy"):
    root = pathlib.Path(root_name)
    if not root.exists():
        continue
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        if any(part in skip_dirs for part in path.parts):
            continue
        fn = path.name
        if fn in skip_files or ".test." in fn or fn.endswith("_test.go"):
            continue
        try:
            data = path.read_bytes()
        except OSError:
            continue
        if b"\x00" in data:
            continue
        if name.encode("utf-8") in data:
            hits.append(str(path))

if hits:
    print(f'Display name "{name}" is hard-coded in:')
    for h in sorted(hits):
        print(h)
    status = 1

if status == 0:
    print(f'Brand check passed: name "{name}", slug "{slug}"')
sys.exit(status)
PY
