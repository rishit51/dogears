"""Highlight and bookmark domain services: overlap checks, canonical uniqueness, filters."""

from __future__ import annotations

import base64
import binascii
import functools
import hashlib
import json
import uuid
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal, cast

import anyio.to_thread
from fastapi import status
from sqlalchemy import func, or_, select, tuple_
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.core.logging import get_logger
from app.models.annotations import Bookmark, Highlight
from app.models.document import DocumentText
from app.models.library import Book
from app.schemas.annotations import (
    BookmarkItem,
    BookmarkPosition,
    BookmarkPositionInput,
    CreateBookmarkRequest,
    CreateHighlightRequest,
    EpubBookmarkPosition,
    EpubBookmarkPositionInput,
    EpubHighlightAnchor,
    HighlightAnchor,
    HighlightColor,
    HighlightItem,
    PaginatedBookmarks,
    PaginatedHighlights,
    PdfBookmarkPosition,
    PdfHighlightAnchor,
    UpdateBookmarkRequest,
    UpdateHighlightRequest,
    canonicalize_bookmark_position,
)
from app.services.reader import (
    build_epub_manifest,
    derive_epub_resource_id,
    get_readable_book,
)
from app.services.storage import StorageBackend

logger = get_logger(__name__)

AnnotationSort = Literal["created_desc", "created_asc"]
RECT_OVERLAP_EPS = 1e-3


def _escape_like(term: str) -> str:
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _encode_cursor(created_at: datetime, entry_id: uuid.UUID, sort: AnnotationSort) -> str:
    payload = json.dumps({"c": created_at.isoformat(), "i": str(entry_id), "s": sort}).encode(
        "utf-8"
    )
    return base64.urlsafe_b64encode(payload).decode("ascii")


def _decode_cursor(cursor: str, expected_sort: AnnotationSort) -> tuple[datetime, uuid.UUID]:
    try:
        raw = base64.urlsafe_b64decode(cursor.encode("ascii"))
        data = json.loads(raw.decode("utf-8"))
        if data["s"] != expected_sort:
            raise ValueError("Cursor sort mismatch")
        created_at = datetime.fromisoformat(data["c"])
        if created_at.tzinfo is None:
            created_at = created_at.replace(tzinfo=UTC)
        entry_id = uuid.UUID(data["i"])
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
    return created_at, entry_id


async def _lock_book_highlights(db: AsyncSession, book_id: uuid.UUID) -> None:
    """Acquire a transaction-scoped advisory lock serializing highlight writes on one book."""
    digest = hashlib.blake2b(b"book_highlights:" + book_id.bytes, digest_size=8).digest()
    key = int.from_bytes(digest, "big", signed=True)
    await db.execute(select(func.pg_advisory_xact_lock(key)))


def _parse_stored_anchor(raw: dict[str, object]) -> HighlightAnchor:
    if raw.get("kind") == "pdf":
        return PdfHighlightAnchor.model_validate(raw)
    return EpubHighlightAnchor.model_validate(raw)


def _parse_stored_bookmark_position(raw: dict[str, object]) -> BookmarkPosition:
    if raw.get("kind") == "pdf":
        return PdfBookmarkPosition.model_validate(raw)
    return EpubBookmarkPosition.model_validate(raw)


