"""Create folders and books tables.

Revision ID: 0003_library_tables
Revises: 0002_identity_tables
Create Date: 2026-12-19 00:02:00+00:00
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0003_library_tables"
down_revision: str | Sequence[str] | None = "0002_identity_tables"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Create folders and books tables with ownership constraints and indexes."""
    op.create_table(
        "folders",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("parent_id", sa.Uuid(), nullable=True),
        sa.Column("name", sa.String(length=255), nullable=False),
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
            "parent_id IS NULL OR parent_id <> id",
            name="ck_folders_no_self_parent",
        ),
        sa.CheckConstraint(
            "length(btrim(name)) > 0",
            name="ck_folders_name_nonblank",
        ),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name="fk_folders_user_id_users",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["user_id", "parent_id"],
            ["folders.user_id", "folders.id"],
            name="fk_folders_user_id_parent_id_folders",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_folders"),
        sa.UniqueConstraint("user_id", "id", name="uq_folders_user_id_id"),
    )
    op.create_index(
        "uq_folders_sibling_name",
        "folders",
        ["user_id", "parent_id", sa.text("lower(name)")],
        unique=True,
        postgresql_nulls_not_distinct=True,
    )

    op.create_table(
        "books",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("folder_id", sa.Uuid(), nullable=True),
        sa.Column("title", sa.Text(), nullable=False),
        sa.Column("original_filename", sa.Text(), nullable=False),
        sa.Column("author", sa.Text(), nullable=True),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("format", sa.String(length=10), nullable=False),
        sa.Column("page_count", sa.Integer(), nullable=True),
        sa.Column("table_of_contents", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("file_size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("checksum", postgresql.CHAR(length=64), nullable=False),
        sa.Column("has_cover", sa.Boolean(), server_default=sa.text("false"), nullable=False),
        sa.Column(
            "search_available",
            sa.Boolean(),
            server_default=sa.text("false"),
            nullable=False,
        ),
        sa.Column("processing_status", sa.String(length=30), nullable=False),
        sa.Column("processing_error", sa.Text(), nullable=True),
        sa.Column(
            "metadata_overrides",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default=sa.text("'{}'::jsonb"),
            nullable=False,
        ),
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
        sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint("format IN ('PDF', 'EPUB')", name="ck_books_format"),
        sa.CheckConstraint(
            "processing_status IN "
            "('PENDING', 'PROCESSING', 'READY', 'READY_WITH_WARNINGS', 'FAILED')",
            name="ck_books_processing_status",
        ),
        sa.CheckConstraint("file_size_bytes >= 0", name="ck_books_file_size_nonnegative"),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name="fk_books_user_id_users",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["user_id", "folder_id"],
            ["folders.user_id", "folders.id"],
            name="fk_books_user_id_folder_id_folders",
        ),
        sa.PrimaryKeyConstraint("id", name="pk_books"),
    )
    op.create_index("ix_books_user_id_folder_id", "books", ["user_id", "folder_id"], unique=False)
    op.create_index("ix_books_user_id_checksum", "books", ["user_id", "checksum"], unique=False)
    op.create_index("ix_books_user_id_created_at", "books", ["user_id", "created_at"], unique=False)
    op.create_index(
        "ix_books_user_id_deleted_at",
        "books",
        ["user_id", "deleted_at"],
        unique=False,
        postgresql_where=sa.text("deleted_at IS NOT NULL"),
    )


def downgrade() -> None:
    """Drop books and folders tables."""
    op.drop_index("ix_books_user_id_deleted_at", table_name="books")
    op.drop_index("ix_books_user_id_created_at", table_name="books")
    op.drop_index("ix_books_user_id_checksum", table_name="books")
    op.drop_index("ix_books_user_id_folder_id", table_name="books")
    op.drop_table("books")
    op.drop_index("uq_folders_sibling_name", table_name="folders")
    op.drop_table("folders")
