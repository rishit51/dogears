#!/bin/sh
# Always create a separate project with fresh volumes and a random host port.
set -eu
cd "$(dirname "$0")/.."
export POSTGRES_PASSWORD="$(openssl rand -hex 32)" DOGEAR_PORT=0
export SECRET_KEY="$(openssl rand -hex 32)"
project="dogear_test_$(openssl rand -hex 8)"
compose() { docker compose -p "$project" -f compose.yaml "$@"; }
sql() { compose exec -T db psql -X -v ON_ERROR_STOP=1 -U dogear "$@"; }
probe() {
  compose exec -T backend python - "$1" "$2" <<'PY'
import http.client
import sys
conn = http.client.HTTPConnection("127.0.0.1", 8000, timeout=8)
conn.request("GET", "/health/" + sys.argv[1])
response = conn.getresponse()
print(response.status, response.read())
assert response.status == int(sys.argv[2])
PY
}
trap 'compose down -v --rmi local' EXIT
compose up -d --build --wait
compose exec -T backend alembic upgrade head
worker=$(compose exec -T frontend sh -c 'basename /usr/share/nginx/html/assets/pdf.worker*.mjs')
curl -fsSI "http://$(compose port frontend 80)/assets/$worker" | grep -i '^Content-Type: application/javascript'
probe live 200
probe ready 200
sql < scripts/search-probe.sql
uv run --project backend --locked python scripts/identity_smoke.py "$project"
sql -c 'CREATE TABLE persistence_test AS SELECT 42 AS value'
compose exec -T backend touch /data/persistence_test
compose down
compose up -d --wait
test "$(sql -Atc 'SELECT value FROM persistence_test')" = 42
compose exec -T backend test -f /data/persistence_test
compose stop db
probe ready 503
probe live 200
compose up -d --wait db
probe ready 200
