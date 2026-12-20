"""Unit tests for FastAPI Users password policy and hashed session expiry."""

from __future__ import annotations

import uuid
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fastapi import Request
from fastapi_users import InvalidPasswordException

from app.core.config import Settings
from app.models.identity import AuthSession, User
from app.services.auth import (
    HashedDatabaseSessionStrategy,
    UserManager,
    hash_session_token,
)


class _FakeScalarResult:
    def __init__(self, row: AuthSession | None) -> None:
        self._row = row

    def scalar_one_or_none(self) -> AuthSession | None:
        return self._row


class _FakeAsyncSession:
    def __init__(self) -> None:
        self.sessions: dict[uuid.UUID, AuthSession] = {}
        self.deleted: list[AuthSession] = []
        self.committed = 0

    def add(self, obj: AuthSession) -> None:
        self.sessions[obj.id] = obj

    async def delete(self, obj: AuthSession) -> None:
        self.deleted.append(obj)
        self.sessions.pop(obj.id, None)

    async def commit(self) -> None:
        self.committed += 1

    async def execute(self, statement: Any) -> _FakeScalarResult:
        params = statement.compile().params
        token_hash = next(iter(params.values()))
        for session in self.sessions.values():
            if session.token_hash == token_hash:
                return _FakeScalarResult(session)
        return _FakeScalarResult(None)


class _FakeUserManager:
    def __init__(self, user: User | None) -> None:
        self._user = user

    async def get(self, user_id: uuid.UUID) -> User:
        if self._user is not None and self._user.id == user_id:
            return self._user
        raise LookupError("not found")


def _make_request(user_agent: str = "DogearTest/1.0") -> Request:
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/v1/auth/login",
        "headers": [(b"user-agent", user_agent.encode("ascii"))],
    }
    return Request(scope)


def _make_user(*, is_active: bool = True) -> User:
    return User(
        id=uuid.uuid4(),
        email="reader@example.com",
        hashed_password="hash",
        display_name="Reader",
        is_active=is_active,
        analytics_enabled=True,
        is_superuser=False,
        is_verified=False,
    )


@pytest.mark.anyio
async def test_user_manager_enforces_15_char_password_minimum(
    make_settings: Callable[..., Settings],
) -> None:
    """UserManager rejects passwords shorter than 15 characters."""
    settings = make_settings()
    manager = UserManager(None, settings)  # type: ignore[arg-type]
    user = _make_user()

    with pytest.raises(InvalidPasswordException):
        await manager.validate_password("too-short-14ch", user)

    await manager.validate_password("exactly-15-char", user)


@pytest.mark.anyio
async def test_hashed_session_strategy_stores_only_hash_and_enforces_expiry(
    make_settings: Callable[..., Settings],
) -> None:
    """Sessions store only SHA-256 token_hash and expire after 30d idle or 90d absolute."""
    settings = make_settings()
    db = _FakeAsyncSession()
    user = _make_user()
    request = _make_request()
    strategy = HashedDatabaseSessionStrategy(
        db=db,  # type: ignore[arg-type]
        request=request,
        settings=settings,
    )

    raw_token = await strategy.write_token(user)
    assert len(db.sessions) == 1
    stored = next(iter(db.sessions.values()))
    assert stored.token_hash == hash_session_token(raw_token)
    assert stored.token_hash != raw_token
    assert stored.user_agent == "DogearTest/1.0"
    assert stored.expires_at - stored.created_at == timedelta(days=90)

    # Active session within update interval resolves without forcing a write commit.
    prev_active = stored.last_active_at
    commits_before = db.committed
    fake_um = _FakeUserManager(user)
    resolved = await strategy.read_token(raw_token, fake_um)  # type: ignore[arg-type]
    assert resolved is user
    assert stored.last_active_at == prev_active
    assert db.committed == commits_before

    # After 5 minutes idle, active session refreshes last_active_at and commits.
    stale_active = datetime.now(UTC) - timedelta(minutes=6)
    stored.last_active_at = stale_active
    resolved_after = await strategy.read_token(raw_token, fake_um)  # type: ignore[arg-type]
    assert resolved_after is user
    assert stored.last_active_at > stale_active
    assert db.committed == commits_before + 1

    # Idle expiry (>30 days since last_active_at) invalidates & deletes session.
    stored.last_active_at = datetime.now(UTC) - timedelta(days=30, minutes=1)
    assert await strategy.read_token(raw_token, fake_um) is None  # type: ignore[arg-type]
    assert stored in db.deleted
    assert len(db.sessions) == 0

    # Absolute expiry (>90 days since creation) invalidates even if recently active.
    raw_token_2 = await strategy.write_token(user)
    stored_2 = next(iter(db.sessions.values()))
    stored_2.last_active_at = datetime.now(UTC)
    stored_2.expires_at = datetime.now(UTC) - timedelta(seconds=1)
    assert await strategy.read_token(raw_token_2, fake_um) is None  # type: ignore[arg-type]
    assert len(db.sessions) == 0
