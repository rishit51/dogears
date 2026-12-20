"""Library domain services: folders, books, atomic moves, metadata, and trash cleanup."""

from __future__ import annotations

import base64
import binascii
import json
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import status
from sqlalchemy import delete, func, or_, select, tuple_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Session, load_only

from app.core.errors import AppError
from app.core.logging import get_logger
from app.models.library import Book, Folder
from app.models.reading import ReadingProgress
from app.schemas.library import (
    BookDetail,
    BookSummary,
    FolderItem,
    MoveItemsRequest,
    MoveItemsResponse,
    PaginatedBooks,
    PaginatedFolders,
    UpdateBookMetadataRequest,
)
from app.services.storage import (
    StorageBackend,
    StorageError,
    StorageNotFoundError,
    StorageUnavailableError,
    book_cover_key,
    book_dir_prefix,
)

logger = get_logger(__name__)

MAX_FOLDER_NAME_LENGTH = 255


def _parse_uuid(raw: str, *, code: str, message: str) -> uuid.UUID:
    try:
        return uuid.UUID(raw)
    except ValueError as exc:
        raise AppError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code=code,
            message=message,
        ) from exc


def _encode_folder_cursor(name: str, folder_id: uuid.UUID) -> str:
    payload = json.dumps({"n": name.lower(), "i": str(folder_id)}).encode("utf-8")
    return base64.urlsafe_b64encode(payload).decode("ascii")


def _decode_folder_cursor(cursor: str) -> tuple[str, uuid.UUID]:
    try:
        raw = base64.urlsafe_b64decode(cursor.encode("ascii"))
        data = json.loads(raw.decode("utf-8"))
        lower_name = str(data["n"])
        folder_id = uuid.UUID(data["i"])
    except (
        binascii.Error,
        UnicodeDecodeError,
        json.JSONDecodeError,
        KeyError,
        TypeError,
        ValueError,
    ) as exc:
        raise AppError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="invalid_cursor",
            message="Invalid pagination cursor.",
        ) from exc
    return lower_name, folder_id


def _encode_book_cursor(created_at: datetime, book_id: uuid.UUID) -> str:
    payload = json.dumps({"c": created_at.isoformat(), "i": str(book_id)}).encode("utf-8")
    return base64.urlsafe_b64encode(payload).decode("ascii")


def _decode_book_cursor(cursor: str) -> tuple[datetime, uuid.UUID]:
    try:
        raw = base64.urlsafe_b64decode(cursor.encode("ascii"))
        data = json.loads(raw.decode("utf-8"))
        created_at = datetime.fromisoformat(data["c"])
        if created_at.tzinfo is None:
            created_at = created_at.replace(tzinfo=UTC)
        book_id = uuid.UUID(data["i"])
    except (
        binascii.Error,
        UnicodeDecodeError,
        json.JSONDecodeError,
        KeyError,
        TypeError,
        ValueError,
    ) as exc:
        raise AppError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="invalid_cursor",
            message="Invalid pagination cursor.",
        ) from exc
    return created_at, book_id


def _resolve_collision_name(name: str, blocked_lower: set[str]) -> str:
    idx = 1
    while True:
        suffix = f" ({idx})"
        max_base = MAX_FOLDER_NAME_LENGTH - len(suffix)
        base = name[:max_base].rstrip()
        if not base:
            base = "Folder"[:max_base]
        candidate = f"{base}{suffix}"
        if candidate.lower() not in blocked_lower:
            return candidate
        idx += 1


def _book_to_summary(book: Book, progress: ReadingProgress | None = None) -> BookSummary:
    return BookSummary(
        id=book.id,
        folder_id=book.folder_id,
        title=book.title,
        original_filename=book.original_filename,
        author=book.author,
        format=book.format,
        page_count=book.page_count,
        file_size_bytes=book.file_size_bytes,
        has_cover=book.has_cover,
        search_available=book.search_available,
        processing_status=book.processing_status,
        processing_error=book.processing_error,
        current_progress=float(progress.current_progress) if progress is not None else None,
        furthest_progress=float(progress.furthest_progress) if progress is not None else None,
        is_completed=progress.is_completed if progress is not None else False,
        last_read_at=progress.last_read_at if progress is not None else None,
        created_at=book.created_at,
        updated_at=book.updated_at,
        deleted_at=book.deleted_at,
    )


