#!/usr/bin/env bash
# Coordinated Dogear PostgreSQL + private storage backup (local or S3-compatible).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ops/_common.sh
source "$SCRIPT_DIR/_common.sh"

usage() {
  cat <<'EOF'
Usage: scripts/ops/backup.sh <backup-dir> [--writers-stopped]

Creates a private (0700/0600) coordinated snapshot with zero live writers:
  - database.dump (PostgreSQL custom-format --schema=public dump via pg_dump)
  - storage/ (files/ + storage-manifest.json with per-object SHA-256 digests)
  - manifest.json (Alembic head, database.dump SHA-256, storage-manifest.json SHA-256)
  - bundle.sha256 (SHA-256 digest covering manifest.json)

Consistency guarantees:
  - Compose mode stops the backend service during backup, runs ephemeral CLI via
    `docker compose run --rm --no-deps`, and restores prior backend running state on exit.
  - Direct mode (DATABASE_URL / DOGEAR_OPS_MODE=direct) requires --writers-stopped
    (or DOGEAR_WRITERS_STOPPED=1) to confirm live writers are stopped.
EOF
}

if [ $# -lt 1 ] || [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit $([ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ] && echo 0 || echo 2)
fi

DEST_ARG="$1"
shift
WRITERS_STOPPED_FLAG=""
while [ $# -gt 0 ]; do
  case "$1" in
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

PARENT_DIR="$(mkdir -p "$(dirname "$DEST_ARG")" && chmod 0700 "$(dirname "$DEST_ARG")" && cd "$(dirname "$DEST_ARG")" && pwd)"
TARGET_DIR="${PARENT_DIR}/$(basename "$DEST_ARG")"
if [ -e "$TARGET_DIR" ]; then
  echo "Error: destination already exists: $TARGET_DIR" >&2
  exit 1
fi

if is_direct_mode; then
  require_direct_writers_stopped "$WRITERS_STOPPED_FLAG"
fi

STAGING_DIR="$(mktemp -d "${PARENT_DIR}/.dogear-backup.XXXXXX")"
PGPASS_TMP=""
BACKEND_WAS_RUNNING=""

cleanup() {
  local exit_code=$?
  if [ -n "$PGPASS_TMP" ]; then
    rm -f "$PGPASS_TMP"
  fi
  if [ -n "$BACKEND_WAS_RUNNING" ]; then
    compose_cmd start backend >/dev/null 2>&1 || true
  fi
  rm -rf "$STAGING_DIR"
  exit "$exit_code"
}
trap cleanup EXIT

chmod 0700 "$STAGING_DIR"
mkdir -m 0700 "$STAGING_DIR/storage"

if is_direct_mode; then
  PGPASS_TMP="$(mktemp "${STAGING_DIR}/.pgpass.XXXXXX")"
  setup_direct_pg_env "$DATABASE_URL" "$PGPASS_TMP"

  ALEMBIC_HEAD="$(run_backend_alembic current | awk '!/^\{/ && NF > 0 {print $1}' | tail -n 1)"
  ALEMBIC_HEAD="${ALEMBIC_HEAD:-unknown}"

  read -r -a pg_dump_cmd <<<"${DOGEAR_PG_DUMP:-pg_dump}"
  "${pg_dump_cmd[@]}" --format=custom --schema=public --no-owner --no-acl \
    >"$STAGING_DIR/database.dump"
  chmod 0600 "$STAGING_DIR/database.dump"

  run_backend_cli backup-storage --output-dir "$STAGING_DIR/storage" >/dev/null
else
  BACKEND_WAS_RUNNING="$(compose_cmd ps --status running -q backend)"
  if [ -n "$BACKEND_WAS_RUNNING" ]; then
    compose_cmd stop backend >/dev/null
  fi

  ALEMBIC_HEAD="$(run_backend_alembic current | awk '!/^\{/ && NF > 0 {print $1}' | tail -n 1)"
  ALEMBIC_HEAD="${ALEMBIC_HEAD:-unknown}"

  PG_USER="${POSTGRES_USER:-dogear}"
  PG_DB="${POSTGRES_DB:-dogear}"
  compose_cmd exec -T db pg_dump --format=custom --schema=public --no-owner --no-acl \
    -U "$PG_USER" -d "$PG_DB" >"$STAGING_DIR/database.dump"
  chmod 0600 "$STAGING_DIR/database.dump"

  # Stream tar over stdout cleanly without host/container UID mismatch
  run_compose_backend_ephemeral python -m app.cli backup-storage --stdout-tar 2>"$STAGING_DIR/.storage-backup.log" \
    | tar -C "$STAGING_DIR/storage" -xf -
  rm -f "$STAGING_DIR/.storage-backup.log"
fi

if [ -n "$PGPASS_TMP" ]; then
  rm -f "$PGPASS_TMP"
  PGPASS_TMP=""
fi

# Ensure restrictive permissions on all backed-up storage directories/files
find "$STAGING_DIR/storage" -type d -exec chmod 0700 {} +
find "$STAGING_DIR/storage" -type f -exec chmod 0600 {} +

DB_SHA256="$(compute_sha256 "$STAGING_DIR/database.dump")"
DB_SIZE="$(stat -c '%s' "$STAGING_DIR/database.dump")"
STORAGE_MANIFEST_SHA256="$(compute_sha256 "$STAGING_DIR/storage/storage-manifest.json")"
CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
STORAGE_BACKEND_NAME="${STORAGE_BACKEND:-local}"

python3 - \
  "$STAGING_DIR/manifest.json" \
  "$STAGING_DIR/storage/storage-manifest.json" \
  "$CREATED_AT" \
  "$ALEMBIC_HEAD" \
  "$DB_SHA256" \
  "$DB_SIZE" \
  "$STORAGE_MANIFEST_SHA256" \
  "$STORAGE_BACKEND_NAME" <<'PY'
import json
import os
import sys
from pathlib import Path

manifest_path = Path(sys.argv[1])
storage_manifest_path = Path(sys.argv[2])
created_at = sys.argv[3]
alembic_head = sys.argv[4]
db_sha = sys.argv[5]
db_size = int(sys.argv[6])
storage_manifest_sha = sys.argv[7]
storage_backend = sys.argv[8]

storage_manifest = json.loads(storage_manifest_path.read_text(encoding="utf-8"))
payload = {
    "format": "dogear-backup-v1",
    "created_at": created_at,
    "alembic_revision": alembic_head,
    "database": {
        "file": "database.dump",
        "sha256": db_sha,
        "size_bytes": db_size,
    },
    "storage": {
        "backend": storage_backend,
        "object_count": storage_manifest.get("object_count"),
        "total_bytes": storage_manifest.get("total_bytes"),
        "manifest_file": "storage/storage-manifest.json",
        "manifest_sha256": storage_manifest_sha,
    },
}
fd = os.open(manifest_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
try:
    os.write(fd, (json.dumps(payload, indent=2) + "\n").encode("utf-8"))
finally:
    os.close(fd)
PY

(cd "$STAGING_DIR" && sha256sum manifest.json > bundle.sha256 && chmod 0600 bundle.sha256)

mv "$STAGING_DIR" "$TARGET_DIR"
if [ -n "$BACKEND_WAS_RUNNING" ]; then
  compose_cmd start backend >/dev/null
  BACKEND_WAS_RUNNING=""
fi
trap - EXIT
cat "$TARGET_DIR/manifest.json"
