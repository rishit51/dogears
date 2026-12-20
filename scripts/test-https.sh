#!/usr/bin/env bash
# Use only a disposable loopback deployment and Caddy's private localhost CA.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
project="dogear_tls_$(openssl rand -hex 6)"
export DOGEAR_DOMAIN=localhost
export SECRET_KEY="$(openssl rand -hex 32)" POSTGRES_PASSWORD="$(openssl rand -hex 32)"
cat > "$tmp/local.yaml" <<'YAML'
services:
  tls-proxy:
    ports: !override
      - "127.0.0.1:0:443"
YAML
compose() { docker compose -p "$project" -f compose.yaml -f compose.https.yaml -f "$tmp/local.yaml" "$@"; }
cleanup() {
  compose down -v --rmi local
  rm -rf "$tmp"
}
trap cleanup EXIT
compose up -d --build --wait
compose exec -T backend alembic upgrade head
port=$(compose port tls-proxy 443)
origin="https://localhost:${port##*:}"
compose cp tls-proxy:/data/caddy/pki/authorities/local/root.crt "$tmp/root.crt"
https() { curl --noproxy '*' -sS --cacert "$tmp/root.crt" --resolve "localhost:${port##*:}:127.0.0.1" "$@"; }
https -f -D "$tmp/headers" "$origin/" >/dev/null
grep -qi '^strict-transport-security: max-age=31536000' "$tmp/headers"
test "$(https -o /dev/null -w '%{http_code}' "$origin/metrics")" = 404
https -f -D "$tmp/headers" -c "$tmp/cookies" "$origin/api/v1/auth/csrf" > "$tmp/token"
grep -qi '^set-cookie: .*secure' "$tmp/headers"
token=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])' < "$tmp/token")
test "$(https -o /dev/null -w '%{http_code}' -b "$tmp/cookies" -H "Origin: $origin" -H "X-CSRF-Token: $token" -H 'Content-Type: application/json' -d '{"email":"missing@example.org","password":"local-test-only"}' "$origin/api/v1/auth/login")" = 401
echo 'Local TLS, HSTS, secure cookie, same-origin login routing and metrics isolation passed'
