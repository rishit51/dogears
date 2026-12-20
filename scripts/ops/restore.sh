#!/usr/bin/env bash
# Coordinated clean-host / clean-database restore from a Dogear backup bundle.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ops/_common.sh
source "$SCRIPT_DIR/_common.sh"

usage() {
  cat <<'EOF'
Usage: scripts/ops/restore.sh <backup-dir> --yes [--writers-stopped]

Preflight runs BEFORE stopping services or modifying DB/storage:
  1. Verifies bundle.sha256 against manifest.json
  2. Verifies database.dump SHA-256, byte size, and pg_restore archive TOC readability
  3. Verifies storage/storage-manifest.json SHA-256 and EVERY backed-up file digest

Once preflight passes:
  - Compose mode stops backend during restore, restores database inside an atomic
    transaction (`pg_restore --single-transaction --clean`), runs migrations, streams
    storage tar to ephemeral `docker compose run --rm --no-deps`, runs recovery &
    DB<->storage SHA-256 audit, and restarts backend.
  - Direct mode requires --writers-stopped (or DOGEAR_WRITERS_STOPPED=1).
EOF
}

if [ $# -lt 1 ] || [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit $([ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ] && echo 0 || echo 2)
fi

BACKUP_ARG="$1"
shift
CONFIRM=""
WRITERS_STOPPED_FLAG=""

while [ $# -gt 0 ]; do
  case "$1" in
    --yes)
      CONFIRM="1"
      shift
      ;;
    --writers-stopped)
      WRITERS_STOPPED_FLAG="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ "$CONFIRM" != "1" ]; then
  echo "Error: restore overwrites target data; pass --yes to confirm." >&2
  exit 2
fi

if [ ! -d "$BACKUP_ARG" ]; then
  echo "Error: backup directory not found: $BACKUP_ARG" >&2
  exit 1
fi
BACKUP_DIR="$(cd "$BACKUP_ARG" && pwd)"

if is_direct_mode; then
  require_direct_writers_stopped "$WRITERS_STOPPED_FLAG"
fi

BUNDLE_SHA_FILE="$BACKUP_DIR/bundle.sha256"
MANIFEST_FILE="$BACKUP_DIR/manifest.json"
DB_DUMP_FILE="$BACKUP_DIR/database.dump"
STORAGE_DIR="$BACKUP_DIR/storage"
STORAGE_MANIFEST_FILE="$STORAGE_DIR/storage-manifest.json"

for req_file in "$BUNDLE_SHA_FILE" "$MANIFEST_FILE" "$DB_DUMP_FILE" "$STORAGE_MANIFEST_FILE"; do
  if [ ! -f "$req_file" ]; then
    echo "Error: incomplete backup bundle (missing $req_file)" >&2
    exit 1
  fi
done

# ---------------------------------------------------------------------------
# Phase 1: Full preflight BEFORE touching target database or storage
# ---------------------------------------------------------------------------
if ! (cd "$BACKUP_DIR" && sha256sum -c --status bundle.sha256); then
  echo "Error: bundle.sha256 verification failed for manifest.json" >&2
  exit 1
fi

python3 - "$MANIFEST_FILE" "$DB_DUMP_FILE" "$STORAGE_MANIFEST_FILE" "$STORAGE_DIR" <<'PY'
import hashlib
import json
import os
import posixpath
import sys
from pathlib import Path

manifest = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
db_dump_path = Path(sys.argv[2])
storage_manifest_path = Path(sys.argv[3])
storage_dir = Path(sys.argv[4])

def sha256_and_size(path: Path) -> tuple[str, int]:
    h = hashlib.sha256()
    sz = 0
    with path.open("rb") as fh:
        while chunk := fh.read(262144):
            h.update(chunk)
            sz += len(chunk)
    return h.hexdigest(), sz

expected_db_sha = manifest["database"]["sha256"]
expected_db_size = int(manifest["database"]["size_bytes"])
actual_db_sha, actual_db_size = sha256_and_size(db_dump_path)
if actual_db_sha != expected_db_sha or actual_db_size != expected_db_size:
    raise SystemExit(
        f"database.dump mismatch: expected {expected_db_sha} ({expected_db_size}B), "
        f"got {actual_db_sha} ({actual_db_size}B)"
    )

expected_sm_sha = manifest["storage"]["manifest_sha256"]
actual_sm_sha, _ = sha256_and_size(storage_manifest_path)
if actual_sm_sha != expected_sm_sha:
    raise SystemExit(
        f"storage-manifest.json mismatch: expected {expected_sm_sha}, got {actual_sm_sha}"
    )

storage_manifest = json.loads(storage_manifest_path.read_text(encoding="utf-8"))
raw_objects = storage_manifest.get("objects")
if not isinstance(raw_objects, list):
    raise SystemExit("Invalid storage-manifest.json: objects must be a list")

files_root = (storage_dir / "files").resolve()
for entry in raw_objects:
    raw_key = str(entry["key"])
    norm_key = posixpath.normpath(raw_key)
    if norm_key != raw_key or raw_key.startswith("/") or norm_key.startswith(".."):
        raise SystemExit(f"Unsafe key in storage-manifest.json: {raw_key}")
    file_path = (files_root / norm_key).resolve()
    if not file_path.is_relative_to(files_root) or not file_path.is_file():
        raise SystemExit(f"Missing backed-up file: {raw_key}")
    actual_sha, actual_sz = sha256_and_size(file_path)
    if actual_sha != entry["sha256"] or actual_sz != int(entry["size_bytes"]):
        raise SystemExit(f"Backed-up file digest mismatch: {raw_key}")
