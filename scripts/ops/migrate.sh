#!/usr/bin/env bash
# Apply pending Alembic database migrations cleanly and run host recovery.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ops/_common.sh
source "$SCRIPT_DIR/_common.sh"

run_backend_alembic upgrade head
run_backend_cli recover
run_backend_alembic current
