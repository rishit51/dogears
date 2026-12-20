#!/bin/sh
set -eu
cd "$(dirname "$0")/../backend"
export POSTGRES_PASSWORD="$(openssl rand -hex 32)"
db=$(docker run -d --rm -p 127.0.0.1::5432 -e POSTGRES_PASSWORD -e POSTGRES_USER=dogear -e POSTGRES_DB=dogear_test paradedb/paradedb:0.28.2-pg17)
trap 'docker stop "$db" >/dev/null' EXIT
port=$(docker port "$db" 5432/tcp | cut -d: -f2)
for attempt in $(seq 1 60); do
  if docker exec "$db" pg_isready -q -h 127.0.0.1 -U dogear -d dogear_test; then break; fi
  sleep 1
done
export DOGEAR_TEST_DATABASE_URL="postgresql+psycopg://dogear:$POSTGRES_PASSWORD@127.0.0.1:$port/dogear_test"
uv run --locked pytest tests_integration -q