def _highlight_to_item(row: Highlight) -> HighlightItem:
    return HighlightItem(
        id=row.id,
        book_id=row.book_id,
        selected_text=row.selected_text,
        anchor=_parse_stored_anchor(row.anchor),
        color=cast(HighlightColor, row.color),
        comment=row.comment,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _bookmark_to_item(row: Bookmark) -> BookmarkItem:
    return BookmarkItem(
        id=row.id,
        book_id=row.book_id,
        name=row.name,
        position=_parse_stored_bookmark_position(row.position),
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


@dataclass(frozen=True, slots=True)
class _EpubSpineInfo:
    ref_to_position: dict[str, int]
    ref_to_source: dict[str, str]


async def _load_epub_spine_info(
    db: AsyncSession,
    *,
    book: Book,
    storage: StorageBackend | None,
    required_refs: tuple[str, ...] = (),
) -> _EpubSpineInfo:
    """Resolve EPUB source_reference and resource_id aliases via document_text or manifest."""
    rows = (
        await db.execute(
            select(DocumentText.position, DocumentText.source_reference).where(
                DocumentText.book_id == book.id
            )
        )
    ).all()
    ref_to_position: dict[str, int] = {}
    ref_to_source: dict[str, str] = {}
    for position, source_reference in rows:
        if source_reference:
            res_id = derive_epub_resource_id(book.id, source_reference)
            ref_to_position[source_reference] = position
            ref_to_position[res_id] = position
            ref_to_source[source_reference] = source_reference
            ref_to_source[res_id] = source_reference

    needs_manifest = not ref_to_source or any(ref not in ref_to_source for ref in required_refs)
    if needs_manifest and storage is not None:
        manifest = await anyio.to_thread.run_sync(
            functools.partial(build_epub_manifest, book=book, storage=storage)
        )
        for item in manifest.spine:
            ref_to_position[item.source_reference] = item.position
            ref_to_position[item.resource_id] = item.position
            ref_to_source[item.source_reference] = item.source_reference
            ref_to_source[item.resource_id] = item.source_reference

    return _EpubSpineInfo(ref_to_position=ref_to_position, ref_to_source=ref_to_source)


def _canonicalize_v1_anchor_for_spine(
    anchor: str,
    *,
    expected_source_ref: str,
    ref_to_source: dict[str, str],
    error_code: str,
) -> str:
    if not anchor.startswith("v1:"):
        return anchor
    parts = anchor.split(":")
    if len(parts) < 5:
        return anchor

    mapped = ref_to_source.get(parts[1])
    if mapped is None:
        raise AppError(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code=error_code,
            message="EPUB anchor references an unknown spine item.",
        )
    if mapped != expected_source_ref:
        raise AppError(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code=error_code,
            message="EPUB anchor resource does not match spine_ref.",
        )
    return ":".join(["v1", expected_source_ref, *parts[2:]])


def _validate_and_canonicalize_highlight_anchor(
    book: Book,
    anchor: HighlightAnchor,
    spine_info: _EpubSpineInfo,
) -> HighlightAnchor:
    if book.format == "PDF":
        if not isinstance(anchor, PdfHighlightAnchor):
            raise AppError(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                code="invalid_anchor",
                message="PDF books require an anchor with kind 'pdf'.",
            )
        if book.page_count is not None and anchor.end_page_index >= book.page_count:
            raise AppError(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                code="invalid_anchor",
                message="Page index is outside the PDF.",
            )
        return anchor

    if not isinstance(anchor, EpubHighlightAnchor):
        raise AppError(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code="invalid_anchor",
            message="EPUB books require an anchor with kind 'epub'.",
        )

    start_source = spine_info.ref_to_source.get(anchor.start_spine_ref)
    end_source = spine_info.ref_to_source.get(anchor.end_spine_ref)
    if start_source is None or end_source is None:
        raise AppError(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code="invalid_anchor",
            message="Unknown EPUB spine_ref for this book.",
        )

    start_pos = spine_info.ref_to_position[start_source]
    end_pos = spine_info.ref_to_position[end_source]
    if start_pos > end_pos:
        raise AppError(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code="invalid_anchor",
            message="start_spine_ref must precede end_spine_ref.",
        )
    if start_pos == end_pos and anchor.end_offset <= anchor.start_offset:
        raise AppError(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code="invalid_anchor",
            message="end_offset must exceed start_offset within the same spine document.",
        )

    canonical_start_anchor = _canonicalize_v1_anchor_for_spine(
        anchor.start_anchor,
        expected_source_ref=start_source,
        ref_to_source=spine_info.ref_to_source,
        error_code="invalid_anchor",
    )
    canonical_end_anchor = _canonicalize_v1_anchor_for_spine(
        anchor.end_anchor,
        expected_source_ref=end_source,
        ref_to_source=spine_info.ref_to_source,
        error_code="invalid_anchor",
    )
    return EpubHighlightAnchor(
        kind="epub",
        start_spine_ref=start_source,
        end_spine_ref=end_source,
        start_anchor=canonical_start_anchor,
        end_anchor=canonical_end_anchor,
        start_offset=anchor.start_offset,
        end_offset=anchor.end_offset,
        prefix_context=anchor.prefix_context,
        suffix_context=anchor.suffix_context,
    )


def _validate_and_canonicalize_bookmark_position(
    book: Book,
    position: BookmarkPositionInput,
    spine_info: _EpubSpineInfo,
) -> BookmarkPosition:
    if book.format == "PDF":
        if position.kind != "pdf":
            raise AppError(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                code="invalid_position",
                message="PDF books require a bookmark position with kind 'pdf'.",
            )
        if book.page_count is not None and position.page_index >= book.page_count:
            raise AppError(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                code="invalid_position",
                message="Page index is outside the PDF.",
            )
        return canonicalize_bookmark_position(position)

    if not isinstance(position, EpubBookmarkPositionInput):
        raise AppError(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code="invalid_position",
            message="EPUB books require a bookmark position with kind 'epub'.",
        )

    canonical_spine = spine_info.ref_to_source.get(position.spine_ref)
    if canonical_spine is None:
        raise AppError(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code="invalid_position",
            message="Unknown EPUB spine_ref for this book.",
        )

    canonical_anchor = _canonicalize_v1_anchor_for_spine(
        position.anchor,
        expected_source_ref=canonical_spine,
        ref_to_source=spine_info.ref_to_source,
        error_code="invalid_position",
    )
    return EpubBookmarkPosition(
        kind="epub",
        spine_ref=canonical_spine,
        anchor=canonical_anchor,
    )


def pdf_anchors_overlap(a: PdfHighlightAnchor, b: PdfHighlightAnchor) -> bool:
    """Return True if two normalized PDF highlight anchors overlap."""
    if a.end_page_index < b.start_page_index or b.end_page_index < a.start_page_index:
        return False

    if (
        a.start_offset is not None
        and a.end_offset is not None
        and b.start_offset is not None
        and b.end_offset is not None
    ):
        start_a = (a.start_page_index, a.start_offset)
        end_a = (a.end_page_index, a.end_offset)
        start_b = (b.start_page_index, b.start_offset)
        end_b = (b.end_page_index, b.end_offset)
        return start_a < end_b and start_b < end_a

    rects_a = defaultdict(list)
    for rect in a.rects:
        rects_a[rect.page_index].append(rect)

    rects_b = defaultdict(list)
    for rect in b.rects:
        rects_b[rect.page_index].append(rect)

    # Interior pages of a multi-page highlight are fully spanned by it.
    if any(a.start_page_index < p < a.end_page_index for p in rects_b):
        return True
    if any(b.start_page_index < p < b.end_page_index for p in rects_a):
        return True

    for page_idx in rects_a.keys() & rects_b.keys():
        for r1 in rects_a[page_idx]:
            for r2 in rects_b[page_idx]:
                overlap_x = min(r1.x + r1.width, r2.x + r2.width) - max(r1.x, r2.x)
                overlap_y = min(r1.y + r1.height, r2.y + r2.height) - max(r1.y, r2.y)
                if overlap_x > RECT_OVERLAP_EPS and overlap_y > RECT_OVERLAP_EPS:
                    return True
    return False


def epub_anchors_overlap(
    a: EpubHighlightAnchor,
    b: EpubHighlightAnchor,
    spine_positions: dict[str, int],
) -> bool:
    """Return True if two EPUB structural highlight anchors overlap."""
    a_start_pos = spine_positions.get(a.start_spine_ref)
    a_end_pos = spine_positions.get(a.end_spine_ref)
    b_start_pos = spine_positions.get(b.start_spine_ref)
    b_end_pos = spine_positions.get(b.end_spine_ref)

    if (
        a_start_pos is not None
        and a_end_pos is not None
        and b_start_pos is not None
        and b_end_pos is not None
    ):
        start_a = (a_start_pos, a.start_offset)
        end_a = (a_end_pos, a.end_offset)
        start_b = (b_start_pos, b.start_offset)
        end_b = (b_end_pos, b.end_offset)
        return start_a < end_b and start_b < end_a

    # Single-spine fallback when spine order metadata is unavailable.
    if (
        a.start_spine_ref == a.end_spine_ref
        and b.start_spine_ref == b.end_spine_ref
        and a.start_spine_ref == b.start_spine_ref
    ):
        return a.start_offset < b.end_offset and b.start_offset < a.end_offset

    # Cross-spine fallback on matching boundary spine refs.
    if a.end_spine_ref == b.start_spine_ref and b.start_offset < a.end_offset:
        return True
    if b.end_spine_ref == a.start_spine_ref and a.start_offset < b.end_offset:
        return True
    return a.start_spine_ref == b.start_spine_ref and a.end_spine_ref == b.end_spine_ref


def _anchors_overlap(
    candidate: HighlightAnchor,
    existing: HighlightAnchor,
    spine_positions: dict[str, int],
) -> bool:
    if isinstance(candidate, PdfHighlightAnchor) and isinstance(existing, PdfHighlightAnchor):
        return pdf_anchors_overlap(candidate, existing)
    if isinstance(candidate, EpubHighlightAnchor) and isinstance(existing, EpubHighlightAnchor):
        return epub_anchors_overlap(candidate, existing, spine_positions)
    return False


async def _find_overlapping_highlight_id(
    db: AsyncSession,
    *,
    book_id: uuid.UUID,
    anchor: HighlightAnchor,
    spine_positions: dict[str, int],
    exclude_highlight_id: uuid.UUID | None = None,
) -> uuid.UUID | None:
    stmt = (
        select(Highlight.id, Highlight.anchor)
        .where(Highlight.book_id == book_id)
        .order_by(Highlight.created_at.asc(), Highlight.id.asc())
    )
    if exclude_highlight_id is not None:
        stmt = stmt.where(Highlight.id != exclude_highlight_id)

    rows = (await db.execute(stmt)).tuples().all()
    for existing_id, raw_anchor in rows:
        existing_anchor = _parse_stored_anchor(raw_anchor)
        if _anchors_overlap(anchor, existing_anchor, spine_positions):
            return cast(uuid.UUID, existing_id)
    return None


async def list_highlights(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    color: HighlightColor | None,
    q: str | None,
    sort: AnnotationSort,
    cursor: str | None,
    limit: int,
) -> PaginatedHighlights:
    """List highlights for an owned readable book with color/text filtering and paging."""
    book = await get_readable_book(db, user_id=user_id, book_id=book_id)
    stmt = select(Highlight).where(Highlight.book_id == book.id)

    if color is not None:
        stmt = stmt.where(Highlight.color == color)

    if q is not None:
        trimmed = q.strip()
        if trimmed:
            pattern = f"%{_escape_like(trimmed)}%"
            stmt = stmt.where(
                or_(
                    Highlight.selected_text.ilike(pattern, escape="\\"),
                    func.coalesce(Highlight.comment, "").ilike(pattern, escape="\\"),
                )
            )

    if sort == "created_asc":
        stmt = stmt.order_by(Highlight.created_at.asc(), Highlight.id.asc())
        if cursor is not None:
            cursor_ts, cursor_id = _decode_cursor(cursor, sort)
            stmt = stmt.where(tuple_(Highlight.created_at, Highlight.id) > (cursor_ts, cursor_id))
    else:
        stmt = stmt.order_by(Highlight.created_at.desc(), Highlight.id.desc())
        if cursor is not None:
            cursor_ts, cursor_id = _decode_cursor(cursor, sort)
            stmt = stmt.where(tuple_(Highlight.created_at, Highlight.id) < (cursor_ts, cursor_id))

    rows = list((await db.execute(stmt.limit(limit + 1))).scalars().all())
    has_more = len(rows) > limit
    page_rows = rows[:limit]
    items = [_highlight_to_item(row) for row in page_rows]
    next_cursor = (
        _encode_cursor(page_rows[-1].created_at, page_rows[-1].id, sort) if has_more else None
    )
    return PaginatedHighlights(items=items, next_cursor=next_cursor)


async def create_highlight(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    payload: CreateHighlightRequest,
    storage: StorageBackend | None = None,
) -> HighlightItem:
    """Create a highlight after serialized per-book overlap validation."""
    await _lock_book_highlights(db, book_id)
    book = await get_readable_book(db, user_id=user_id, book_id=book_id)
    target_book_id = book.id

    spine_info = (
        await _load_epub_spine_info(
            db,
            book=book,
            storage=storage,
            required_refs=(
                (payload.anchor.start_spine_ref, payload.anchor.end_spine_ref)
                if isinstance(payload.anchor, EpubHighlightAnchor)
                else ()
            ),
        )
        if book.format == "EPUB"
        else _EpubSpineInfo(ref_to_position={}, ref_to_source={})
    )
    canonical_anchor = _validate_and_canonicalize_highlight_anchor(
        book,
        payload.anchor,
        spine_info,
    )

    conflict_id = await _find_overlapping_highlight_id(
        db,
        book_id=target_book_id,
        anchor=canonical_anchor,
        spine_positions=spine_info.ref_to_position,
    )
    if conflict_id is not None:
        await db.rollback()
        raise AppError(
            status_code=status.HTTP_409_CONFLICT,
            code="highlight_overlap",
            message="Highlight overlaps with an existing highlight.",
            extra={"existing_highlight_id": str(conflict_id)},
        )

    now = datetime.now(UTC)
    row = Highlight(
        book_id=target_book_id,
        selected_text=payload.selected_text,
        anchor=canonical_anchor.model_dump(mode="json"),
        color=payload.color,
        comment=payload.comment,
        created_at=now,
        updated_at=now,
    )
    db.add(row)
    await db.commit()
    await db.refresh(row)

    logger.info(
        "highlight_created",
        book_id=str(target_book_id),
        highlight_id=str(row.id),
        color=row.color,
    )
    return _highlight_to_item(row)


async def update_highlight(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    highlight_id: uuid.UUID,
    payload: UpdateHighlightRequest,
    storage: StorageBackend | None = None,
) -> HighlightItem:
    """Edit highlight color, comment, text, or anchor with serialized overlap validation."""
    await _lock_book_highlights(db, book_id)
    book = await get_readable_book(db, user_id=user_id, book_id=book_id)
    target_book_id = book.id

    row = (
        await db.execute(
            select(Highlight).where(
                Highlight.id == highlight_id,
                Highlight.book_id == target_book_id,
            )
        )
    ).scalar_one_or_none()
    if row is None:
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="highlight_not_found",
            message="Highlight not found.",
        )

    if "anchor" in payload.model_fields_set and payload.anchor is not None:
        spine_info = (
            await _load_epub_spine_info(
                db,
                book=book,
                storage=storage,
                required_refs=(
                    (payload.anchor.start_spine_ref, payload.anchor.end_spine_ref)
                    if isinstance(payload.anchor, EpubHighlightAnchor)
                    else ()
                ),
            )
            if book.format == "EPUB"
            else _EpubSpineInfo(ref_to_position={}, ref_to_source={})
        )
        canonical_anchor = _validate_and_canonicalize_highlight_anchor(
            book,
            payload.anchor,
            spine_info,
        )
        conflict_id = await _find_overlapping_highlight_id(
            db,
            book_id=target_book_id,
            anchor=canonical_anchor,
            spine_positions=spine_info.ref_to_position,
            exclude_highlight_id=row.id,
        )
        if conflict_id is not None:
            await db.rollback()
            raise AppError(
                status_code=status.HTTP_409_CONFLICT,
                code="highlight_overlap",
                message="Highlight overlaps with an existing highlight.",
                extra={"existing_highlight_id": str(conflict_id)},
            )
        row.anchor = canonical_anchor.model_dump(mode="json")

    if "selected_text" in payload.model_fields_set and payload.selected_text is not None:
        row.selected_text = payload.selected_text
    if "color" in payload.model_fields_set and payload.color is not None:
        row.color = payload.color
    if "comment" in payload.model_fields_set:
        row.comment = payload.comment

    if payload.model_fields_set:
        row.updated_at = datetime.now(UTC)
        await db.commit()
        await db.refresh(row)

    logger.info(
        "highlight_updated",
        book_id=str(target_book_id),
        highlight_id=str(row.id),
    )
    return _highlight_to_item(row)


async def delete_highlight(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    highlight_id: uuid.UUID,
) -> None:
    """Delete an owned highlight (and its embedded comment)."""
    await _lock_book_highlights(db, book_id)
    book = await get_readable_book(db, user_id=user_id, book_id=book_id)
    target_book_id = book.id

    row = (
        await db.execute(
            select(Highlight).where(
                Highlight.id == highlight_id,
                Highlight.book_id == target_book_id,
            )
        )
    ).scalar_one_or_none()
    if row is None:
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="highlight_not_found",
            message="Highlight not found.",
        )

    await db.delete(row)
    await db.commit()
    logger.info(
        "highlight_deleted",
        book_id=str(target_book_id),
        highlight_id=str(highlight_id),
    )


async def list_bookmarks(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    q: str | None,
    sort: AnnotationSort,
    cursor: str | None,
    limit: int,
) -> PaginatedBookmarks:
    """List bookmarks for an owned readable book with optional name search and paging."""
    book = await get_readable_book(db, user_id=user_id, book_id=book_id)
    stmt = select(Bookmark).where(Bookmark.book_id == book.id)

    if q is not None:
        trimmed = q.strip()
        if trimmed:
            pattern = f"%{_escape_like(trimmed)}%"
            stmt = stmt.where(func.coalesce(Bookmark.name, "").ilike(pattern, escape="\\"))

    if sort == "created_asc":
        stmt = stmt.order_by(Bookmark.created_at.asc(), Bookmark.id.asc())
        if cursor is not None:
            cursor_ts, cursor_id = _decode_cursor(cursor, sort)
            stmt = stmt.where(tuple_(Bookmark.created_at, Bookmark.id) > (cursor_ts, cursor_id))
    else:
        stmt = stmt.order_by(Bookmark.created_at.desc(), Bookmark.id.desc())
        if cursor is not None:
            cursor_ts, cursor_id = _decode_cursor(cursor, sort)
            stmt = stmt.where(tuple_(Bookmark.created_at, Bookmark.id) < (cursor_ts, cursor_id))

    rows = list((await db.execute(stmt.limit(limit + 1))).scalars().all())
    has_more = len(rows) > limit
    page_rows = rows[:limit]
    items = [_bookmark_to_item(row) for row in page_rows]
    next_cursor = (
        _encode_cursor(page_rows[-1].created_at, page_rows[-1].id, sort) if has_more else None
    )
    return PaginatedBookmarks(items=items, next_cursor=next_cursor)


