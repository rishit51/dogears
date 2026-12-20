"""Authentication, CSRF, and logout endpoints."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Request, Response, status
from fastapi.responses import JSONResponse
from fastapi.security import OAuth2PasswordRequestForm
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.csrf import (
    clear_csrf_cookie,
    get_app_settings,
    issue_csrf_token,
    rotate_csrf_cookie,
)
from app.core.errors import AppError
from app.core.logging import get_logger
from app.core.throttle import LoginThrottle, extract_client_ip
from app.db.session import get_async_db
from app.models.identity import User
from app.schemas.identity import CsrfTokenResponse, LoginRequest, UserRead
from app.services.auth import (
    AuthComponents,
    HashedDatabaseSessionStrategy,
    UserManager,
    get_session_strategy,
    get_user_manager,
    normalize_email,
    revoke_all_user_sessions,
)

logger = get_logger(__name__)


def _mask_email(email: str) -> str:
    local, _, domain = email.partition("@")
    prefix = local[:1] if local else "*"
    return f"{prefix}***@{domain}" if domain else "***"


def _get_login_throttle(request: Request) -> LoginThrottle:
    return request.app.state.login_throttle  # type: ignore[no-any-return]


def build_auth_router(auth: AuthComponents) -> APIRouter:
    """Create the /auth router bound to the provided AuthComponents."""
    router = APIRouter(prefix="/auth", tags=["auth"])

    @router.get("/csrf", response_model=CsrfTokenResponse)
    async def get_csrf_token(
        request: Request,
        response: Response,
        settings: Settings = Depends(get_app_settings),
    ) -> CsrfTokenResponse:
        """Issue a CSRF token bound to an HttpOnly cookie."""
        token = issue_csrf_token(request, response, settings)
        return CsrfTokenResponse(token=token)

    @router.post("/login", response_model=UserRead)
    async def login(
        payload: LoginRequest,
        request: Request,
        settings: Settings = Depends(get_app_settings),
        user_manager: UserManager = Depends(get_user_manager),
        strategy: HashedDatabaseSessionStrategy = Depends(get_session_strategy),
        throttle: LoginThrottle = Depends(_get_login_throttle),
    ) -> JSONResponse:
        """Authenticate with email/password, set session cookie, and rotate CSRF cookie."""
        normalized_email = normalize_email(str(payload.email))
        client_ip = extract_client_ip(request, settings)

        retry_after = throttle.check(client_ip, normalized_email)
        if retry_after is not None:
            logger.warning(
                "login_throttled",
                client_ip=client_ip,
                email_masked=_mask_email(normalized_email),
                retry_after_seconds=retry_after,
            )
            raise AppError(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                code="rate_limited",
                message="Too many sign-in attempts. Wait a moment and try again.",
                headers={"Retry-After": str(retry_after)},
            )

        credentials = OAuth2PasswordRequestForm(
            username=normalized_email,
            password=payload.password,
        )
        user = await user_manager.authenticate(credentials)
        if user is None or not user.is_active:
            throttle.record_failure(client_ip, normalized_email)
            logger.warning(
                "login_failed",
                client_ip=client_ip,
                email_masked=_mask_email(normalized_email),
                reason="inactive" if user is not None else "invalid_credentials",
            )
            raise AppError(
                status_code=status.HTTP_401_UNAUTHORIZED,
                code="invalid_credentials",
                message="Invalid email or password.",
            )

        throttle.reset(client_ip, normalized_email)
        raw_token = await strategy.write_token(user)
        account = UserRead.model_validate(user).model_dump(mode="json")
        response = JSONResponse(status_code=status.HTTP_200_OK, content=account)
        auth.transport.apply_login_cookie(response, raw_token)
        rotate_csrf_cookie(response, settings)

        session_id = getattr(request.state, "current_session_id", None)
        logger.info(
            "login_succeeded",
            user_id=str(user.id),
            session_id=str(session_id) if session_id else None,
        )
        return response

    @router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
    async def logout(
        request: Request,
        settings: Settings = Depends(get_app_settings),
        user_and_token: tuple[User, str] = Depends(auth.current_user_and_token),
        strategy: HashedDatabaseSessionStrategy = Depends(get_session_strategy),
    ) -> Response:
        """Revoke the current session and clear session and CSRF cookies."""
        user, token = user_and_token
        session_id = getattr(request.state, "current_session_id", None)
        await strategy.destroy_token(token, user)
        response = Response(status_code=status.HTTP_204_NO_CONTENT)
        auth.transport.apply_logout_cookie(response)
        clear_csrf_cookie(response, settings)
        logger.info(
            "logout_succeeded",
            user_id=str(user.id),
            session_id=str(session_id) if session_id else None,
        )
        return response

    @router.post("/logout-all", status_code=status.HTTP_204_NO_CONTENT)
    async def logout_all(
        settings: Settings = Depends(get_app_settings),
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> Response:
        """Revoke all active sessions for the signed-in account."""
        revoked_count = await revoke_all_user_sessions(db, user_id=user.id)
        response = Response(status_code=status.HTTP_204_NO_CONTENT)
        auth.transport.apply_logout_cookie(response)
        clear_csrf_cookie(response, settings)
        logger.info(
            "logout_all_succeeded",
            user_id=str(user.id),
            revoked_sessions=revoked_count,
        )
        return response

    return router
