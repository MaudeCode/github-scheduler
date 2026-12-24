#!/usr/bin/env bash
# Runs a command with a disposable Postgres: scripts/with-postgres.sh bun test
# TEST_DATABASE_URL reaches it from here, and CONTAINER_DATABASE_URL from another container; POSTGRES_CONTAINER is its
# container, which may be stopped and started. POSTGRES_IMAGE picks another version.
set -euo pipefail
image="${POSTGRES_IMAGE:-postgres:17@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57}"
password=postgres-password-for-tests
id="$(docker run -d -e POSTGRES_PASSWORD="$password" -p 127.0.0.1::5432 "$image")"
trap 'docker rm -f -v "$id" >/dev/null' EXIT
# The server that sets the database up listens on no network, so an answer over it is from the one that stays.
ready() { docker exec -e PGPASSWORD="$password" "$id" psql -h 127.0.0.1 -U postgres -c 'SELECT 1' >/dev/null 2>&1; }
for _ in $(seq 60); do ready && break; sleep 0.5; done
ready || { docker logs "$id" >&2; exit 1; }
export TEST_DATABASE_URL="postgres://postgres:$password@$(docker port "$id" 5432/tcp | head -1)/postgres"
export CONTAINER_DATABASE_URL="postgres://postgres:$password@$(docker inspect -f '{{.NetworkSettings.Networks.bridge.IPAddress}}' "$id"):5432/postgres"
export POSTGRES_CONTAINER="$id"
"$@"
