"""Create reading_sessions table.

Revision ID: 0007_reading_sessions_table
Revises: 0006_annotations_tables
Create Date: 2026-12-19 00:06:00+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0007_reading_sessions_table"
down_revision: str | Sequence[str] | None = "0006_annotations_tables"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Create reading_sessions table and open-session heartbeat index."""
    op.create_table(
        "reading_sessions",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("book_id", sa.Uuid(), nullable=False),
        sa.Column("device", sa.String(length=255), nullable=True),
        sa.Column(
            "started_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.Column("ended_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "last_heartbeat_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.Column("start_position", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("end_position", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column(
            "active_duration_seconds",
            sa.Integer(),
            server_default=sa.text("0"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "active_duration_seconds >= 0",
            name="active_duration_nonnegative",
        ),
        sa.ForeignKeyConstraint(
            ["book_id"],
            ["books.id"],
            name="fk_reading_sessions_book_id_books",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_reading_sessions"),
    )
    op.create_index(
        "ix_reading_sessions_book_id_started_at",
        "reading_sessions",
        ["book_id", "started_at"],
        unique=False,
    )
    op.create_index(
        "ix_reading_sessions_open_heartbeat",
        "reading_sessions",
        ["last_heartbeat_at"],
        unique=False,
        postgresql_where=sa.text("ended_at IS NULL"),
    )


def downgrade() -> None:
    """Drop reading_sessions table and indexes."""
    op.drop_index("ix_reading_sessions_open_heartbeat", table_name="reading_sessions")
    op.drop_index("ix_reading_sessions_book_id_started_at", table_name="reading_sessions")
    op.drop_table("reading_sessions")