PY

# Verify pg_restore TOC readability and prepare filtered TOC BEFORE modifying target
TOC_HOST_TMP="$(mktemp "${TMPDIR:-/tmp}/dogear-restore-toc.XXXXXX")"
PGPASS_TMP=""
BACKEND_WAS_RUNNING=""
DB_CONTAINER_TMP=""

cleanup() {
  local exit_code=$?
  rm -f "$TOC_HOST_TMP"
  if [ -n "$PGPASS_TMP" ]; then
    rm -f "$PGPASS_TMP"
  fi
  if [ -n "$DB_CONTAINER_TMP" ]; then
    compose_cmd exec -T db rm -rf "$DB_CONTAINER_TMP" >/dev/null 2>&1 || true
  fi
  if [ -n "$BACKEND_WAS_RUNNING" ]; then
    echo "Restore interrupted. Backend left stopped. Verify database and storage before starting it." >&2
  fi
  exit "$exit_code"
}
trap cleanup EXIT

if is_direct_mode; then
  read -r -a pg_restore_cmd <<<"${DOGEAR_PG_RESTORE:-pg_restore}"
  read -r -a psql_cmd <<<"${DOGEAR_PSQL:-psql}"
  if ! "${pg_restore_cmd[@]}" -l <"$DB_DUMP_FILE" \
    | grep -vE ' SCHEMA - public | COMMENT - SCHEMA public | EXTENSION ' >"$TOC_HOST_TMP"; then
    echo "Error: database.dump failed archive TOC verification" >&2
    exit 1
  fi

  PGPASS_TMP="$(mktemp "${TMPDIR:-/tmp}/dogear-pgpass.XXXXXX")"
  setup_direct_pg_env "$DATABASE_URL" "$PGPASS_TMP"

  "${psql_cmd[@]}" -v ON_ERROR_STOP=1 -c "CREATE EXTENSION IF NOT EXISTS pg_search;" >/dev/null
  # Support host pg_restore or wrapper seamlessly via stdin/private TOC list
  "${pg_restore_cmd[@]}" --single-transaction --clean --if-exists --no-owner --no-acl \
    -d "$PGDATABASE" -L "$TOC_HOST_TMP" "$DB_DUMP_FILE"
  run_backend_alembic upgrade head
  run_backend_cli restore-storage --input-dir "$STORAGE_DIR" --clean
else
  if ! compose_cmd exec -T db pg_restore -l <"$DB_DUMP_FILE" \
    | grep -vE ' SCHEMA - public | COMMENT - SCHEMA public | EXTENSION ' >"$TOC_HOST_TMP"; then
    echo "Error: database.dump failed archive TOC verification" >&2
    exit 1
  fi

  # ---------------------------------------------------------------------------
  # Phase 2: Quiesce backend, perform atomic DB restore + storage restore
  # ---------------------------------------------------------------------------
  BACKEND_WAS_RUNNING="$(compose_cmd ps --status running -q backend)"
  if [ -n "$BACKEND_WAS_RUNNING" ]; then
    compose_cmd stop backend >/dev/null
  fi

  PG_USER="${POSTGRES_USER:-dogear}"
  PG_DB="${POSTGRES_DB:-dogear}"
  compose_cmd exec -T db psql -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 \
    -c "CREATE EXTENSION IF NOT EXISTS pg_search;" >/dev/null

  DB_CONTAINER_TMP="$(compose_cmd exec -T db sh -c 'umask 077 && mktemp -d /tmp/dogear-db-restore.XXXXXX')"
  compose_cmd exec -T db sh -c 'umask 077 && cat > "$1/db.dump"' _ "$DB_CONTAINER_TMP" <"$DB_DUMP_FILE"
  compose_cmd exec -T db sh -c 'umask 077 && cat > "$1/toc.list"' _ "$DB_CONTAINER_TMP" <"$TOC_HOST_TMP"
  compose_cmd exec -T db pg_restore \
    --single-transaction --clean --if-exists --no-owner --no-acl \
    -L "$DB_CONTAINER_TMP/toc.list" \
    -U "$PG_USER" -d "$PG_DB" "$DB_CONTAINER_TMP/db.dump"
  compose_cmd exec -T db rm -rf "$DB_CONTAINER_TMP"
  DB_CONTAINER_TMP=""

  run_backend_alembic upgrade head
  tar -C "$STORAGE_DIR" -cf - . | run_compose_backend_ephemeral python -m app.cli restore-storage --stdin-tar --clean
fi

if [ -n "$PGPASS_TMP" ]; then
  rm -f "$PGPASS_TMP"
  PGPASS_TMP=""
fi

run_backend_cli recover
run_backend_cli verify-storage-checksums

if [ -n "$BACKEND_WAS_RUNNING" ]; then
  compose_cmd start backend >/dev/null
  BACKEND_WAS_RUNNING=""
fi
trap - EXIT
rm -f "$TOC_HOST_TMP"
