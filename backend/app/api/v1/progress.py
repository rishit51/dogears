"""Reading progress endpoints under /api/v1/books/{book_id}/progress."""

from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.session import get_async_db
from app.models.identity import User
from app.schemas.reading import (
    ProgressState,
    ProgressUpdateRequest,
    ProgressVersionRequest,
)
from app.services.auth import AuthComponents
from app.services.reading import (
    get_progress,
    mark_book_completed,
    mark_book_unread,
    reset_progress,
    update_progress,
)


def build_progress_router(auth: AuthComponents) -> APIRouter:
    """Create the /books/{book_id}/progress router."""
    router = APIRouter(prefix="/books/{book_id}/progress", tags=["progress"])

    @router.get("", response_model=ProgressState)
    async def read_progress(
        book_id: uuid.UUID,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> ProgressState:
        """Return canonical reading progress (version 0 before first save)."""
        return await get_progress(db, user_id=user.id, book_id=book_id)

    @router.put("", response_model=ProgressState)
    async def put_progress(
        book_id: uuid.UUID,
        payload: ProgressUpdateRequest,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> ProgressState:
        """Save reading location and progress using optimistic version check."""
        return await update_progress(db, user_id=user.id, book_id=book_id, payload=payload)

    @router.post("/complete", response_model=ProgressState)
    async def post_complete(
        book_id: uuid.UUID,
        payload: ProgressVersionRequest,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> ProgressState:
        """Manually mark the book completed."""
        return await mark_book_completed(
            db,
            user_id=user.id,
            book_id=book_id,
            expected_version=payload.expected_version,
        )

    @router.post("/unread", response_model=ProgressState)
    async def post_unread(
        book_id: uuid.UUID,
        payload: ProgressVersionRequest,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> ProgressState:
        """Clear manual completion while keeping reading location and version."""
        return await mark_book_unread(
            db,
            user_id=user.id,
            book_id=book_id,
            expected_version=payload.expected_version,
        )

    @router.post("/reset", response_model=ProgressState)
    async def post_reset(
        book_id: uuid.UUID,
        payload: ProgressVersionRequest,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> ProgressState:
        """Reset position, progress, completion, and last_read_at while retaining version."""
        return await reset_progress(
            db,
            user_id=user.id,
            book_id=book_id,
            expected_version=payload.expected_version,
        )

    return router
