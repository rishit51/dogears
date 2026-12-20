#!/usr/bin/env bash
set -euo pipefail
umask 077

OPS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$OPS_DIR/../.." && pwd)"

COMPOSE_FILES=("$REPO_ROOT/compose.yaml")
if [ -n "${DOGEAR_COMPOSE_FILES:-}" ]; then
  IFS=':' read -r -a COMPOSE_FILES <<<"$DOGEAR_COMPOSE_FILES"
fi

compose_cmd() {
  local args=()
  for f in "${COMPOSE_FILES[@]}"; do
    args+=(-f "$f")
  done
  docker compose "${args[@]}" "$@"
}

is_direct_mode() {
  [ "${DOGEAR_OPS_MODE:-}" = "direct" ] || [ -n "${DATABASE_URL:-}" ]
}

require_direct_writers_stopped() {
  local flag="${1:-}"
  if [ "$flag" = "1" ] || [ "${DOGEAR_WRITERS_STOPPED:-}" = "1" ]; then
    return 0
  fi
  echo "Error: direct mode requires all backend writers/workers to be stopped first." >&2
  echo "Re-run with --writers-stopped (or DOGEAR_WRITERS_STOPPED=1) once writers are quiesced." >&2
  exit 2
}

# Create a 0600 PGPASSFILE from DATABASE_URL and export libpq non-secret vars
# so credentials never appear in process command-line arguments.
setup_direct_pg_env() {
  local url="$1"
  local pgpass_file="$2"
  local exports
  exports="$(
    DOGEAR_DIRECT_URL="$url" python3 - "$pgpass_file" <<'PY'
import os
import shlex
import sys
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

raw_url, pgpass_path_str = os.environ["DOGEAR_DIRECT_URL"], sys.argv[1]
normalized = raw_url.replace("postgresql+psycopg://", "postgresql://", 1)
parsed = urlparse(normalized)

host = parsed.hostname or "127.0.0.1"
port = str(parsed.port or 5432)
dbname = (parsed.path or "/postgres").lstrip("/") or "postgres"
user = unquote(parsed.username or "")
password = unquote(parsed.password or "")
query = parse_qs(parsed.query)
sslmode = query.get("sslmode", [""])[0]

def escape_pgpass(val: str) -> str:
    return val.replace("\\", "\\\\").replace(":", "\\:")

line = f"{escape_pgpass(host)}:{escape_pgpass(port)}:{escape_pgpass(dbname)}:{escape_pgpass(user)}:{escape_pgpass(password)}\n"
pgpass_path = Path(pgpass_path_str)
fd = os.open(pgpass_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
try:
    os.write(fd, line.encode("utf-8"))
finally:
    os.close(fd)

print(f"export PGHOST={shlex.quote(host)}")
print(f"export PGPORT={shlex.quote(port)}")
print(f"export PGDATABASE={shlex.quote(dbname)}")
print(f"export PGUSER={shlex.quote(user)}")
print(f"export PGPASSFILE={shlex.quote(pgpass_path_str)}")
if sslmode:
    print(f"export PGSSLMODE={shlex.quote(sslmode)}")
PY
  )" || return 1
  unset PGPASSWORD
  eval "$exports"
}

run_compose_backend_ephemeral() {
  compose_cmd run --rm --no-deps -T backend "$@"
}

run_backend_cli() {
  if is_direct_mode; then
    (cd "$REPO_ROOT/backend" && uv run --no-sync python -m app.cli "$@")
  else
    run_compose_backend_ephemeral python -m app.cli "$@"
  fi
}

run_backend_alembic() {
  if is_direct_mode; then
    (cd "$REPO_ROOT/backend" && uv run --no-sync alembic "$@")
  else
    run_compose_backend_ephemeral alembic "$@"
  fi
}

compute_sha256() {
  sha256sum "$1" | awk '{print $1}'
}
