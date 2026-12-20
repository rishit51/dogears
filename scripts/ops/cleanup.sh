#!/usr/bin/env bash
# Host cleanup operations: expired trash/staging purge, crash recovery, and permanent account deletion.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ops/_common.sh
source "$SCRIPT_DIR/_common.sh"

usage() {
  cat <<'EOF'
Usage:
  scripts/ops/cleanup.sh purge-trash [--retention-days N]
  scripts/ops/cleanup.sh recover
  scripts/ops/cleanup.sh delete-user --email USER_EMAIL --yes
  scripts/ops/cleanup.sh verify-checksums [--email USER_EMAIL]
EOF
}

if [ $# -lt 1 ]; then
  usage
  exit 2
fi

SUBCMD="$1"
shift

case "$SUBCMD" in
  purge-trash)
    run_backend_cli purge-trash "$@"
    ;;
  recover)
    run_backend_cli recover "$@"
    ;;
  delete-user)
    run_backend_cli delete-user "$@"
    ;;
  verify-checksums)
    run_backend_cli verify-storage-checksums "$@"
    ;;
  -h|--help)
    usage
    exit 0
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac
