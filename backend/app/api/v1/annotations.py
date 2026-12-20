"""Highlight and bookmark endpoints under /api/v1/books/{book_id}."""

from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Query, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.session import get_async_db
from app.models.identity import User
from app.schemas.annotations import (
    BookmarkItem,
    CreateBookmarkRequest,
    CreateHighlightRequest,
    HighlightColor,
    HighlightItem,
    PaginatedBookmarks,
    PaginatedHighlights,
    UpdateBookmarkRequest,
    UpdateHighlightRequest,
)
from app.services.annotations import (
    AnnotationSort,
    create_bookmark,
    create_highlight,
    delete_bookmark,
    delete_highlight,
    list_bookmarks,
    list_highlights,
    update_bookmark,
    update_highlight,
)
from app.services.auth import AuthComponents
from app.services.storage import StorageBackend


def _get_storage(request: Request) -> StorageBackend:
    return request.app.state.storage  # type: ignore[no-any-return]


def build_annotations_router(auth: AuthComponents) -> APIRouter:
    """Create the /books/{book_id}/highlights and /bookmarks routers."""
    router = APIRouter(prefix="/books/{book_id}", tags=["annotations"])

    @router.get("/highlights", response_model=PaginatedHighlights)
    async def get_highlights(
        book_id: uuid.UUID,
        color: HighlightColor | None = Query(default=None),
        q: str | None = Query(default=None),
        sort: AnnotationSort = Query(default="created_desc"),
        cursor: str | None = Query(default=None),
        limit: int = Query(default=30, ge=1, le=100),
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> PaginatedHighlights:
        """List owned book highlights filtered by color and passage/comment text."""
        return await list_highlights(
            db,
            user_id=user.id,
            book_id=book_id,
            color=color,
            q=q,
            sort=sort,
            cursor=cursor,
            limit=limit,
        )

    @router.post(
        "/highlights",
        response_model=HighlightItem,
        status_code=status.HTTP_201_CREATED,
    )
    async def post_highlight(
        book_id: uuid.UUID,
        payload: CreateHighlightRequest,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
        storage: StorageBackend = Depends(_get_storage),
    ) -> HighlightItem:
        """Create a non-overlapping highlight with optional comment."""
        return await create_highlight(
            db,
            user_id=user.id,
            book_id=book_id,
            payload=payload,
            storage=storage,
        )

    @router.patch("/highlights/{highlight_id}", response_model=HighlightItem)
    async def patch_highlight(
        book_id: uuid.UUID,
        highlight_id: uuid.UUID,
        payload: UpdateHighlightRequest,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
        storage: StorageBackend = Depends(_get_storage),
    ) -> HighlightItem:
        """Recolor, edit comment (or pass null to delete comment), or update selection."""
        return await update_highlight(
            db,
            user_id=user.id,
            book_id=book_id,
            highlight_id=highlight_id,
            payload=payload,
            storage=storage,
        )

    @router.delete(
        "/highlights/{highlight_id}",
        status_code=status.HTTP_204_NO_CONTENT,
    )
    async def remove_highlight(
        book_id: uuid.UUID,
        highlight_id: uuid.UUID,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> Response:
        """Delete a highlight and its comment."""
        await delete_highlight(
            db,
            user_id=user.id,
            book_id=book_id,
            highlight_id=highlight_id,
        )
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    @router.get("/bookmarks", response_model=PaginatedBookmarks)
    async def get_bookmarks(
        book_id: uuid.UUID,
        q: str | None = Query(default=None),
        sort: AnnotationSort = Query(default="created_desc"),
        cursor: str | None = Query(default=None),
        limit: int = Query(default=30, ge=1, le=100),
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> PaginatedBookmarks:
        """List owned book bookmarks ordered by creation time."""
        return await list_bookmarks(
            db,
            user_id=user.id,
            book_id=book_id,
            q=q,
            sort=sort,
            cursor=cursor,
            limit=limit,
        )

    @router.post(
        "/bookmarks",
        response_model=BookmarkItem,
        status_code=status.HTTP_201_CREATED,
    )
    async def post_bookmark(
        book_id: uuid.UUID,
        payload: CreateBookmarkRequest,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
        storage: StorageBackend = Depends(_get_storage),
    ) -> BookmarkItem:
        """Create a bookmark after canonicalizing position and checking uniqueness."""
        return await create_bookmark(
            db,
            user_id=user.id,
            book_id=book_id,
            payload=payload,
            storage=storage,
        )

    @router.patch("/bookmarks/{bookmark_id}", response_model=BookmarkItem)
    async def patch_bookmark(
        book_id: uuid.UUID,
        bookmark_id: uuid.UUID,
        payload: UpdateBookmarkRequest,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> BookmarkItem:
        """Update or clear a bookmark's optional label."""
        return await update_bookmark(
            db,
            user_id=user.id,
            book_id=book_id,
            bookmark_id=bookmark_id,
            payload=payload,
        )

    @router.delete(
        "/bookmarks/{bookmark_id}",
        status_code=status.HTTP_204_NO_CONTENT,
    )
    async def remove_bookmark(
        book_id: uuid.UUID,
        bookmark_id: uuid.UUID,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> Response:
        """Delete a bookmark."""
        await delete_bookmark(
            db,
            user_id=user.id,
            book_id=book_id,
            bookmark_id=bookmark_id,
        )
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    return router