def _book_to_detail(book: Book, progress: ReadingProgress | None = None) -> BookDetail:
    readable = book.processing_status in {"READY", "READY_WITH_WARNINGS"}
    return BookDetail(
        **_book_to_summary(book, progress).model_dump(),
        description=book.description,
        available_tools={
            "search": bool(book.search_available),
            "outline": book.table_of_contents is not None,
            "annotations": readable,
        },
    )


async def _get_owned_folder(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    folder_id: uuid.UUID,
    for_update: bool = False,
) -> Folder:
    stmt = select(Folder).where(Folder.id == folder_id, Folder.user_id == user_id)
    if for_update:
        stmt = stmt.with_for_update()
    folder = (await db.execute(stmt)).scalar_one_or_none()
    if folder is None:
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="folder_not_found",
            message="Folder not found.",
        )
    return folder


async def list_folders(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    parent_id_param: str | None,
    cursor: str | None,
    limit: int,
) -> PaginatedFolders:
    """List owned folders at root (when parent_id is omitted or 'root') or under parent_id."""
    stmt = select(Folder).where(Folder.user_id == user_id)

    if parent_id_param is None or parent_id_param == "root":
        stmt = stmt.where(Folder.parent_id.is_(None))
    else:
        parent_uuid = _parse_uuid(
            parent_id_param,
            code="invalid_folder_id",
            message="Invalid folder identifier.",
        )
        await _get_owned_folder(db, user_id=user_id, folder_id=parent_uuid)
        stmt = stmt.where(Folder.parent_id == parent_uuid)

    stmt = stmt.order_by(func.lower(Folder.name).asc(), Folder.id.asc())

    if cursor is not None:
        cursor_name, cursor_id = _decode_folder_cursor(cursor)
        stmt = stmt.where(tuple_(func.lower(Folder.name), Folder.id) > (cursor_name, cursor_id))

    rows = list((await db.execute(stmt.limit(limit + 1))).scalars().all())
    has_more = len(rows) > limit
    page_rows = rows[:limit]

    items = [FolderItem.model_validate(row) for row in page_rows]
    next_cursor = _encode_folder_cursor(page_rows[-1].name, page_rows[-1].id) if has_more else None
    return PaginatedFolders(items=items, next_cursor=next_cursor)


async def _lock_folder_tree(db: AsyncSession, user_id: uuid.UUID) -> None:
    # Disjoint moves can jointly form a cycle even when each locks its own endpoints.
    # Serialize structural edits until commit so ancestry checks see the last edit.
    key = int.from_bytes(user_id.bytes[:8], "big", signed=True)
    await db.execute(select(func.pg_advisory_xact_lock(key)))


async def create_folder(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    name: str,
    parent_id: uuid.UUID | None,
) -> FolderItem:
    """Create a folder after validating parent ownership and sibling uniqueness."""
    await _lock_folder_tree(db, user_id)
    if parent_id is not None:
        await _get_owned_folder(db, user_id=user_id, folder_id=parent_id)

    parent_cond = (
        Folder.parent_id.is_(None) if parent_id is None else (Folder.parent_id == parent_id)
    )
    existing = (
        await db.execute(
            select(Folder.id).where(
                Folder.user_id == user_id,
                parent_cond,
                func.lower(Folder.name) == name.lower(),
            )
        )
    ).scalar_one_or_none()
    if existing is not None:
        raise AppError(
            status_code=status.HTTP_409_CONFLICT,
            code="folder_name_conflict",
            message="A folder with that name already exists in this location.",
        )

    now = datetime.now(UTC)
    folder = Folder(
        id=uuid.uuid4(),
        user_id=user_id,
        parent_id=parent_id,
        name=name,
        created_at=now,
        updated_at=now,
    )
    db.add(folder)
    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise AppError(
            status_code=status.HTTP_409_CONFLICT,
            code="folder_name_conflict",
            message="A folder with that name already exists in this location.",
        ) from exc

    await db.refresh(folder)
    return FolderItem.model_validate(folder)


