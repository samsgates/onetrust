#!/usr/bin/env bash
# Creates ./secrets/* for Docker Compose with fresh random values and an Ed25519 key pair for
# signing policy bundles and evidence packs. Run once per environment. Never commit ./secrets.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
mkdir -p secrets
rand() { openssl rand -base64 48 | tr -d '\n/+=' | cut -c1-48; }
put() { if [ -s "secrets/$1" ]; then echo "keep   secrets/$1"; else printf '%s' "$2" > "secrets/$1"; echo "create secrets/$1"; fi; }
put db_superuser_password "$(rand)"
put db_app_password "$(rand)"
put clickhouse_password "$(rand)"
put auth_token_secret "$(rand)"
put internal_service_token "$(rand)"
put data_encryption_key "$(openssl rand -base64 32 | tr -d '\n')"
put openfga_preshared_key "$(rand)"
if [ ! -s secrets/signing_private_key.pem ]; then
  openssl genpkey -algorithm ed25519 -out secrets/signing_private_key.pem
  openssl pkey -in secrets/signing_private_key.pem -pubout -out secrets/signing_public_key.pem
  echo "create secrets/signing_private_key.pem and signing_public_key.pem"
fi
APP_PW="$(cat secrets/db_app_password)"
put database_url "postgres://platform:${APP_PW}@postgres:5432/platform"
echo
echo "Break-glass admin password (store it in your password manager, it is not saved):"
BG="$(rand | cut -c1-24)"
printf '%s' "$BG" > secrets/bootstrap_admin_password
echo "  $BG"
echo "It is read once by the seed job; delete secrets/bootstrap_admin_password after the first start."
