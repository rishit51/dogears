"""Bulk atomic move endpoint for books and folders."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.session import get_async_db
from app.models.identity import User
from app.schemas.library import MoveItemsRequest, MoveItemsResponse
from app.services.auth import AuthComponents
from app.services.library import move_items


def build_moves_router(auth: AuthComponents) -> APIRouter:
    """Create the /moves router bound to the provided AuthComponents."""
    router = APIRouter(prefix="/moves", tags=["moves"])

    @router.post("", response_model=MoveItemsResponse)
    async def post_moves(
        payload: MoveItemsRequest,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> MoveItemsResponse:
        """Atomically move owned books and/or folders to destination_id or root."""
        return await move_items(db, user_id=user.id, payload=payload)

    return router
