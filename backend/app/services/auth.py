"""FastAPI Users authentication, hashed database sessions, and account helpers."""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import secrets
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import Depends, Request, Response, status
from fastapi_users import BaseUserManager, FastAPIUsers, InvalidPasswordException, UUIDIDMixin
from fastapi_users.authentication import AuthenticationBackend, CookieTransport
from fastapi_users.authentication.strategy import Strategy
from fastapi_users.exceptions import UserNotExists
from fastapi_users_db_sqlalchemy import SQLAlchemyUserDatabase
from sqlalchemy import delete, select, tuple_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import joinedload

from app.core.config import Settings
from app.core.csrf import get_app_settings
from app.core.errors import AppError
from app.core.logging import get_logger
from app.db.session import get_async_db
from app.models.identity import AuthSession, User
from app.schemas.identity import SessionListResponse, SessionRead

logger = get_logger(__name__)

MAX_USER_AGENT_LENGTH = 512
SESSION_ACTIVITY_UPDATE_INTERVAL = timedelta(minutes=5)


def normalize_email(email: str) -> str:
    """Normalize account emails consistently."""
    return email.strip().lower()


def hash_session_token(raw_token: str) -> str:
    """Return the SHA-256 hex digest of an opaque session token."""
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def _sanitize_user_agent(raw_user_agent: str | None) -> str | None:
    if raw_user_agent is None:
        return None
    cleaned = " ".join(raw_user_agent.split()).strip()
    if not cleaned:
        return None
    return cleaned[:MAX_USER_AGENT_LENGTH]


class DogearCookieTransport(CookieTransport):
    """CookieTransport supporting custom JSON/204 responses on login and logout."""

    def apply_login_cookie(self, response: Response, token: str) -> Response:
        """Attach the HttpOnly SameSite=Lax session cookie to a response."""
        return self._set_login_cookie(response, token)

    def apply_logout_cookie(self, response: Response) -> Response:
        """Expire the session cookie on a response."""
        return self._set_logout_cookie(response)


class UserManager(UUIDIDMixin, BaseUserManager[User, uuid.UUID]):
    """FastAPI Users manager enforcing Dogear password policy."""

    def __init__(
        self,
        user_db: SQLAlchemyUserDatabase[User, uuid.UUID],
        settings: Settings,
    ) -> None:
        super().__init__(user_db)
        assert settings.secret_key is not None
        self.reset_password_token_secret = settings.secret_key
        self.verification_token_secret = settings.secret_key
        self._password_min_length = settings.password_min_length

    async def validate_password(self, password: str, user: Any) -> None:
        """Enforce the 15-character minimum password policy."""
        if len(password) < self._password_min_length:
            raise InvalidPasswordException(
                reason=f"Password must be at least {self._password_min_length} characters."
            )
        if len(password) > 512:
            raise InvalidPasswordException(reason="Password must be at most 512 characters.")


class HashedDatabaseSessionStrategy(Strategy[User, uuid.UUID]):
    """Database session strategy storing SHA-256 token hashes with idle/absolute expiry."""

    def __init__(
        self,
        *,
        db: AsyncSession,
        request: Request,
        settings: Settings,
    ) -> None:
        self.db = db
        self.request = request
        self.settings = settings

    async def read_token(
        self,
        token: str | None,
        user_manager: BaseUserManager[User, uuid.UUID],
    ) -> User | None:
        """Validate session token hash, idle/absolute expiry, and update last_active_at."""
        if not token:
            return None

        token_hash = hash_session_token(token)
        result = await self.db.execute(
            select(AuthSession)
            .options(joinedload(AuthSession.user))
            .where(AuthSession.token_hash == token_hash)
        )
        session = result.scalar_one_or_none()
        if session is None:
            return None

        now = datetime.now(UTC)
        idle_deadline = session.last_active_at + timedelta(days=self.settings.session_idle_days)
        if now >= session.expires_at or now >= idle_deadline:
            reason = "absolute" if now >= session.expires_at else "idle"
            await self.db.delete(session)
            await self.db.commit()
            logger.info("session_expired", session_id=str(session.id), reason=reason)
            return None

        user = session.__dict__.get("user")
        if not isinstance(user, User):
            try:
                user = await user_manager.get(session.user_id)
            except UserNotExists:
                return None

        if not user.is_active:
            return None

        if now - session.last_active_at >= SESSION_ACTIVITY_UPDATE_INTERVAL:
            session.last_active_at = now
            await self.db.commit()
        self.request.state.current_session_id = session.id
        return user

    async def write_token(self, user: User) -> str:
        """Create a new auth_sessions row and return the raw opaque cookie token."""
        raw_token = secrets.token_urlsafe(32)
        token_hash = hash_session_token(raw_token)
        now = datetime.now(UTC)
        expires_at = now + timedelta(days=self.settings.session_absolute_days)
        user_agent = _sanitize_user_agent(self.request.headers.get("user-agent"))

        session = AuthSession(
            id=uuid.uuid4(),
            user_id=user.id,
            token_hash=token_hash,
            user_agent=user_agent,
            created_at=now,
            last_active_at=now,
            expires_at=expires_at,
        )
        self.db.add(session)
        await self.db.commit()
        self.request.state.current_session_id = session.id
        return raw_token

    async def destroy_token(self, token: str, user: User) -> None:
        """Revoke the session matching the raw token."""
        token_hash = hash_session_token(token)
        await self.db.execute(
            delete(AuthSession).where(
                AuthSession.token_hash == token_hash,
                AuthSession.user_id == user.id,
            )
        )
        await self.db.commit()