async def rename_folder(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    folder_id: uuid.UUID,
    name: str,
) -> FolderItem:
    """Rename an owned folder while enforcing sibling uniqueness ignoring case."""
    await _lock_folder_tree(db, user_id)
    folder = await _get_owned_folder(db, user_id=user_id, folder_id=folder_id, for_update=True)
    parent_cond = (
        Folder.parent_id.is_(None)
        if folder.parent_id is None
        else (Folder.parent_id == folder.parent_id)
    )
    conflict = (
        await db.execute(
            select(Folder.id).where(
                Folder.user_id == user_id,
                parent_cond,
                Folder.id != folder.id,
                func.lower(Folder.name) == name.lower(),
            )
        )
    ).scalar_one_or_none()
    if conflict is not None:
        raise AppError(
            status_code=status.HTTP_409_CONFLICT,
            code="folder_name_conflict",
            message="A folder with that name already exists in this location.",
        )

    folder.name = name
    folder.updated_at = datetime.now(UTC)
    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise AppError(
            status_code=status.HTTP_409_CONFLICT,
            code="folder_name_conflict",
            message="A folder with that name already exists in this location.",
        ) from exc

    await db.refresh(folder)
    return FolderItem.model_validate(folder)


async def delete_folder(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    folder_id: uuid.UUID,
) -> None:
    """Delete a folder, promoting children and all books (including trashed) atomically."""
    await _lock_folder_tree(db, user_id)
    folder = await _get_owned_folder(db, user_id=user_id, folder_id=folder_id, for_update=True)
    target_parent_id = folder.parent_id
    now = datetime.now(UTC)

    target_parent_cond = (
        Folder.parent_id.is_(None)
        if target_parent_id is None
        else (Folder.parent_id == target_parent_id)
    )
    existing_siblings = list(
        (
            await db.execute(
                select(Folder)
                .where(
                    Folder.user_id == user_id,
                    target_parent_cond,
                    Folder.id != folder.id,
                )
                .with_for_update()
            )
        )
        .scalars()
        .all()
    )
    children = list(
        (
            await db.execute(
                select(Folder)
                .where(Folder.user_id == user_id, Folder.parent_id == folder.id)
                .order_by(func.lower(Folder.name).asc(), Folder.id.asc())
                .with_for_update()
            )
        )
        .scalars()
        .all()
    )

    occupied = {sib.name.lower() for sib in existing_siblings}
    remaining = {child.name.lower() for child in children}

    for child in children:
        remaining.discard(child.name.lower())
        if child.name.lower() in occupied:
            child.name = _resolve_collision_name(child.name, occupied | remaining)
        occupied.add(child.name.lower())
        child.parent_id = target_parent_id
        child.updated_at = now

    await db.execute(
        update(Book)
        .where(Book.user_id == user_id, Book.folder_id == folder.id)
        .values(folder_id=target_parent_id, updated_at=now)
    )

    await db.flush()
    await db.execute(delete(Folder).where(Folder.id == folder.id, Folder.user_id == user_id))
    await db.commit()


def _dedupe_uuids(items: list[uuid.UUID]) -> list[uuid.UUID]:
    seen: set[uuid.UUID] = set()
    ordered: list[uuid.UUID] = []
    for item in items:
        if item not in seen:
            seen.add(item)
            ordered.append(item)
    return ordered


