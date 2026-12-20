"""Create document_text table with ParadeDB index.

Revision ID: 0004_document_text_table
Revises: 0003_library_tables
Create Date: 2026-12-19 00:03:00+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0004_document_text_table"
down_revision: str | Sequence[str] | None = "0003_library_tables"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Create document_text table and ParadeDB BM25 index."""
    op.create_table(
        "document_text",
        sa.Column("id", sa.BigInteger(), sa.Identity(always=False), nullable=False),
        sa.Column("book_id", sa.Uuid(), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("source_reference", sa.Text(), nullable=True),
        sa.Column("content", sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(
            ["book_id"],
            ["books.id"],
            name="fk_document_text_book_id_books",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_document_text"),
        sa.UniqueConstraint("book_id", "position", name="uq_document_text_book_id_position"),
    )
    op.create_index(
        "ix_document_text_paradedb",
        "document_text",
        ["id", "book_id", "content"],
        unique=False,
        postgresql_using="paradedb",
    )


def downgrade() -> None:
    """Drop document_text table and index."""
    op.drop_index("ix_document_text_paradedb", table_name="document_text")
    op.drop_table("document_text")
