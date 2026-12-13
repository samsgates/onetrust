#!/bin/sh
# Runs once when the Postgres volume is first created. The application connects as a
# non-superuser that owns the schema: superusers bypass row-level security, this role does not.
set -eu
IFS= read -r APP_PASSWORD < /run/secrets/db_app_password
psql -v ON_ERROR_STOP=1 -v app_pw="$APP_PASSWORD" --username "$POSTGRES_USER" --dbname postgres <<'SQL'
CREATE ROLE platform LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'app_pw';
CREATE DATABASE platform OWNER platform;
CREATE DATABASE openfga OWNER platform;
SQL
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname platform -c "REVOKE ALL ON SCHEMA public FROM PUBLIC; ALTER SCHEMA public OWNER TO platform;"
