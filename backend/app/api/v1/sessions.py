"""Active session listing and remote revocation endpoints."""

from __future__ import annotations

import uuid

from fastapi import APIRouter, Depends, Query, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.csrf import clear_csrf_cookie, get_app_settings
from app.core.errors import AppError
from app.core.logging import get_logger
from app.db.session import get_async_db
from app.models.identity import User
from app.schemas.identity import SessionListResponse
from app.services.auth import AuthComponents, list_active_sessions, revoke_user_session

logger = get_logger(__name__)


def build_sessions_router(auth: AuthComponents) -> APIRouter:
    """Create the /sessions router bound to the provided AuthComponents."""
    router = APIRouter(prefix="/sessions", tags=["sessions"])

    @router.get("", response_model=SessionListResponse)
    async def get_sessions(
        request: Request,
        cursor: str | None = Query(default=None),
        limit: int = Query(default=30, ge=1, le=100),
        settings: Settings = Depends(get_app_settings),
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> SessionListResponse:
        """List active sessions for the signed-in user with a current flag."""
        current_session_id = getattr(request.state, "current_session_id", None)
        return await list_active_sessions(
            db,
            user_id=user.id,
            current_session_id=current_session_id,
            settings=settings,
            cursor=cursor,
            limit=limit,
        )

    @router.delete("/{session_id}", status_code=status.HTTP_204_NO_CONTENT)
    async def delete_session(
        session_id: uuid.UUID,
        request: Request,
        settings: Settings = Depends(get_app_settings),
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> Response:
        """Immediately revoke an owned session; return 404 for missing or foreign IDs."""
        revoked = await revoke_user_session(db, user_id=user.id, session_id=session_id)
        if not revoked:
            raise AppError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="session_not_found",
                message="Session not found.",
            )

        response = Response(status_code=status.HTTP_204_NO_CONTENT)
        current_session_id = getattr(request.state, "current_session_id", None)
        if current_session_id == session_id:
            auth.transport.apply_logout_cookie(response)
            clear_csrf_cookie(response, settings)

        logger.info(
            "session_revoked",
            user_id=str(user.id),
            revoked_session_id=str(session_id),
            revoked_current=(current_session_id == session_id),
        )
        return response

    return router
