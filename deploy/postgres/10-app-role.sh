#!/bin/sh
# Runs once when the Postgres volume is first created. The application connects as a
# non-superuser that owns the schema: superusers bypass row-level security, this role does not.
set -eu
APP_PASSWORD="$(cat /run/secrets/db_app_password)"
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<SQL
CREATE ROLE platform LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${APP_PASSWORD}';
CREATE DATABASE platform OWNER platform;
SQL
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname platform -c "REVOKE ALL ON SCHEMA public FROM PUBLIC; ALTER SCHEMA public OWNER TO platform;"
