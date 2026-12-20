#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PROJECT_NAME="dogear_m12_bench_$$"
OUTPUT_JSON="${1:-${DOGEAR_BENCH_OUTPUT:-/tmp/dogear-m12-bench-results.json}}"

export COMPOSE_PROJECT_NAME="$PROJECT_NAME"
export POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-bench_pg_secret_2026}"
export SECRET_KEY="${SECRET_KEY:-bench_session_secret_key_for_isolated_m12_stack}"
export COOKIE_SECURE="${COOKIE_SECURE:-false}"
export DOGEAR_PORT="0"

compose_cmd() {
  docker compose \
    -p "$PROJECT_NAME" \
    -f "$REPO_ROOT/compose.yaml" \
    -f "$REPO_ROOT/scripts/bench/compose.bench.yaml" \
    "$@"
}

cleanup() {
  compose_cmd down -v --rmi local --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT

cd "$REPO_ROOT"

compose_cmd build backend frontend >/dev/null
compose_cmd up -d db >/dev/null

# Wait for ParadeDB / Postgres healthcheck
for _ in $(seq 1 60); do
  status="$(docker inspect -f '{{.State.Health.Status}}' "$(compose_cmd ps -q db)" 2>/dev/null || echo "")"
  if [ "$status" = "healthy" ]; then
    break
  fi
  sleep 1
done

compose_cmd run --rm --no-deps -T backend alembic upgrade head >/dev/null
compose_cmd up -d backend frontend >/dev/null

for _ in $(seq 1 60); do
  status="$(docker inspect -f '{{.State.Health.Status}}' "$(compose_cmd ps -q backend)" 2>/dev/null || echo "")"
  if [ "$status" = "healthy" ]; then
    break
  fi
  sleep 1
done

bound_port="$(compose_cmd port frontend 80 | awk -F: '{print $NF}')"
if [ -z "$bound_port" ]; then
  echo "Failed to resolve dynamically bound frontend port" >&2
  exit 1
fi
BASE_URL="http://127.0.0.1:${bound_port}"

# Wait until frontend nginx proxies /health/ready cleanly
for _ in $(seq 1 30); do
  if curl -fsS "${BASE_URL}/health/ready" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

uv run --project "$REPO_ROOT/backend" --locked python "$REPO_ROOT/scripts/bench/run_benchmarks.py" \
  --base-url "$BASE_URL" \
  --project-name "$PROJECT_NAME" \
  --compose-file "$REPO_ROOT/compose.yaml" \
  --compose-file "$REPO_ROOT/scripts/bench/compose.bench.yaml" \
  --template-pdf "$REPO_ROOT/tests/fixtures/text.pdf" \
  --output-json "$OUTPUT_JSON"
