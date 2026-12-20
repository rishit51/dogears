"""Enable ParadeDB pg_search extension.

Revision ID: 0001_enable_paradedb
Revises:
Create Date: 2026-12-19 00:00:00+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "0001_enable_paradedb"
down_revision: str | Sequence[str] | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Enable the ParadeDB pg_search extension."""
    op.execute("CREATE EXTENSION IF NOT EXISTS pg_search")


def downgrade() -> None:
    """Leave the shared database extension installed across rollbacks."""
    pass
