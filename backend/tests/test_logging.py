"""Tests for structured JSON logging, redaction, and request correlation."""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.core.logging import sanitize_value
from app.main import create_app


def test_sanitize_value_redacts_credentials_and_sensitive_keys() -> None:
    """Redact DSN passwords, credentials, document text, and search queries."""
    payload = {
        "database_url": "postgresql+psycopg://dogear:supersecret@db:5432/dogear",
        "nested": {
            "password": "my-long-password-123",
            "token": "abc.def.ghi",
            "selected_text": "Confidential passage",
            "comment": "Private annotation",
            "search_term": "sensitive term",
            "query": "another term",
            "safe": "visible",
        },
        "message": "connect failed for postgresql+psycopg://alice:hunter2@localhost:5432/app",
    }

    sanitized = sanitize_value(payload)
    assert sanitized["database_url"] == "[REDACTED]"
    assert sanitized["nested"]["password"] == "[REDACTED]"
    assert sanitized["nested"]["token"] == "[REDACTED]"
    assert sanitized["nested"]["selected_text"] == "[REDACTED]"
    assert sanitized["nested"]["comment"] == "[REDACTED]"
    assert sanitized["nested"]["search_term"] == "[REDACTED]"
    assert sanitized["nested"]["query"] == "[REDACTED]"
    assert sanitized["nested"]["safe"] == "visible"
    assert "hunter2" not in sanitized["message"]
    assert "***:***@" in sanitized["message"]


def test_request_middleware_emits_structured_json_and_request_id(
    capsys: pytest.CaptureFixture[str],
    make_settings: Callable[..., Settings],
) -> None:
    """Emit JSON access logs with request_id and omit raw query strings."""
    app = create_app(make_settings())
    with TestClient(app) as client:
        capsys.readouterr()
        response = client.get(
            "/health/live?query=secret_term",
            headers={"X-Request-ID": "req-test-123"},
        )

    assert response.status_code == 200
    assert response.headers["x-request-id"] == "req-test-123"

    captured = capsys.readouterr().out.strip().splitlines()
    records: list[dict[str, Any]] = [json.loads(line) for line in captured if line.strip()]
    http_logs = [entry for entry in records if entry.get("event") == "http_request"]
    assert len(http_logs) == 1
    entry = http_logs[0]
    assert entry["request_id"] == "req-test-123"
    assert entry["method"] == "GET"
    assert entry["path"] == "/health/live"
    assert entry["status_code"] == 200
    assert isinstance(entry["duration_ms"], float)
    app_logs = [entry for entry in records if str(entry.get("logger", "")).startswith("app.")]
    assert "secret_term" not in json.dumps(app_logs)


def test_request_middleware_generates_request_id_when_missing_or_invalid(
    make_settings: Callable[..., Settings],
) -> None:
    """Generate a valid request ID if none or an invalid header was provided."""
    app = create_app(make_settings())
    with TestClient(app) as client:
        response = client.get("/health/live", headers={"X-Request-ID": "bad header!"})

    assert response.status_code == 200
    generated = response.headers["x-request-id"]
    assert generated != "bad header!"
    assert len(generated) == 32


def test_unmatched_paths_are_not_recorded(
    capsys: pytest.CaptureFixture[str],
    make_settings: Callable[..., Settings],
) -> None:
    with TestClient(create_app(make_settings())) as client:
        capsys.readouterr()
        assert client.get("/api/v1/private-book-title").status_code == 404
        assert "private-book-title" not in client.get("/metrics").text
        output = capsys.readouterr().out
        assert "private-book-title" not in output
        assert "/unmatched" in output
