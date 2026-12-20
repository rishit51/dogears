"""Signed-in account profile, analytics preference, and password change endpoints."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Response, status
from fastapi_users import InvalidPasswordException
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.csrf import get_app_settings, rotate_csrf_cookie
from app.core.errors import AppError
from app.core.logging import get_logger
from app.db.session import get_async_db
from app.models.identity import User
from app.schemas.identity import ChangePasswordRequest, UpdateMeRequest, UserRead
from app.services.activity import close_open_sessions_for_user, delete_user_reading_history
from app.services.auth import (
    AuthComponents,
    HashedDatabaseSessionStrategy,
    UserManager,
    get_session_strategy,
    get_user_manager,
    revoke_all_user_sessions,
)

logger = get_logger(__name__)


def build_me_router(auth: AuthComponents) -> APIRouter:
    """Create the /me router bound to the provided AuthComponents."""
    router = APIRouter(prefix="/me", tags=["me"])

    @router.get("", response_model=UserRead)
    async def read_me(
        user: User = Depends(auth.current_active_user),
    ) -> UserRead:
        """Return the signed-in user's profile and analytics preference."""
        return UserRead.model_validate(user)

    @router.patch("", response_model=UserRead)
    async def update_me(
        payload: UpdateMeRequest,
        user: User = Depends(auth.current_active_user),
        user_manager: UserManager = Depends(get_user_manager),
        db: AsyncSession = Depends(get_async_db),
    ) -> UserRead:
        """Update the signed-in user's analytics preference."""
        updated = await user_manager.user_db.update(
            user,
            {"analytics_enabled": payload.analytics_enabled},
        )
        if not updated.analytics_enabled:
            await close_open_sessions_for_user(db, user_id=updated.id)
        logger.info(
            "account_preferences_updated",
            user_id=str(updated.id),
            analytics_enabled=updated.analytics_enabled,
        )
        return UserRead.model_validate(updated)

    @router.delete("/history", status_code=status.HTTP_204_NO_CONTENT)
    async def delete_my_history(
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> Response:
        """Delete only the signed-in user's recorded reading sessions."""
        await delete_user_reading_history(db, user_id=user.id)
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    @router.post("/password", status_code=status.HTTP_204_NO_CONTENT)
    async def change_password(
        payload: ChangePasswordRequest,
        settings: Settings = Depends(get_app_settings),
        user: User = Depends(auth.current_active_user),
        user_manager: UserManager = Depends(get_user_manager),
        strategy: HashedDatabaseSessionStrategy = Depends(get_session_strategy),
        db: AsyncSession = Depends(get_async_db),
    ) -> Response:
        """Verify current password, update hash, rotate current session, and revoke others."""
        verified, _ = user_manager.password_helper.verify_and_update(
            payload.current_password,
            user.hashed_password,
        )
        if not verified:
            logger.warning("password_change_failed", user_id=str(user.id), reason="invalid_current")
            raise AppError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code="invalid_current_password",
                message="Current password is incorrect.",
            )

        try:
            await user_manager.validate_password(payload.new_password, user)
        except InvalidPasswordException as exc:
            raise AppError(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                code="invalid_password",
                message=str(exc.reason),
            ) from exc

        new_hash = user_manager.password_helper.hash(payload.new_password)
        await user_manager.user_db.update(user, {"hashed_password": new_hash})

        # Revoke all existing sessions, then mint a fresh session and CSRF cookie for this client.
        revoked_count = await revoke_all_user_sessions(db, user_id=user.id)
        new_token = await strategy.write_token(user)

        response = Response(status_code=status.HTTP_204_NO_CONTENT)
        auth.transport.apply_login_cookie(response, new_token)
        rotate_csrf_cookie(response, settings)
        logger.info(
            "password_changed",
            user_id=str(user.id),
            revoked_sessions=revoked_count,
        )
        return response

    return router
