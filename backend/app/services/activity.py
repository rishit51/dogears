"""Optional reading activity tracking, abandon recovery, and history deletion."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

from fastapi import status
from sqlalchemy import Engine, delete, inspect, select, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Session, sessionmaker

from app.core.errors import AppError
from app.core.logging import get_logger
from app.models.identity import User
from app.models.library import Book
from app.models.reading import ReadingSession
from app.schemas.activity import (
    ActivitySessionItem,
    StartActivityRequest,
    UpdateActivityRequest,
)
from app.services.reader import get_readable_book
from app.services.reading import _parse_position, _validate_position_for_book

logger = get_logger(__name__)


def _session_to_item(row: ReadingSession) -> ActivitySessionItem:
    return ActivitySessionItem(
        id=row.id,
        book_id=row.book_id,
        device=row.device,
        started_at=row.started_at,
        ended_at=row.ended_at,
        last_heartbeat_at=row.last_heartbeat_at,
        start_position=_parse_position(row.start_position),
        end_position=_parse_position(row.end_position) if row.end_position is not None else None,
        active_duration_seconds=row.active_duration_seconds,
        closed=row.ended_at is not None,
    )


def _analytics_disabled_error() -> AppError:
    return AppError(
        status_code=status.HTTP_409_CONFLICT,
        code="analytics_disabled",
        message="Reading activity tracking is disabled for this account.",
    )


def _session_closed_error(item: ActivitySessionItem) -> AppError:
    return AppError(
        status_code=status.HTTP_409_CONFLICT,
        code="activity_session_closed",
        message="Closed reading session cannot be modified or reopened.",
        extra={"session": item.model_dump(mode="json")},
    )


async def _require_activity_enabled(db: AsyncSession, user_id: uuid.UUID) -> None:
    # Authentication can precede a concurrent opt-out. Read the column directly
    # and hold a shared lock until this activity transaction finishes.
    enabled = await db.scalar(
        select(User.analytics_enabled).filter_by(id=user_id).with_for_update(read=True)
    )
    if not enabled:
        raise _analytics_disabled_error()


async def start_reading_session(
    db: AsyncSession,
    *,
    user: User,
    book_id: uuid.UUID,
    payload: StartActivityRequest,
) -> ActivitySessionItem:
    """Start an opt-in reading session without restricting concurrent sessions."""
    book = await get_readable_book(db, user_id=user.id, book_id=book_id)
    target_book_id = book.id
    await _require_activity_enabled(db, user.id)

    _validate_position_for_book(book, payload.start_position)

    now = datetime.now(UTC)
    row = ReadingSession(
        id=uuid.uuid4(),
        book_id=target_book_id,
        device=payload.device,
        started_at=now,
        ended_at=None,
        last_heartbeat_at=now,
        start_position=payload.start_position.model_dump(mode="json"),
        end_position=None,
        active_duration_seconds=0,
    )
    db.add(row)
    await db.commit()
    await db.refresh(row)

    # Never log device labels, positions, or book titles.
    logger.info(
        "reading_session_started",
        book_id=str(target_book_id),
        session_id=str(row.id),
    )
    return _session_to_item(row)


async def update_reading_session(
    db: AsyncSession,
    *,
    user: User,
    book_id: uuid.UUID,
    session_id: uuid.UUID,
    payload: UpdateActivityRequest,
    abandon_seconds: int,
) -> ActivitySessionItem:
    """Record monotonic elapsed-capped heartbeat or close an open reading session."""
    book = await get_readable_book(db, user_id=user.id, book_id=book_id)
    target_book_id = book.id
    await _require_activity_enabled(db, user.id)

    if payload.end_position is not None:
        _validate_position_for_book(book, payload.end_position)

    row = (
        await db.execute(
            select(ReadingSession)
            .where(
                ReadingSession.id == session_id,
                ReadingSession.book_id == target_book_id,
            )
            .with_for_update()
        )
    ).scalar_one_or_none()
    if row is None:
        await db.rollback()
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="activity_session_not_found",
            message="Reading activity session not found.",
        )

    if row.ended_at is not None:
        closed_item = _session_to_item(row)
        await db.rollback()
        raise _session_closed_error(closed_item)

    now = datetime.now(UTC)
    if row.last_heartbeat_at <= now - timedelta(seconds=abandon_seconds):
        # Finalize abandoned session strictly at last observed heartbeat and keep closed.
        row.ended_at = row.last_heartbeat_at
        await db.commit()
        await db.refresh(row)
        closed_item = _session_to_item(row)
        logger.info(
            "reading_session_abandoned_closed",
            book_id=str(target_book_id),
            session_id=str(closed_item.id),
        )
        raise _session_closed_error(closed_item)

    elapsed_seconds = max(0, int((now - row.started_at).total_seconds()))
    monotonic_duration = max(row.active_duration_seconds, payload.active_duration_seconds)
    capped_duration = min(monotonic_duration, elapsed_seconds)

    row.active_duration_seconds = capped_duration
    row.last_heartbeat_at = now
    if payload.end_position is not None:
        row.end_position = payload.end_position.model_dump(mode="json")
    if payload.closed:
        row.ended_at = now

    await db.commit()
    await db.refresh(row)

    logger.info(
        "reading_session_updated",
        book_id=str(target_book_id),
        session_id=str(row.id),
        closed=row.ended_at is not None,
    )
    return _session_to_item(row)


async def close_open_sessions_for_user(db: AsyncSession, *, user_id: uuid.UUID) -> int:
    """Close any open reading sessions for a user at their last heartbeat upon opt-out."""
    owned_book_ids = select(Book.id).where(Book.user_id == user_id)
    stmt = (
        update(ReadingSession)
        .where(
            ReadingSession.book_id.in_(owned_book_ids),
            ReadingSession.ended_at.is_(None),
        )
        .values(ended_at=ReadingSession.last_heartbeat_at)
        .returning(ReadingSession.id)
    )
    closed_ids = list((await db.execute(stmt)).scalars().all())
    await db.commit()
    if closed_ids:
        logger.info(
            "reading_sessions_closed_on_opt_out",
            user_id=str(user_id),
            closed_count=len(closed_ids),
        )
    return len(closed_ids)


async def delete_user_reading_history(db: AsyncSession, *, user_id: uuid.UUID) -> int:
    """Delete only the signed-in account's reading sessions without touching progress."""
    owned_book_ids = select(Book.id).where(Book.user_id == user_id)
    stmt = (
        delete(ReadingSession)
        .where(ReadingSession.book_id.in_(owned_book_ids))
        .returning(ReadingSession.id)
    )
    deleted_ids = list((await db.execute(stmt)).scalars().all())
    await db.commit()
    logger.info(
        "reading_history_deleted",
        user_id=str(user_id),
        deleted_count=len(deleted_ids),
    )
    return len(deleted_ids)


