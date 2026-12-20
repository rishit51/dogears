"""Tests for /health/live and /health/ready endpoints and check helpers."""

from __future__ import annotations

import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.exc import OperationalError

from app.core.config import Settings
from app.main import create_app
from app.services import health as health_service


class _FakeResult:
    def __init__(self, value: Any) -> None:
        self._value = value

    def scalar_one_or_none(self) -> Any:
        return self._value


class _FakeConnection:
    def __init__(
        self,
        *,
        ext_version: str | None = "0.15.0",
        available_version: str | None = "0.15.0",
        fail_db: bool = False,
    ) -> None:
        self._ext_version = ext_version
        self._available_version = available_version
        self._fail_db = fail_db

    def __enter__(self) -> _FakeConnection:
        return self

    def __exit__(self, *_args: object) -> None:
        return None

    def execute(self, statement: Any) -> _FakeResult:
        sql = str(statement)
        if self._fail_db:
            raise OperationalError(sql, None, Exception("connection refused"))
        if "SELECT 1" in sql:
            return _FakeResult(1)
        if "FROM pg_extension" in sql:
            return _FakeResult(self._ext_version)
        if "FROM pg_available_extensions" in sql:
            return _FakeResult(self._available_version)
        raise AssertionError(f"Unexpected SQL: {sql}")


class _FakeEngine:
    def __init__(self, conn: _FakeConnection) -> None:
        self._conn = conn

    def connect(self) -> _FakeConnection:
        return self._conn


def test_liveness_succeeds_even_during_db_and_storage_outages(
    tmp_path: Path,
    make_settings: Callable[..., Settings],
) -> None:
    """/health/live must return 200 even when storage is missing and DB is down."""
    missing_dir = tmp_path / "does-not-exist"
    settings = make_settings(storage_root=missing_dir)
    # Remove the directory created by fixture to simulate outage.
    missing_dir.rmdir()
    app = create_app(settings)

    with TestClient(app) as client:
        live_resp = client.get("/health/live")
        ready_resp = client.get("/health/ready")

    assert live_resp.status_code == 200
    assert live_resp.json() == {"status": "ok"}
    assert ready_resp.status_code == 503
    body = ready_resp.json()
    assert body["status"] == "not_ready"
    assert body["checks"]["database"]["status"] == "error"
    assert body["checks"]["paradedb"]["status"] == "error"
    assert body["checks"]["storage"]["status"] == "error"


def test_readiness_succeeds_when_db_paradedb_and_storage_are_healthy(
    monkeypatch: pytest.MonkeyPatch,
    make_settings: Callable[..., Settings],
) -> None:
    """/health/ready returns 200 when DB, pg_search, and storage pass."""
    settings = make_settings()
    app = create_app(settings)
    fake_engine = _FakeEngine(_FakeConnection(ext_version="0.15.2"))

    with TestClient(app) as client:
        monkeypatch.setattr(app.state, "engine", fake_engine)
        response = client.get("/health/ready")

    assert response.status_code == 200
    assert response.json() == {
        "status": "ready",
        "checks": {
            "database": {"status": "ok"},
            "paradedb": {"status": "ok", "version": "0.15.2"},
            "storage": {"status": "ok"},
        },
    }
    # Ensure healthcheck probe file was cleaned up.
    assert list(settings.storage_root.iterdir()) == []


def test_readiness_fails_when_paradedb_extension_is_missing(
    monkeypatch: pytest.MonkeyPatch,
    make_settings: Callable[..., Settings],
) -> None:
    """/health/ready returns 503 if PostgreSQL is reachable without pg_search."""
    settings = make_settings()
    app = create_app(settings)
    fake_engine = _FakeEngine(_FakeConnection(ext_version=None, available_version=None))

    with TestClient(app) as client:
        monkeypatch.setattr(app.state, "engine", fake_engine)
        response = client.get("/health/ready")

    assert response.status_code == 503
    body = response.json()
    assert body["status"] == "not_ready"
    assert body["checks"]["database"]["status"] == "ok"
    assert body["checks"]["paradedb"] == {
        "status": "error",
        "detail": "paradedb_extension_unavailable",
    }
    assert body["checks"]["storage"]["status"] == "ok"


def test_readiness_fails_when_paradedb_extension_not_yet_installed(
    monkeypatch: pytest.MonkeyPatch,
    make_settings: Callable[..., Settings],
) -> None:
    """/health/ready returns 503 if pg_search is available but not installed."""
    settings = make_settings()
    app = create_app(settings)
    fake_engine = _FakeEngine(_FakeConnection(ext_version=None, available_version="0.15.2"))

    with TestClient(app) as client:
        monkeypatch.setattr(app.state, "engine", fake_engine)
        response = client.get("/health/ready")

    assert response.status_code == 503
    assert response.json()["checks"]["paradedb"] == {
        "status": "error",
        "detail": "paradedb_extension_not_installed",
    }


def test_storage_check_fails_when_root_is_file_or_unwritable(tmp_path: Path) -> None:
    """Storage check detects non-directory paths and write failures."""
    file_path = tmp_path / "not-a-dir"
    file_path.write_text("x", encoding="utf-8")
    result_file = health_service.check_storage(file_path)
    assert result_file.status == "error"
    assert result_file.detail == "storage_root_not_directory"

    missing_dir = tmp_path / "missing"
    result_missing = health_service.check_storage(missing_dir)
    assert result_missing.status == "error"
    assert result_missing.detail == "storage_root_missing"


def test_storage_check_handles_os_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Storage check reports storage_unavailable on OS write errors."""
    storage_dir = tmp_path / "ro"
    storage_dir.mkdir()

    def _fail_mkstemp(**_kwargs: object) -> tuple[int, str]:
        raise PermissionError("read-only filesystem")

    monkeypatch.setattr(tempfile, "mkstemp", _fail_mkstemp)
    result = health_service.check_storage(storage_dir)
    assert result.status == "error"
    assert result.detail == "storage_unavailable"
