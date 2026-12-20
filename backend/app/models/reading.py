"""Reading progress and optional reading session ORM models."""

from __future__ import annotations

import uuid
from datetime import datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Uuid,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class ReadingProgress(Base):
    """Per-book reading location, furthest progress, completion, and optimistic version."""

    __tablename__ = "reading_progress"

    book_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("books.id", ondelete="CASCADE"),
        primary_key=True,
    )
    current_position: Mapped[dict[str, Any] | None] = mapped_column(
        JSONB,
        nullable=True,
    )
    current_progress: Mapped[Decimal] = mapped_column(
        Numeric(5, 2),
        nullable=False,
        default=Decimal("0.00"),
        server_default=text("0"),
    )
    furthest_progress: Mapped[Decimal] = mapped_column(
        Numeric(5, 2),
        nullable=False,
        default=Decimal("0.00"),
        server_default=text("0"),
    )
    is_completed: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=text("false"),
    )
    completed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True),
        nullable=True,
    )
    version: Mapped[int] = mapped_column(
        BigInteger,
        nullable=False,
        default=1,
    )
    last_read_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True),
        nullable=True,
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
        onupdate=func.now(),
    )

    __table_args__ = (
        CheckConstraint(
            "current_progress >= 0 AND current_progress <= 100",
            name="current_range",
        ),
        CheckConstraint(
            "furthest_progress >= 0 AND furthest_progress <= 100",
            name="furthest_range",
        ),
        CheckConstraint(
            "version >= 1",
            name="version_positive",
        ),
        CheckConstraint(
            "(is_completed AND completed_at IS NOT NULL) "
            "OR (NOT is_completed AND completed_at IS NULL)",
            name="completed_at_consistency",
        ),
        Index(
            "ix_reading_progress_last_read_at",
            text("last_read_at DESC"),
            text("book_id DESC"),
            postgresql_where=text("last_read_at IS NOT NULL"),
        ),
    )


class ReadingSession(Base):
    """Opt-in reading session recording cumulative active duration without intervals."""

    __tablename__ = "reading_sessions"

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
    device: Mapped[str | None] = mapped_column(String(255), nullable=True)
    started_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
    )
    ended_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True),
        nullable=True,
    )
    last_heartbeat_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
    )
    start_position: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    end_position: Mapped[dict[str, Any] | None] = mapped_column(JSONB, nullable=True)
    active_duration_seconds: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=0,
        server_default=text("0"),
    )

    __table_args__ = (
        CheckConstraint(
            "active_duration_seconds >= 0",
            name="active_duration_nonnegative",
        ),
        Index(
            "ix_reading_sessions_book_id_started_at",
            "book_id",
            "started_at",
        ),
        Index(
            "ix_reading_sessions_open_heartbeat",
            "last_heartbeat_at",
            postgresql_where=text("ended_at IS NULL"),
        ),
    )
