"""Library ORM models: folders and books."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    Uuid,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import CHAR, JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base

BOOK_FORMATS = ("PDF", "EPUB")
PROCESSING_STATUSES = (
    "PENDING",
    "PROCESSING",
    "READY",
    "READY_WITH_WARNINGS",
    "FAILED",
)


class Folder(Base):
    """Virtual library folder owned by a single account."""

    __tablename__ = "folders"

    id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True),
        primary_key=True,
        default=uuid.uuid4,
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("users.id", ondelete="CASCADE"),
        nullable=False,
    )
    parent_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True),
        nullable=True,
    )
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
        onupdate=func.now(),
    )

    __table_args__ = (
        UniqueConstraint("user_id", "id", name="uq_folders_user_id_id"),
        ForeignKeyConstraint(
            ["user_id", "parent_id"],
            ["folders.user_id", "folders.id"],
            name="fk_folders_user_id_parent_id_folders",
        ),
        CheckConstraint(
            "parent_id IS NULL OR parent_id <> id",
            name="ck_folders_no_self_parent",
        ),
        CheckConstraint(
            "length(btrim(name)) > 0",
            name="ck_folders_name_nonblank",
        ),
        Index(
            "uq_folders_sibling_name",
            "user_id",
            "parent_id",
            func.lower(name),
            unique=True,
            postgresql_nulls_not_distinct=True,
        ),
    )


class Book(Base):
    """Uploaded PDF or EPUB book record owned by a single account."""

    __tablename__ = "books"

    id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True),
        primary_key=True,
        default=uuid.uuid4,
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("users.id", ondelete="CASCADE"),
        nullable=False,
    )
    folder_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True),
        nullable=True,
    )
    title: Mapped[str] = mapped_column(Text, nullable=False)
    original_filename: Mapped[str] = mapped_column(Text, nullable=False)
    author: Mapped[str | None] = mapped_column(Text, nullable=True)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    format: Mapped[str] = mapped_column(String(10), nullable=False)
    page_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    table_of_contents: Mapped[dict[str, Any] | list[Any] | None] = mapped_column(
        JSONB,
        nullable=True,
    )
    file_size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)
    checksum: Mapped[str] = mapped_column(CHAR(64), nullable=False)
    has_cover: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=text("false"),
    )
    search_available: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=text("false"),
    )
    processing_status: Mapped[str] = mapped_column(
        String(30),
        nullable=False,
        default="PENDING",
    )
    processing_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    metadata_overrides: Mapped[dict[str, Any]] = mapped_column(
        JSONB,
        nullable=False,
        default=dict,
        server_default=text("'{}'::jsonb"),
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
        onupdate=func.now(),
    )
    deleted_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True),
        nullable=True,
    )

    __table_args__ = (
        ForeignKeyConstraint(
            ["user_id", "folder_id"],
            ["folders.user_id", "folders.id"],
            name="fk_books_user_id_folder_id_folders",
        ),
        CheckConstraint(
            "format IN ('PDF', 'EPUB')",
            name="ck_books_format",
        ),
        CheckConstraint(
            "processing_status IN "
            "('PENDING', 'PROCESSING', 'READY', 'READY_WITH_WARNINGS', 'FAILED')",
            name="ck_books_processing_status",
        ),
        CheckConstraint(
            "file_size_bytes >= 0",
            name="ck_books_file_size_nonnegative",
        ),
        Index("ix_books_user_id_folder_id", "user_id", "folder_id"),
        Index("ix_books_user_id_checksum", "user_id", "checksum"),
        Index("ix_books_user_id_created_at", "user_id", "created_at"),
        Index(
            "ix_books_user_id_deleted_at",
            "user_id",
            "deleted_at",
            postgresql_where=text("deleted_at IS NOT NULL"),
        ),
    )
