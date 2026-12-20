"""In-book full-text search service backed by ParadeDB BM25 index."""

from __future__ import annotations

import hmac
import uuid

from fastapi import status
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.core.logging import get_logger
from app.schemas.search import SearchBookHit, SearchBookRequest, SearchBookResponse
from app.services.reader import derive_epub_resource_id, get_readable_book

logger = get_logger(__name__)

_SEARCH_SQL = text(
    """
    WITH matched AS MATERIALIZED (
        SELECT
            id,
            position,
            source_reference,
            COALESCE(pdb.snippet(content, '', '', 200), left(content, 200)) AS snippet
        FROM document_text
        WHERE book_id = :book_id
          AND content ### :q
    )
    SELECT id, position, source_reference, snippet
    FROM matched
    WHERE (:has_cursor IS FALSE OR (position, id) > (:cursor_pos, :cursor_id))
    ORDER BY position ASC, id ASC
    LIMIT :limit
    """
)


def _encode_search_cursor(position: int, row_id: int, q: str, key: bytes) -> str:
    prefix = f"{position}.{row_id}"
    signature = hmac.digest(key, f"{prefix}:{q}".encode(), "sha256")
    return f"{prefix}.{signature.hex()}"


def _decode_search_cursor(cursor: str, expected_q: str, key: bytes) -> tuple[int, int]:
    try:
        if len(cursor) > 96 or not cursor.isascii():
            raise ValueError("Invalid cursor format")
        pos, ident, _ = cursor.split(".")
        position, row_id = int(pos), int(ident)
        expected = _encode_search_cursor(position, row_id, expected_q, key)
        if not hmac.compare_digest(cursor, expected):
            raise ValueError("Cursor mismatch")
    except ValueError as exc:
        raise AppError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="invalid_cursor",
            message="Invalid pagination cursor.",
        ) from exc
    return position, row_id


async def search_book(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    payload: SearchBookRequest,
    secret_key: str,
) -> SearchBookResponse:
    """Search extracted document_text rows for one owned readable book using ParadeDB."""
    book = await get_readable_book(db, user_id=user_id, book_id=book_id)
    target_book_id = book.id
    book_format = book.format

    key = hmac.digest(
        secret_key.encode(), b"search-cursor-v1:" + user_id.bytes + book_id.bytes, "sha256"
    )
    cursor_state = (
        _decode_search_cursor(payload.cursor, payload.q, key)
        if payload.cursor is not None
        else None
    )

    if not book.search_available:
        logger.info(
            "book_search_completed",
            book_id=str(target_book_id),
            search_available=False,
            result_count=0,
        )
        return SearchBookResponse(items=[], next_cursor=None)

    rows = (
        await db.execute(
            _SEARCH_SQL,
            {
                "book_id": target_book_id,
                "q": payload.q,
                "has_cursor": cursor_state is not None,
                "cursor_pos": cursor_state[0] if cursor_state is not None else 0,
                "cursor_id": cursor_state[1] if cursor_state is not None else 0,
                "limit": payload.limit + 1,
            },
        )
    ).all()

    has_more = len(rows) > payload.limit
    page_rows = rows[: payload.limit]

    items: list[SearchBookHit] = []
    for _row_id, position, source_reference, snippet in page_rows:
        resource_id = (
            derive_epub_resource_id(target_book_id, source_reference)
            if book_format == "EPUB" and source_reference
            else None
        )
        items.append(
            SearchBookHit(
                position=int(position),
                source_reference=source_reference,
                resource_id=resource_id,
                snippet=str(snippet),
            )
        )

    next_cursor: str | None = None
    if has_more:
        last_id, last_pos, _, _ = page_rows[-1]
        next_cursor = _encode_search_cursor(int(last_pos), int(last_id), payload.q, key)

    # Never log query terms or snippet content.
    logger.info(
        "book_search_completed",
        book_id=str(target_book_id),
        search_available=True,
        result_count=len(items),
        has_more=has_more,
    )
    return SearchBookResponse(items=items, next_cursor=next_cursor)