async def create_bookmark(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    payload: CreateBookmarkRequest,
    storage: StorageBackend | None = None,
) -> BookmarkItem:
    """Canonicalize bookmark location and atomically enforce uniqueness per book."""
    book = await get_readable_book(db, user_id=user_id, book_id=book_id)
    target_book_id = book.id
    spine_info = (
        await _load_epub_spine_info(
            db,
            book=book,
            storage=storage,
            required_refs=(
                (payload.position.spine_ref,)
                if isinstance(payload.position, EpubBookmarkPositionInput)
                else ()
            ),
        )
        if book.format == "EPUB"
        else _EpubSpineInfo(ref_to_position={}, ref_to_source={})
    )
    canonical_pos = _validate_and_canonicalize_bookmark_position(
        book,
        payload.position,
        spine_info,
    )
    pos_dict = canonical_pos.model_dump(mode="json")
    now = datetime.now(UTC)

    insert_stmt = (
        pg_insert(Bookmark)
        .values(
            id=uuid.uuid4(),
            book_id=target_book_id,
            name=payload.name,
            position=pos_dict,
            created_at=now,
            updated_at=now,
        )
        .on_conflict_do_nothing(index_elements=[Bookmark.book_id, Bookmark.position])
        .returning(Bookmark)
    )
    inserted = (await db.execute(insert_stmt)).scalar_one_or_none()
    if inserted is not None:
        await db.commit()
        logger.info(
            "bookmark_created",
            book_id=str(target_book_id),
            bookmark_id=str(inserted.id),
        )
        return _bookmark_to_item(inserted)

    await db.rollback()
    existing = (
        await db.execute(
            select(Bookmark).where(
                Bookmark.book_id == target_book_id,
                Bookmark.position == pos_dict,
            )
        )
    ).scalar_one_or_none()
    extra: dict[str, object] = {}
    if existing is not None:
        extra["existing_bookmark_id"] = str(existing.id)
    raise AppError(
        status_code=status.HTTP_409_CONFLICT,
        code="duplicate_bookmark",
        message="A bookmark already exists at this location.",
        extra=extra or None,
    )


