"""Shared integration fixtures requiring a fresh isolated dogear_test database."""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, text

from app.core.config import get_settings


def _get_test_database_url() -> str:
    url = os.environ.get("DOGEAR_TEST_DATABASE_URL", "")
    if not url.startswith("postgresql+psycopg://"):
        raise RuntimeError(
            "DOGEAR_TEST_DATABASE_URL must be set to an isolated postgresql+psycopg:// database"
        )
    return url


def _migrate_empty_test_database(database_url: str) -> None:
    engine = create_engine(database_url)
    try:
        with engine.begin() as conn:
            if conn.scalar(text("SELECT current_database()")) != "dogear_test":
                raise RuntimeError("Expected a disposable dogear_test database")
            if conn.scalar(text("SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")):
                raise RuntimeError("Integration tests require a fresh database")
    finally:
        engine.dispose()

    backend_root = Path(__file__).resolve().parent.parent
    cfg = Config(str(backend_root / "alembic.ini"))
    cfg.set_main_option("script_location", str(backend_root / "alembic"))

    prev_db_url = os.environ.get("DATABASE_URL")
    os.environ["DATABASE_URL"] = database_url
    get_settings.cache_clear()
    try:
        command.upgrade(cfg, "head")
        # Repeat run must be idempotent.
        command.upgrade(cfg, "head")
    finally:
        if prev_db_url is None:
            os.environ.pop("DATABASE_URL", None)
        else:
            os.environ["DATABASE_URL"] = prev_db_url
        get_settings.cache_clear()


@pytest.fixture(scope="session")
def migrated_test_db() -> str:
    """Verify dogear_test is fresh, run all Alembic migrations once, and return its URL."""
    database_url = _get_test_database_url()
    _migrate_empty_test_database(database_url)
    return database_url
