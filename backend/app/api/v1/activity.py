"""Optional reading activity endpoints under /api/v1/books/{book_id}/activity."""

from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.csrf import get_app_settings
from app.db.session import get_async_db
from app.models.identity import User
from app.schemas.activity import (
    ActivitySessionItem,
    StartActivityRequest,
    UpdateActivityRequest,
)
from app.services.activity import start_reading_session, update_reading_session
from app.services.auth import AuthComponents


def build_activity_router(auth: AuthComponents) -> APIRouter:
    """Create the /books/{book_id}/activity router."""
    router = APIRouter(prefix="/books/{book_id}/activity", tags=["activity"])

    @router.post(
        "",
        response_model=ActivitySessionItem,
        status_code=status.HTTP_201_CREATED,
    )
    async def post_activity_start(
        book_id: uuid.UUID,
        payload: StartActivityRequest,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> ActivitySessionItem:
        """Start an opt-in reading session for an owned readable book."""
        return await start_reading_session(
            db,
            user=user,
            book_id=book_id,
            payload=payload,
        )

    @router.put("/{session_id}", response_model=ActivitySessionItem)
    async def put_activity_heartbeat(
        book_id: uuid.UUID,
        session_id: uuid.UUID,
        payload: UpdateActivityRequest,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
        settings: Settings = Depends(get_app_settings),
    ) -> ActivitySessionItem:
        """Update cumulative active duration / end_position or close the session."""
        return await update_reading_session(
            db,
            user=user,
            book_id=book_id,
            session_id=session_id,
            payload=payload,
            abandon_seconds=settings.activity_abandon_seconds,
        )

    return router
