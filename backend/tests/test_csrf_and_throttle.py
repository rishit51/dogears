"""Tests for CSRF token binding, same-origin validation, and login throttling."""

from __future__ import annotations

from collections.abc import Callable

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.core.throttle import LoginThrottle
from app.main import create_app
from app.services.auth import get_user_manager


class _NullUserManager:
    async def authenticate(self, _credentials: object) -> None:
        return None


def test_csrf_endpoint_issues_cookie_and_token(
    make_settings: Callable[..., Settings],
) -> None:
    """GET /api/v1/auth/csrf binds token to an HttpOnly SameSite=Lax cookie."""
    secure_app = create_app(make_settings(cookie_secure=True))
    with TestClient(secure_app) as client:
        resp = client.get("/api/v1/auth/csrf")

    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "private, no-store"
    token = resp.json()["token"]
    assert "." in token
    set_cookie = resp.headers.get("set-cookie", "")
    assert "dogear_csrf=" in set_cookie
    assert "HttpOnly" in set_cookie
    assert "SameSite=lax" in set_cookie
    assert "Secure" in set_cookie

    loopback_app = create_app(make_settings(cookie_secure=False))
    with TestClient(loopback_app) as client:
        loop_resp = client.get("/api/v1/auth/csrf")

    assert loop_resp.status_code == 200
    loop_cookie = loop_resp.headers.get("set-cookie", "")
    assert "dogear_csrf=" in loop_cookie
    assert "HttpOnly" in loop_cookie
    assert "Secure" not in loop_cookie


def test_unsafe_login_requires_same_origin_and_csrf_token(
    make_settings: Callable[..., Settings],
) -> None:
    """POST /api/v1/auth/login rejects missing/invalid Origin or X-CSRF-Token with 403."""
    app = create_app(make_settings(cookie_secure=False))
    payload = {"email": "reader@example.com", "password": "a-very-long-password-123"}

    with TestClient(app) as client:
        csrf_resp = client.get("/api/v1/auth/csrf")
        token = csrf_resp.json()["token"]

        # 1. Missing Origin and Referer -> 403
        missing_origin = client.post(
            "/api/v1/auth/login",
            json=payload,
            headers={"X-CSRF-Token": token},
        )
        assert missing_origin.status_code == 403
        assert missing_origin.json()["error"]["code"] == "csrf_origin_missing"
        assert missing_origin.json()["error"]["request_id"]
        assert missing_origin.headers.get("cache-control") == "private, no-store"

        # 2. Cross-origin Origin -> 403
        cross_origin = client.post(
            "/api/v1/auth/login",
            json=payload,
            headers={"Origin": "https://evil.example", "X-CSRF-Token": token},
        )
        assert cross_origin.status_code == 403
        assert cross_origin.json()["error"]["code"] == "csrf_origin_mismatch"

        # 3. Null Origin -> 403
        null_origin = client.post(
            "/api/v1/auth/login",
            json=payload,
            headers={"Origin": "null", "X-CSRF-Token": token},
        )
        assert null_origin.status_code == 403
        assert null_origin.json()["error"]["code"] == "csrf_origin_invalid"

        # 4. Valid Origin, missing X-CSRF-Token -> 403
        missing_csrf = client.post(
            "/api/v1/auth/login",
            json=payload,
            headers={"Origin": "http://testserver"},
        )
        assert missing_csrf.status_code == 403
        assert missing_csrf.json()["error"]["code"] == "csrf_invalid"

        # 5. Valid Origin, tampered X-CSRF-Token -> 403
        bad_csrf = client.post(
            "/api/v1/auth/login",
            json=payload,
            headers={"Origin": "http://testserver", "X-CSRF-Token": "forged.token"},
        )
        assert bad_csrf.status_code == 403
        assert bad_csrf.json()["error"]["code"] == "csrf_invalid"


def test_login_accepts_forwarded_origin_from_trusted_proxy(
    make_settings: Callable[..., Settings],
) -> None:
    """Allow Origin matching X-Forwarded-Proto/Host from trusted local proxy."""
    app = create_app(make_settings(cookie_secure=False, trust_proxy_headers=True))

    async def _dummy_um() -> _NullUserManager:
        return _NullUserManager()

    app.dependency_overrides[get_user_manager] = _dummy_um
    with TestClient(app) as client:
        token = client.get("/api/v1/auth/csrf").json()["token"]
        # Passes CSRF, fails at invalid credentials (401, not 403).
        resp = client.post(
            "/api/v1/auth/login",
            json={"email": "nobody@example.com", "password": "wrong-password-12345"},
            headers={
                "Origin": "http://127.0.0.1:8080",
                "X-Forwarded-Proto": "http",
                "X-Forwarded-Host": "127.0.0.1:8080",
                "X-CSRF-Token": token,
            },
        )

    assert resp.status_code == 401


def test_login_throttle_per_account_ip_and_expiry() -> None:
    """Lock out after max failed attempts, expire lockout, and reset on success."""
    now = 1000.0
    throttle = LoginThrottle(
        max_attempts=3,
        ip_max_attempts=6,
        window_seconds=60,
        lockout_seconds=30,
        clock=lambda: now,
    )

    assert throttle.check("127.0.0.1", "a@example.com") is None
    assert throttle.record_failure("127.0.0.1", "a@example.com") is None
    assert throttle.record_failure("127.0.0.1", "a@example.com") is None
    retry_after = throttle.record_failure("127.0.0.1", "a@example.com")
    assert retry_after == 30
    assert throttle.check("127.0.0.1", "a@example.com") == 30
    # Different account on same IP is not locked out yet.
    assert throttle.check("127.0.0.1", "b@example.com") is None

    # Advance past lockout duration and sliding window.
    now += 61.0
    assert throttle.check("127.0.0.1", "a@example.com") is None

    # Successful login resets per-account failure history.
    throttle.record_failure("127.0.0.1", "a@example.com")
    throttle.record_failure("127.0.0.1", "a@example.com")
    throttle.reset("127.0.0.1", "a@example.com")
    assert throttle.record_failure("127.0.0.1", "a@example.com") is None