async def move_items(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    payload: MoveItemsRequest,
) -> MoveItemsResponse:
    """Atomically move books and/or folders into destination_id (or root when None)."""
    await _lock_folder_tree(db, user_id)
    book_ids = _dedupe_uuids(payload.book_ids)
    folder_ids = _dedupe_uuids(payload.folder_ids)
    destination_id = payload.destination_id

    if destination_id is not None:
        await _get_owned_folder(db, user_id=user_id, folder_id=destination_id, for_update=True)

    books: list[Book] = []
    if book_ids:
        books = list(
            (
                await db.execute(
                    select(Book)
                    .where(
                        Book.user_id == user_id,
                        Book.id.in_(book_ids),
                        Book.deleted_at.is_(None),
                    )
                    .with_for_update()
                )
            )
            .scalars()
            .all()
        )
        if len(books) != len(book_ids):
            await db.rollback()
            raise AppError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="book_not_found",
                message="One or more books were not found.",
            )

    folders: list[Folder] = []
    if folder_ids:
        folders = list(
            (
                await db.execute(
                    select(Folder)
                    .where(Folder.user_id == user_id, Folder.id.in_(folder_ids))
                    .with_for_update()
                )
            )
            .scalars()
            .all()
        )
        if len(folders) != len(folder_ids):
            await db.rollback()
            raise AppError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="folder_not_found",
                message="One or more folders were not found.",
            )

        moving_set = set(folder_ids)
        if destination_id is not None:
            if destination_id in moving_set:
                await db.rollback()
                raise AppError(
                    status_code=status.HTTP_409_CONFLICT,
                    code="folder_cycle",
                    message="Cannot move a folder into itself or a descendant.",
                )
            parent_rows = (
                await db.execute(
                    select(Folder.id, Folder.parent_id).where(Folder.user_id == user_id)
                )
            ).all()
            parent_map = {row[0]: row[1] for row in parent_rows}
            cursor: uuid.UUID | None = destination_id
            visited: set[uuid.UUID] = set()
            while cursor is not None and cursor not in visited:
                if cursor in moving_set:
                    await db.rollback()
                    raise AppError(
                        status_code=status.HTTP_409_CONFLICT,
                        code="folder_cycle",
                        message="Cannot move a folder into itself or a descendant.",
                    )
                visited.add(cursor)
                cursor = parent_map.get(cursor)

        dest_cond = (
            Folder.parent_id.is_(None)
            if destination_id is None
            else (Folder.parent_id == destination_id)
        )
        existing_at_dest = list(
            (
                await db.execute(
                    select(Folder)
                    .where(
                        Folder.user_id == user_id,
                        dest_cond,
                        Folder.id.notin_(folder_ids),
                    )
                    .with_for_update()
                )
            )
            .scalars()
            .all()
        )
        occupied = {item.name.lower() for item in existing_at_dest}
        for folder in folders:
            lowered = folder.name.lower()
            if lowered in occupied:
                await db.rollback()
                raise AppError(
                    status_code=status.HTTP_409_CONFLICT,
                    code="folder_name_conflict",
                    message="A folder with that name already exists in the destination.",
                )
            occupied.add(lowered)

    now = datetime.now(UTC)
    for folder in folders:
        folder.parent_id = destination_id
        folder.updated_at = now
    for book in books:
        book.folder_id = destination_id
        book.updated_at = now

    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise AppError(
            status_code=status.HTTP_409_CONFLICT,
            code="move_conflict",
            message="Move conflicts with existing folder constraints.",
        ) from exc

    return MoveItemsResponse(
        moved_book_ids=book_ids,
        moved_folder_ids=folder_ids,
        destination_id=destination_id,
    )


async def _get_progress_for_book(
    db: AsyncSession,
    book_id: uuid.UUID,
) -> ReadingProgress | None:
    return (
        await db.execute(select(ReadingProgress).where(ReadingProgress.book_id == book_id))
    ).scalar_one_or_none()


