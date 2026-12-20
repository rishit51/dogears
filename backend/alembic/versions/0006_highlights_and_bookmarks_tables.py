"""Create highlights and bookmarks tables.

Revision ID: 0006_highlights_and_bookmarks_tables
Revises: 0005_reading_progress_table
Create Date: 2026-12-19 00:05:00+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0006_annotations_tables"
down_revision: str | Sequence[str] | None = "0005_reading_progress_table"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Create highlights and bookmarks tables and their listing/uniqueness indexes."""
    op.create_table(
        "highlights",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("book_id", sa.Uuid(), nullable=False),
        sa.Column("selected_text", sa.Text(), nullable=False),
        sa.Column("anchor", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("color", sa.String(length=20), nullable=False),
        sa.Column("comment", sa.Text(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.CheckConstraint(
            "length(btrim(selected_text)) > 0",
            name="selected_text_nonempty",
        ),
        sa.CheckConstraint(
            "color IN ('yellow', 'pink', 'mint', 'lavender', 'orange')",
            name="color_valid",
        ),
        sa.ForeignKeyConstraint(
            ["book_id"],
            ["books.id"],
            name="fk_highlights_book_id_books",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_highlights"),
    )
    op.create_index(
        "ix_highlights_book_id_created_at",
        "highlights",
        ["book_id", "created_at", "id"],
        unique=False,
    )

    op.create_table(
        "bookmarks",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("book_id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.String(length=255), nullable=True),
        sa.Column("position", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["book_id"],
            ["books.id"],
            name="fk_bookmarks_book_id_books",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_bookmarks"),
    )
    op.create_index(
        "ix_bookmarks_book_id_created_at",
        "bookmarks",
        ["book_id", "created_at", "id"],
        unique=False,
    )
    op.create_index(
        "uq_bookmarks_book_id_position",
        "bookmarks",
        ["book_id", "position"],
        unique=True,
    )


def downgrade() -> None:
    """Drop bookmarks and highlights tables and indexes."""
    op.drop_index("uq_bookmarks_book_id_position", table_name="bookmarks")
    op.drop_index("ix_bookmarks_book_id_created_at", table_name="bookmarks")
    op.drop_table("bookmarks")

    op.drop_index("ix_highlights_book_id_created_at", table_name="highlights")
    op.drop_table("highlights")