async def get_user_db(
    session: AsyncSession = Depends(get_async_db),
) -> AsyncIterator[SQLAlchemyUserDatabase[User, uuid.UUID]]:
    """Yield FastAPI Users SQLAlchemy user database adapter."""
    yield SQLAlchemyUserDatabase(session, User)


async def get_user_manager(
    user_db: SQLAlchemyUserDatabase[User, uuid.UUID] = Depends(get_user_db),
    settings: Settings = Depends(get_app_settings),
) -> AsyncIterator[UserManager]:
    """Yield Dogear UserManager instance."""
    yield UserManager(user_db, settings)


async def get_session_strategy(
    request: Request,
    db: AsyncSession = Depends(get_async_db),
    settings: Settings = Depends(get_app_settings),
) -> HashedDatabaseSessionStrategy:
    """Build the hashed database session strategy for the current request."""
    return HashedDatabaseSessionStrategy(db=db, request=request, settings=settings)


class AuthComponents:
    """Container binding CookieTransport, AuthenticationBackend, and FastAPIUsers to Settings."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.transport = DogearCookieTransport(
            cookie_name=settings.session_cookie_name,
            cookie_max_age=settings.session_absolute_days * 86400,
            cookie_path="/",
            cookie_secure=settings.cookie_secure,
            cookie_httponly=True,
            cookie_samesite="lax",
        )
        self.backend: AuthenticationBackend[User, uuid.UUID] = AuthenticationBackend(
            name="cookie_db",
            transport=self.transport,
            get_strategy=get_session_strategy,
        )
        self.fastapi_users: FastAPIUsers[User, uuid.UUID] = FastAPIUsers(
            get_user_manager,
            [self.backend],
        )
        self.current_active_user = self.fastapi_users.current_user(active=True)
        self.current_user_and_token = self.fastapi_users.authenticator.current_user_token(
            active=True
        )


def _encode_session_cursor(created_at: datetime, session_id: uuid.UUID) -> str:
    payload = json.dumps({"c": created_at.isoformat(), "i": str(session_id)}).encode("utf-8")
    return base64.urlsafe_b64encode(payload).decode("ascii")


def _decode_session_cursor(cursor: str) -> tuple[datetime, uuid.UUID]:
    try:
        raw = base64.urlsafe_b64decode(cursor.encode("ascii"))
        data = json.loads(raw.decode("utf-8"))
        created_at = datetime.fromisoformat(data["c"])
        if created_at.tzinfo is None:
            created_at = created_at.replace(tzinfo=UTC)
        session_id = uuid.UUID(data["i"])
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
    return created_at, session_id


async def list_active_sessions(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    current_session_id: uuid.UUID | None,
    settings: Settings,
    cursor: str | None,
    limit: int,
) -> SessionListResponse:
    """List active, non-expired sessions for the owner with cursor pagination."""
    now = datetime.now(UTC)
    idle_cutoff = now - timedelta(days=settings.session_idle_days)

    stmt = (
        select(AuthSession)
        .where(
            AuthSession.user_id == user_id,
            AuthSession.expires_at > now,
            AuthSession.last_active_at > idle_cutoff,
        )
        .order_by(AuthSession.created_at.desc(), AuthSession.id.desc())
    )

    if cursor is not None:
        cursor_created_at, cursor_id = _decode_session_cursor(cursor)
        stmt = stmt.where(
            tuple_(AuthSession.created_at, AuthSession.id) < (cursor_created_at, cursor_id)
        )

    stmt = stmt.limit(limit + 1)
    rows = list((await db.execute(stmt)).scalars().all())
    has_more = len(rows) > limit
    page_rows = rows[:limit]

    items = [
        SessionRead(
            id=row.id,
            user_agent=row.user_agent,
            created_at=row.created_at,
            last_active_at=row.last_active_at,
            expires_at=row.expires_at,
            idle_expires_at=min(
                row.expires_at,
                row.last_active_at + timedelta(days=settings.session_idle_days),
            ),
            current=(row.id == current_session_id),
        )
        for row in page_rows
    ]
    next_cursor = (
        _encode_session_cursor(page_rows[-1].created_at, page_rows[-1].id) if has_more else None
    )
    return SessionListResponse(items=items, next_cursor=next_cursor)


async def revoke_all_user_sessions(db: AsyncSession, *, user_id: uuid.UUID) -> int:
    """Delete all auth_sessions rows for the user and return deleted count."""
    result = await db.execute(
        delete(AuthSession).where(AuthSession.user_id == user_id).returning(AuthSession.id)
    )
    deleted_ids = result.scalars().all()
    await db.commit()
    return len(deleted_ids)


async def revoke_user_session(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    session_id: uuid.UUID,
) -> bool:
    """Delete a single owned session row; return False if missing or foreign."""
    result = await db.execute(
        delete(AuthSession)
        .where(AuthSession.id == session_id, AuthSession.user_id == user_id)
        .returning(AuthSession.id)
    )
    deleted = result.scalar_one_or_none()
    await db.commit()
    return deleted is not None