async def update_bookmark(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    bookmark_id: uuid.UUID,
    payload: UpdateBookmarkRequest,
) -> BookmarkItem:
    """Update an existing bookmark's optional label."""
    book = await get_readable_book(db, user_id=user_id, book_id=book_id)
    target_book_id = book.id

    row = (
        await db.execute(
            select(Bookmark).where(
                Bookmark.id == bookmark_id,
                Bookmark.book_id == target_book_id,
            )
        )
    ).scalar_one_or_none()
    if row is None:
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="bookmark_not_found",
            message="Bookmark not found.",
        )

    if "name" in payload.model_fields_set:
        row.name = payload.name
        row.updated_at = datetime.now(UTC)
        await db.commit()
        await db.refresh(row)

    logger.info(
        "bookmark_updated",
        book_id=str(target_book_id),
        bookmark_id=str(row.id),
    )
    return _bookmark_to_item(row)


async def delete_bookmark(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    bookmark_id: uuid.UUID,
) -> None:
    """Delete an owned bookmark."""
    book = await get_readable_book(db, user_id=user_id, book_id=book_id)
    target_book_id = book.id

    row = (
        await db.execute(
            select(Bookmark).where(
                Bookmark.id == bookmark_id,
                Bookmark.book_id == target_book_id,
            )
        )
    ).scalar_one_or_none()
    if row is None:
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="bookmark_not_found",
            message="Bookmark not found.",
        )

    await db.delete(row)
    await db.commit()
    logger.info(
        "bookmark_deleted",
        book_id=str(target_book_id),
        bookmark_id=str(bookmark_id),
    )
