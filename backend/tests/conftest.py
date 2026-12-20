"""Shared pytest fixtures for backend foundation tests."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

import pytest

from app.core.config import Settings, get_settings


@pytest.fixture(autouse=True)
def clear_settings_cache() -> None:
    """Reset cached Settings between tests."""
    get_settings.cache_clear()


@pytest.fixture
def make_settings(tmp_path: Path) -> Callable[..., Settings]:
    """Build isolated Settings pointing to a temporary storage directory."""

    def _factory(**overrides: object) -> Settings:
        storage_root = overrides.pop("storage_root", tmp_path / "storage")
        if isinstance(storage_root, Path) and not storage_root.exists():
            storage_root.mkdir(parents=True, exist_ok=True)
        defaults: dict[str, object] = {
            "database_url": "postgresql+psycopg://dogear:dogear@127.0.0.1:59999/dogear",
            "database_connect_timeout": 1,
            "storage_root": storage_root,
            "log_level": "INFO",
            "log_json": True,
        }
        defaults.update(overrides)
        return Settings(**defaults)  # type: ignore[arg-type]

    return _factory
