"""Highlight and bookmark ORM models."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    String,
    Text,
    Uuid,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base

HIGHLIGHT_COLORS: tuple[str, ...] = ("yellow", "pink", "mint", "lavender", "orange")


class Highlight(Base):
    """Saved passage highlight with format-specific anchor and optional comment."""

    __tablename__ = "highlights"

    id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True),
        primary_key=True,
        default=uuid.uuid4,
    )
    book_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("books.id", ondelete="CASCADE"),
        nullable=False,
    )
    selected_text: Mapped[str] = mapped_column(Text, nullable=False)
    anchor: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    color: Mapped[str] = mapped_column(String(20), nullable=False)
    comment: Mapped[str | None] = mapped_column(Text, nullable=True)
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
        CheckConstraint(
            "length(btrim(selected_text)) > 0",
            name="selected_text_nonempty",
        ),
        CheckConstraint(
            "color IN ('yellow', 'pink', 'mint', 'lavender', 'orange')",
            name="color_valid",
        ),
        Index(
            "ix_highlights_book_id_created_at",
            "book_id",
            "created_at",
            "id",
        ),
    )


class Bookmark(Base):
    """Saved reading bookmark with canonical location uniqueness per book."""

    __tablename__ = "bookmarks"

    id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True),
        primary_key=True,
        default=uuid.uuid4,
    )
    book_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("books.id", ondelete="CASCADE"),
        nullable=False,
    )
    name: Mapped[str | None] = mapped_column(String(255), nullable=True)
    position: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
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
        Index(
            "ix_bookmarks_book_id_created_at",
            "book_id",
            "created_at",
            "id",
        ),
        Index(
            "uq_bookmarks_book_id_position",
            "book_id",
            "position",
            unique=True,
        ),
    )
