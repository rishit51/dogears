"""Library folders endpoints: list, create, rename, and delete with promotion."""

from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Query, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.session import get_async_db
from app.models.identity import User
from app.schemas.library import (
    CreateFolderRequest,
    FolderItem,
    PaginatedFolders,
    RenameFolderRequest,
)
from app.services.auth import AuthComponents
from app.services.library import (
    create_folder,
    delete_folder,
    list_folders,
    rename_folder,
)


def build_folders_router(auth: AuthComponents) -> APIRouter:
    """Create the /folders router bound to the provided AuthComponents."""
    router = APIRouter(prefix="/folders", tags=["folders"])

    @router.get("", response_model=PaginatedFolders)
    async def get_folders(
        parent_id: str | None = Query(default=None),
        cursor: str | None = Query(default=None),
        limit: int = Query(default=30, ge=1, le=100),
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> PaginatedFolders:
        """List owned folders at root (default/root) or directly under parent_id."""
        return await list_folders(
            db,
            user_id=user.id,
            parent_id_param=parent_id,
            cursor=cursor,
            limit=limit,
        )

    @router.post("", response_model=FolderItem, status_code=status.HTTP_201_CREATED)
    async def post_folder(
        payload: CreateFolderRequest,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> FolderItem:
        """Create a new folder under root or an owned parent folder."""
        return await create_folder(
            db,
            user_id=user.id,
            name=payload.name,
            parent_id=payload.parent_id,
        )

    @router.patch("/{folder_id}", response_model=FolderItem)
    async def patch_folder(
        folder_id: uuid.UUID,
        payload: RenameFolderRequest,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> FolderItem:
        """Rename an owned folder."""
        return await rename_folder(
            db,
            user_id=user.id,
            folder_id=folder_id,
            name=payload.name,
        )

    @router.delete("/{folder_id}", status_code=status.HTTP_204_NO_CONTENT)
    async def remove_folder(
        folder_id: uuid.UUID,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> Response:
        """Delete an owned folder and promote its children and books atomically."""
        await delete_folder(db, user_id=user.id, folder_id=folder_id)
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    return router