async def list_books(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    folder_id_param: str | None,
    q: str | None,
    trashed: bool,
    sort: str | None,
    retention_days: int,
    cursor: str | None,
    limit: int,
) -> PaginatedBooks:
    """List owned books filtered by folder, metadata search query, sort, and trash state."""
    folder_uuid: uuid.UUID | None = None
    if folder_id_param is not None and folder_id_param != "root":
        folder_uuid = _parse_uuid(
            folder_id_param,
            code="invalid_folder_id",
            message="Invalid folder identifier.",
        )
        await _get_owned_folder(db, user_id=user_id, folder_id=folder_uuid)

    now = datetime.now(UTC)
    stmt = (
        select(Book, ReadingProgress)
        .options(
            load_only(
                Book.id,
                Book.folder_id,
                Book.title,
                Book.original_filename,
                Book.author,
                Book.format,
                Book.page_count,
                Book.file_size_bytes,
                Book.has_cover,
                Book.search_available,
                Book.processing_status,
                Book.processing_error,
                Book.created_at,
                Book.updated_at,
                Book.deleted_at,
            ),
            load_only(
                ReadingProgress.book_id,
                ReadingProgress.current_progress,
                ReadingProgress.furthest_progress,
                ReadingProgress.is_completed,
                ReadingProgress.last_read_at,
            ),
        )
        .outerjoin(ReadingProgress, ReadingProgress.book_id == Book.id)
        .where(Book.user_id == user_id)
    )

    if sort == "last_read":
        stmt = stmt.where(
            Book.deleted_at.is_(None),
            Book.processing_status.in_(("READY", "READY_WITH_WARNINGS")),
            ReadingProgress.last_read_at.is_not(None),
        )
    elif trashed:
        cutoff = now - timedelta(days=retention_days)
        stmt = stmt.where(Book.deleted_at.is_not(None), Book.deleted_at > cutoff)
    else:
        stmt = stmt.where(Book.deleted_at.is_(None))

    if folder_id_param == "root":
        stmt = stmt.where(Book.folder_id.is_(None))
    elif folder_uuid is not None:
        stmt = stmt.where(Book.folder_id == folder_uuid)

    if q is not None:
        trimmed_q = q.strip()
        if trimmed_q:
            escaped = trimmed_q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            pattern = f"%{escaped}%"
            stmt = stmt.where(
                or_(
                    Book.title.ilike(pattern, escape="\\"),
                    Book.author.ilike(pattern, escape="\\"),
                    Book.original_filename.ilike(pattern, escape="\\"),
                )
            )

    if sort == "last_read":
        stmt = stmt.order_by(ReadingProgress.last_read_at.desc(), Book.id.desc())
        if cursor is not None:
            cursor_last_read_at, cursor_id = _decode_book_cursor(cursor)
            stmt = stmt.where(
                tuple_(ReadingProgress.last_read_at, Book.id) < (cursor_last_read_at, cursor_id)
            )
    else:
        stmt = stmt.order_by(Book.created_at.desc(), Book.id.desc())
        if cursor is not None:
            cursor_created_at, cursor_id = _decode_book_cursor(cursor)
            stmt = stmt.where(tuple_(Book.created_at, Book.id) < (cursor_created_at, cursor_id))

    rows = list((await db.execute(stmt.limit(limit + 1))).all())
    has_more = len(rows) > limit
    page_rows = rows[:limit]

    items = [_book_to_summary(book, progress) for book, progress in page_rows]
    if has_more:
        last_book, last_progress = page_rows[-1]
        cursor_ts = (
            last_progress.last_read_at
            if sort == "last_read" and last_progress is not None and last_progress.last_read_at
            else last_book.created_at
        )
        next_cursor = _encode_book_cursor(cursor_ts, last_book.id)
    else:
        next_cursor = None
    return PaginatedBooks(items=items, next_cursor=next_cursor)


async def _get_owned_book(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    include_trashed: bool = False,
) -> Book:
    stmt = select(Book).where(Book.id == book_id, Book.user_id == user_id)
    if not include_trashed:
        stmt = stmt.where(Book.deleted_at.is_(None))
    book = (await db.execute(stmt)).scalar_one_or_none()
    if book is None:
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="book_not_found",
            message="Book not found.",
        )
    return book


async def get_book_detail(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
) -> BookDetail:
    """Return detailed metadata for an active owned book."""
    book = await _get_owned_book(db, user_id=user_id, book_id=book_id, include_trashed=False)
    progress = await _get_progress_for_book(db, book.id)
    return _book_to_detail(book, progress)


