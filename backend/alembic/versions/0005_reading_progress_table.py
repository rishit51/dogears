"""Create reading_progress table.

Revision ID: 0005_reading_progress_table
Revises: 0004_document_text_table
Create Date: 2026-12-19 00:04:00+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0005_reading_progress_table"
down_revision: str | Sequence[str] | None = "0004_document_text_table"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Create reading_progress table and Continue Reading index."""
    op.create_table(
        "reading_progress",
        sa.Column("book_id", sa.Uuid(), nullable=False),
        sa.Column("current_position", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column(
            "current_progress",
            sa.Numeric(precision=5, scale=2),
            server_default=sa.text("0"),
            nullable=False,
        ),
        sa.Column(
            "furthest_progress",
            sa.Numeric(precision=5, scale=2),
            server_default=sa.text("0"),
            nullable=False,
        ),
        sa.Column(
            "is_completed",
            sa.Boolean(),
            server_default=sa.text("false"),
            nullable=False,
        ),
        sa.Column("completed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("version", sa.BigInteger(), nullable=False),
        sa.Column("last_read_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.CheckConstraint(
            "current_progress >= 0 AND current_progress <= 100",
            name="current_range",
        ),
        sa.CheckConstraint(
            "furthest_progress >= 0 AND furthest_progress <= 100",
            name="furthest_range",
        ),
        sa.CheckConstraint("version >= 1", name="version_positive"),
        sa.CheckConstraint(
            "(is_completed AND completed_at IS NOT NULL) "
            "OR (NOT is_completed AND completed_at IS NULL)",
            name="completed_at_consistency",
        ),
        sa.ForeignKeyConstraint(
            ["book_id"],
            ["books.id"],
            name="fk_reading_progress_book_id_books",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("book_id", name="pk_reading_progress"),
    )
    op.create_index(
        "ix_reading_progress_last_read_at",
        "reading_progress",
        [sa.text("last_read_at DESC"), sa.text("book_id DESC")],
        unique=False,
        postgresql_where=sa.text("last_read_at IS NOT NULL"),
    )


def downgrade() -> None:
    """Drop reading_progress table and index."""
    op.drop_index("ix_reading_progress_last_read_at", table_name="reading_progress")
    op.drop_table("reading_progress")
