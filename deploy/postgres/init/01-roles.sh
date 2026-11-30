#!/bin/sh
# Initialize cimedic_owner, cimedic_app roles and cimedic database, then disable login on bootstrap postgres superuser.
# Table-level grants are applied by C2 migrations (C2-PRIV-01, U4-25).
set -e

: "${PG_OWNER_PASSWORD:?PG_OWNER_PASSWORD must be set}"
: "${PG_APP_PASSWORD:?PG_APP_PASSWORD must be set}"

psql -v ON_ERROR_STOP=1 \
  --username "${POSTGRES_USER:-postgres}" \
  --dbname postgres \
  -v owner_pw="$PG_OWNER_PASSWORD" \
  -v app_pw="$PG_APP_PASSWORD" <<'EOSQL'
SELECT format('CREATE ROLE cimedic_owner LOGIN PASSWORD %L', :'owner_pw')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cimedic_owner')\gexec

SELECT format('CREATE ROLE cimedic_app LOGIN PASSWORD %L', :'app_pw')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cimedic_app')\gexec

SELECT 'CREATE DATABASE cimedic OWNER cimedic_owner'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'cimedic')\gexec

ALTER ROLE postgres WITH NOLOGIN PASSWORD NULL;
EOSQL