async def update_book_metadata(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    payload: UpdateBookMetadataRequest,
) -> BookDetail:
    """Edit book title, author, or description and record metadata_overrides."""
    book = await _get_owned_book(db, user_id=user_id, book_id=book_id, include_trashed=False)
    overrides: dict[str, Any] = dict(book.metadata_overrides or {})
    fields_set = payload.model_fields_set

    if "title" in fields_set and payload.title is not None:
        book.title = payload.title
        overrides["title"] = True
    if "author" in fields_set:
        cleaned_author = payload.author.strip() if payload.author is not None else None
        book.author = cleaned_author or None
        overrides["author"] = True
    if "description" in fields_set:
        cleaned_desc = payload.description.strip() if payload.description is not None else None
        book.description = cleaned_desc or None
        overrides["description"] = True

    book.metadata_overrides = overrides
    book.updated_at = datetime.now(UTC)
    await db.commit()
    await db.refresh(book)
    progress = await _get_progress_for_book(db, book.id)
    return _book_to_detail(book, progress)


async def trash_book(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
) -> None:
    """Soft-delete an owned book into the 30-day trash without touching stored bytes."""
    book = await _get_owned_book(db, user_id=user_id, book_id=book_id, include_trashed=False)
    now = datetime.now(UTC)
    book.deleted_at = now
    book.updated_at = now
    await db.commit()


async def restore_book(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    retention_days: int,
) -> BookDetail:
    """Restore a trashed owned book within the retention window."""
    book = await _get_owned_book(db, user_id=user_id, book_id=book_id, include_trashed=True)
    if book.deleted_at is None:
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="book_not_found",
            message="Book is not in trash.",
        )

    now = datetime.now(UTC)
    if book.deleted_at <= now - timedelta(days=retention_days):
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="trash_expired",
            message="Book trash retention window has expired.",
        )

    book.deleted_at = None
    book.updated_at = now
    await db.commit()
    await db.refresh(book)
    progress = await _get_progress_for_book(db, book.id)
    return _book_to_detail(book, progress)


def read_book_cover_bytes(
    *,
    storage: StorageBackend,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
) -> bytes:
    """Read authorized book cover bytes from private storage."""
    key = book_cover_key(user_id, book_id)
    try:
        return storage.get_bytes(key)
    except StorageNotFoundError as exc:
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="cover_not_found",
            message="Book cover not found.",
        ) from exc
    except StorageUnavailableError as exc:
        raise AppError(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="storage_unavailable",
            message="Storage backend is temporarily unavailable.",
        ) from exc


async def get_owned_book_for_cover(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
) -> Book:
    """Verify ownership and cover presence for an active book."""
    book = await _get_owned_book(db, user_id=user_id, book_id=book_id, include_trashed=False)
    if not book.has_cover:
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="cover_not_found",
            message="Book cover not found.",
        )
    return book


def purge_expired_trash(
    session: Session,
    storage: StorageBackend,
    *,
    retention_days: int = 30,
    now: datetime | None = None,
) -> tuple[int, int]:
    """Permanently purge trashed books past retention_days and delete their stored assets.

    Deletes storage assets before deleting the database row so transient storage errors
    can be retried cleanly without leaving orphan objects.
    Returns (purged_books, failed_books).
    """
    current_time = now or datetime.now(UTC)
    cutoff = current_time - timedelta(days=retention_days)
    expired_books = list(
        session.execute(
            select(Book)
            .where(Book.deleted_at.is_not(None), Book.deleted_at <= cutoff)
            .order_by(Book.deleted_at.asc(), Book.id.asc())
        )
        .scalars()
        .all()
    )

    purged = 0
    failed = 0
    for book in expired_books:
        prefix = book_dir_prefix(book.user_id, book.id)
        try:
            storage.delete_prefix(prefix)
            session.delete(book)
            session.commit()
            purged += 1
        except StorageError as exc:
            session.rollback()
            failed += 1
            logger.warning(
                "trash_purge_storage_failed",
                book_id=str(book.id),
                error_type=type(exc).__name__,
            )
    return purged, failed
