"""Tests for application configuration defaults and validation."""

from __future__ import annotations

from pathlib import Path

import pytest
from pydantic import ValidationError

from app.core.config import Settings


def test_default_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    """Verify default settings for DATABASE_URL, STORAGE_ROOT, port, and cookies."""
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("STORAGE_ROOT", raising=False)
    monkeypatch.delenv("PORT", raising=False)
    monkeypatch.delenv("COOKIE_SECURE", raising=False)
    monkeypatch.delenv("ENVIRONMENT", raising=False)
    monkeypatch.delenv("SECRET_KEY", raising=False)

    settings = Settings(_env_file=None)  # type: ignore[call-arg]
    assert settings.database_url.startswith("postgresql+psycopg://")
    assert settings.storage_root == Path("/data")
    assert settings.port == 8000
    assert settings.log_level == "INFO"
    assert settings.log_json is True
    assert settings.cookie_secure is True
    assert settings.password_min_length == 15
    assert settings.session_idle_days == 30
    assert settings.session_absolute_days == 90
    assert settings.secret_key_ephemeral is True
    assert settings.secret_key is not None and len(settings.secret_key) >= 32


def test_rejects_non_psycopg_database_url() -> None:
    """Reject DATABASE_URL schemes other than postgresql+psycopg://."""
    with pytest.raises(ValidationError, match="postgresql\\+psycopg://"):
        Settings(
            _env_file=None,  # type: ignore[call-arg]
            database_url="postgresql://user:pass@localhost:5432/dogear",
        )


def test_normalizes_and_validates_log_level() -> None:
    """Normalize log level casing and reject unknown levels."""
    settings = Settings(_env_file=None, log_level="debug")  # type: ignore[call-arg]
    assert settings.log_level == "DEBUG"

    with pytest.raises(ValidationError, match="LOG_LEVEL"):
        Settings(_env_file=None, log_level="TRACE")  # type: ignore[call-arg]


def test_rejects_non_positive_connect_timeout() -> None:
    """Reject connect timeouts below 1 second."""
    with pytest.raises(ValidationError, match="DATABASE_CONNECT_TIMEOUT"):
        Settings(_env_file=None, database_connect_timeout=0)  # type: ignore[call-arg]


def test_cookie_secure_and_secret_key_production_guards() -> None:
    """Allow HTTP loopback cookie_secure=False in dev, but enforce security in production."""
    dev_settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        environment="development",
        cookie_secure=False,
    )
    assert dev_settings.cookie_secure is False

    with pytest.raises(ValidationError, match="COOKIE_SECURE"):
        Settings(
            _env_file=None,  # type: ignore[call-arg]
            environment="production",
            cookie_secure=False,
            secret_key="a" * 32,
        )

    with pytest.raises(ValidationError, match="SECRET_KEY"):
        Settings(
            _env_file=None,  # type: ignore[call-arg]
            environment="production",
            cookie_secure=True,
        )

    prod_settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        environment="production",
        cookie_secure=True,
        secret_key="b" * 32,
    )
    assert prod_settings.secret_key_ephemeral is False


def test_password_min_length_and_session_lifetime_guards() -> None:
    """Enforce >= 15 password min length and idle <= absolute session days."""
    with pytest.raises(ValidationError, match="PASSWORD_MIN_LENGTH"):
        Settings(_env_file=None, password_min_length=14)  # type: ignore[call-arg]

    with pytest.raises(ValidationError, match="SESSION_IDLE_DAYS"):
        Settings(
            _env_file=None,  # type: ignore[call-arg]
            session_idle_days=91,
            session_absolute_days=90,
        )