def recover_abandoned_reading_sessions(
    session_factory: sessionmaker[Session],
    *,
    abandon_seconds: int,
    engine: Engine | None = None,
    now: datetime | None = None,
) -> int:
    """Close stale unclosed sessions at their last_heartbeat_at on startup or sweep."""
    target_engine = engine or session_factory.kw.get("bind")
    if isinstance(target_engine, Engine):
        try:
            with target_engine.connect() as conn:
                if not inspect(conn).has_table("reading_sessions"):
                    return 0
        except SQLAlchemyError as exc:
            logger.warning(
                "activity_recovery_db_unavailable",
                error_type=type(exc).__name__,
            )
            return 0

    reference_now = now or datetime.now(UTC)
    cutoff = reference_now - timedelta(seconds=abandon_seconds)
    try:
        with session_factory() as session:
            stmt = (
                update(ReadingSession)
                .where(
                    ReadingSession.ended_at.is_(None),
                    ReadingSession.last_heartbeat_at <= cutoff,
                )
                .values(ended_at=ReadingSession.last_heartbeat_at)
                .returning(ReadingSession.id)
            )
            recovered_ids = list(session.execute(stmt).scalars().all())
            session.commit()
    except SQLAlchemyError as exc:
        logger.warning(
            "activity_recovery_db_unavailable",
            error_type=type(exc).__name__,
        )
        return 0

    if recovered_ids:
        logger.info(
            "abandoned_reading_sessions_recovered",
            recovered_count=len(recovered_ids),
        )
    return len(recovered_ids)
