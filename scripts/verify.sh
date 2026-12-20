#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
(
  cd backend
  uv sync --locked
  uv run ruff check .
  uv run mypy
  uv run pytest
)
(
  cd frontend
  npm ci
  npm run lint
  npm run typecheck
  npm test
  npm run build
)
