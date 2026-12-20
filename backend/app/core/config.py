"""Application settings loaded from environment variables."""

from __future__ import annotations

import secrets
from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

VALID_LOG_LEVELS = frozenset({"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"})


class Settings(BaseSettings):
    """Runtime configuration for the Dogear backend."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_name: str = "dogear-backend"
    environment: str = "development"
    debug: bool = False

    host: str = "0.0.0.0"
    port: int = 8000

    log_level: str = "INFO"
    log_json: bool = True
    metrics_enabled: bool = True

    database_url: str = "postgresql+psycopg://dogear:dogear@localhost:5432/dogear"
    database_connect_timeout: int = 2
    database_pool_pre_ping: bool = True

    storage_backend: Literal["local", "s3"] = "local"
    storage_root: Path = Path("/data")
    s3_endpoint_url: str | None = None
    s3_bucket: str | None = None
    s3_region: str = "us-east-1"
    s3_access_key_id: str | None = None
    s3_secret_access_key: str | None = None
    s3_use_path_style: bool = True
    s3_prefix: str = ""
    trash_retention_days: int = 30
    max_upload_bytes: int = 125 * 1024 * 1024
    max_cover_upload_bytes: int = 10 * 1024 * 1024
    upload_staging_ttl_minutes: int = 15
    activity_abandon_seconds: int = 900

    # Identity, session, cookie, and CSRF settings
    secret_key: str | None = None
    secret_key_ephemeral: bool = Field(default=False, exclude=True)

    cookie_secure: bool = True
    session_cookie_name: str = "dogear_session"
    csrf_cookie_name: str = "dogear_csrf"
    session_idle_days: int = 30
    session_absolute_days: int = 90
    password_min_length: int = 15

    login_rate_limit_max_attempts: int = 5
    login_rate_limit_ip_max_attempts: int = 20
    login_rate_limit_window_seconds: int = 60
    login_lockout_seconds: int = 60

    trust_proxy_headers: bool = True
    allowed_origins: list[str] = Field(default_factory=list)

    @field_validator("database_url")
    @classmethod
    def validate_database_url(cls, value: str) -> str:
        """Require the psycopg3 PostgreSQL SQLAlchemy dialect."""
        if not value.startswith("postgresql+psycopg://"):
            raise ValueError("DATABASE_URL must use the postgresql+psycopg:// scheme")
        return value

    @field_validator("database_connect_timeout")
    @classmethod
    def validate_connect_timeout(cls, value: int) -> int:
        """Require a positive connect timeout in seconds."""
        if value < 1:
            raise ValueError("DATABASE_CONNECT_TIMEOUT must be >= 1")
        return value

    @field_validator("log_level")
    @classmethod
    def validate_log_level(cls, value: str) -> str:
        """Normalize and validate the logging level."""
        normalized = value.strip().upper()
        if normalized not in VALID_LOG_LEVELS:
            raise ValueError(f"LOG_LEVEL must be one of {sorted(VALID_LOG_LEVELS)}")
        return normalized

    @field_validator("password_min_length")
    @classmethod
    def validate_password_min_length(cls, value: int) -> int:
        """Enforce at least the Phase 1 15-character minimum password length."""
        if value < 15:
            raise ValueError("PASSWORD_MIN_LENGTH must be >= 15")
        return value

    @field_validator("session_idle_days", "session_absolute_days", "trash_retention_days")
    @classmethod
    def validate_positive_days(cls, value: int) -> int:
        """Require positive day counts."""
        if value < 1:
            raise ValueError("Day count settings must be >= 1")
        return value

    @field_validator("activity_abandon_seconds")
    @classmethod
    def validate_activity_abandon_seconds(cls, value: int) -> int:
        """Require at least 60 seconds before abandoning an idle open reading session."""
        if value < 60:
            raise ValueError("ACTIVITY_ABANDON_SECONDS must be >= 60")
        return value

    @model_validator(mode="after")
    def validate_security_and_storage_settings(self) -> Settings:
        """Enforce security and storage configuration invariants."""
        is_prod = self.environment.strip().lower() == "production"
        if is_prod and not self.cookie_secure:
            raise ValueError("COOKIE_SECURE cannot be false when ENVIRONMENT=production")
        if self.session_idle_days > self.session_absolute_days:
            raise ValueError("SESSION_IDLE_DAYS cannot exceed SESSION_ABSOLUTE_DAYS")
        if not self.secret_key:
            if is_prod:
                raise ValueError("SECRET_KEY must be set when ENVIRONMENT=production")
            self.secret_key = secrets.token_urlsafe(32)
            self.secret_key_ephemeral = True
        elif len(self.secret_key) < 32:
            raise ValueError("SECRET_KEY must be at least 32 characters")

        if self.storage_backend == "s3":
            if not self.s3_bucket or not self.s3_bucket.strip():
                raise ValueError("S3_BUCKET must be set when STORAGE_BACKEND=s3")
            has_key = bool(self.s3_access_key_id)
            has_secret = bool(self.s3_secret_access_key)
            if has_key != has_secret:
                raise ValueError(
                    "S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be provided together"
                )
        return self


@lru_cache
def get_settings() -> Settings:
    """Return cached application settings."""
    return Settings()
