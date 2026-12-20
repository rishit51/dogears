"""Reading progress persistence with atomic version checks and reset semantics."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from decimal import ROUND_HALF_UP, Decimal
from typing import Any

from fastapi import status
from sqlalchemy import func, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.models.library import Book
from app.models.reading import ReadingProgress
from app.schemas.reading import (
    EpubPosition,
    PdfPosition,
    ProgressState,
    ProgressUpdateRequest,
    ReadingPosition,
)
from app.services.reader import get_readable_book


def _parse_position(raw: dict[str, object]) -> ReadingPosition:
    if raw.get("kind") == "pdf":
        return PdfPosition.model_validate(raw)
    return EpubPosition.model_validate(raw)


def _quantize_progress(value: float) -> Decimal:
    return Decimal(str(value)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def _row_to_state(book_id: uuid.UUID, row: ReadingProgress | None) -> ProgressState:
    if row is None:
        return ProgressState(
            book_id=book_id,
            current_position=None,
            current_progress=0.0,
            furthest_progress=0.0,
            is_completed=False,
            completed_at=None,
            version=0,
            last_read_at=None,
            updated_at=None,
        )

    position = _parse_position(row.current_position) if row.current_position is not None else None
    return ProgressState(
        book_id=row.book_id,
        current_position=position,
        current_progress=float(row.current_progress),
        furthest_progress=float(row.furthest_progress),
        is_completed=row.is_completed,
        completed_at=row.completed_at,
        version=row.version,
        last_read_at=row.last_read_at,
        updated_at=row.updated_at,
    )


def _stale_progress_error(current_state: ProgressState) -> AppError:
    return AppError(
        status_code=status.HTTP_409_CONFLICT,
        code="stale_progress",
        message="Reading progress has changed in another session.",
        extra={"current": current_state.model_dump(mode="json")},
    )


def _validate_position_for_book(book: Book, position: ReadingPosition) -> None:
    if book.format == "PDF" and position.kind != "pdf":
        raise AppError(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code="invalid_position",
            message="PDF books require a position with kind 'pdf'.",
        )
    if (
        position.kind == "pdf"
        and book.page_count is not None
        and position.page_index >= book.page_count
    ):
        raise AppError(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code="invalid_position",
            message="Page index is outside the PDF.",
        )
    if book.format == "EPUB" and position.kind != "epub":
        raise AppError(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code="invalid_position",
            message="EPUB books require a position with kind 'epub'.",
        )


async def _fetch_progress_row(db: AsyncSession, book_id: uuid.UUID) -> ReadingProgress | None:
    return (
        await db.execute(select(ReadingProgress).where(ReadingProgress.book_id == book_id))
    ).scalar_one_or_none()


async def _apply_versioned_progress(
    db: AsyncSession,
    *,
    book_id: uuid.UUID,
    expected_version: int,
    now: datetime,
    insert_values: dict[str, Any],
    update_values: dict[str, Any],
) -> ProgressState:
    if expected_version == 0:
        insert_stmt = (
            pg_insert(ReadingProgress)
            .values(
                book_id=book_id,
                version=1,
                updated_at=now,
                **insert_values,
            )
            .on_conflict_do_nothing(index_elements=[ReadingProgress.book_id])
            .returning(ReadingProgress)
        )
        inserted = (await db.execute(insert_stmt)).scalar_one_or_none()
        if inserted is not None:
            await db.commit()
            return _row_to_state(book_id, inserted)

        await db.rollback()
        current_row = await _fetch_progress_row(db, book_id)
        raise _stale_progress_error(_row_to_state(book_id, current_row))

    update_stmt = (
        update(ReadingProgress)
        .where(
            ReadingProgress.book_id == book_id,
            ReadingProgress.version == expected_version,
        )
        .values(
            version=ReadingProgress.version + 1,
            updated_at=now,
            **update_values,
        )
        .returning(ReadingProgress)
    )
    updated = (await db.execute(update_stmt)).scalar_one_or_none()
    if updated is not None:
        await db.commit()
        return _row_to_state(book_id, updated)

    await db.rollback()
    current_row = await _fetch_progress_row(db, book_id)
    raise _stale_progress_error(_row_to_state(book_id, current_row))


async def get_progress(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
) -> ProgressState:
    """Fetch reading progress for an owned readable book, returning version 0 before first save."""
    book = await get_readable_book(db, user_id=user_id, book_id=book_id)
    row = await _fetch_progress_row(db, book.id)
    return _row_to_state(book.id, row)


async def update_progress(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    payload: ProgressUpdateRequest,
) -> ProgressState:
    """Atomically insert (version 0) or conditionally update progress, retaining furthest."""
    book = await get_readable_book(db, user_id=user_id, book_id=book_id)
    target_book_id = book.id
    _validate_position_for_book(book, payload.current_position)

    prog_dec = _quantize_progress(payload.current_progress)
    # A reader may jump forward and back within one save interval.
    peak = _quantize_progress(max(payload.current_progress, payload.furthest_progress or 0.0))
    pos_dict = payload.current_position.model_dump(mode="json")
    now = datetime.now(UTC)

    return await _apply_versioned_progress(
        db,
        book_id=target_book_id,
        expected_version=payload.expected_version,
        now=now,
        insert_values={
            "current_position": pos_dict,
            "current_progress": prog_dec,
            "furthest_progress": peak,
            "is_completed": False,
            "completed_at": None,
            "last_read_at": now,
        },
        update_values={
            "current_position": pos_dict,
            "current_progress": prog_dec,
            "furthest_progress": func.greatest(ReadingProgress.furthest_progress, peak),
            "last_read_at": now,
        },
    )


async def mark_book_completed(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    expected_version: int,
) -> ProgressState:
    """Manually mark an owned readable book as completed using atomic version checks."""
    book = await get_readable_book(db, user_id=user_id, book_id=book_id)
    target_book_id = book.id
    now = datetime.now(UTC)

    return await _apply_versioned_progress(
        db,
        book_id=target_book_id,
        expected_version=expected_version,
        now=now,
        insert_values={
            "current_position": None,
            "current_progress": Decimal("0.00"),
            "furthest_progress": Decimal("0.00"),
            "is_completed": True,
            "completed_at": now,
            "last_read_at": None,
        },
        update_values={
            "is_completed": True,
            "completed_at": func.coalesce(ReadingProgress.completed_at, now),
        },
    )


async def mark_book_unread(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    expected_version: int,
) -> ProgressState:
    """Clear manual completion flag while preserving position and version sequence."""
    book = await get_readable_book(db, user_id=user_id, book_id=book_id)
    target_book_id = book.id
    now = datetime.now(UTC)

    return await _apply_versioned_progress(
        db,
        book_id=target_book_id,
        expected_version=expected_version,
        now=now,
        insert_values={
            "current_position": None,
            "current_progress": Decimal("0.00"),
            "furthest_progress": Decimal("0.00"),
            "is_completed": False,
            "completed_at": None,
            "last_read_at": None,
        },
        update_values={
            "is_completed": False,
            "completed_at": None,
        },
    )


async def reset_progress(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    expected_version: int,
) -> ProgressState:
    """Reset reading position, progress, completion, and last_read_at while retaining version."""
    book = await get_readable_book(db, user_id=user_id, book_id=book_id)
    target_book_id = book.id
    now = datetime.now(UTC)

    return await _apply_versioned_progress(
        db,
        book_id=target_book_id,
        expected_version=expected_version,
        now=now,
        insert_values={
            "current_position": None,
            "current_progress": Decimal("0.00"),
            "furthest_progress": Decimal("0.00"),
            "is_completed": False,
            "completed_at": None,
            "last_read_at": None,
        },
        update_values={
            "current_position": None,
            "current_progress": Decimal("0.00"),
            "furthest_progress": Decimal("0.00"),
            "is_completed": False,
            "completed_at": None,
            "last_read_at": None,
        },
    )
