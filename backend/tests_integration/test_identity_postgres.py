"""End-to-end M2 identity integration tests against an isolated PostgreSQL/ParadeDB DB."""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select, update
from sqlalchemy.orm import sessionmaker

from app.cli import run_cli
from app.core.config import Settings
from app.main import create_app
from app.models.identity import AuthSession, User
from app.services.auth import hash_session_token


def _make_settings(database_url: str, storage_root: Path, **overrides: object) -> Settings:
    storage_root.mkdir(parents=True, exist_ok=True)
    params: dict[str, object] = {
        "_env_file": None,
        "database_url": database_url,
        "storage_root": storage_root,
        "cookie_secure": False,
        "secret_key": "integration-test-secret-key-at-least-32-chars",
        "login_rate_limit_max_attempts": 3,
        "login_rate_limit_ip_max_attempts": 50,
        "login_lockout_seconds": 30,
        "log_json": True,
    }
    params.update(overrides)
    return Settings(**params)  # type: ignore[arg-type]


def _login_client(
    client: TestClient,
    *,
    email: str,
    password: str,
    user_agent: str,
) -> tuple[dict[str, object], str]:
    csrf_resp = client.get("/api/v1/auth/csrf", headers={"User-Agent": user_agent})
    assert csrf_resp.status_code == 200
    pre_login_token = csrf_resp.json()["token"]

    login_resp = client.post(
        "/api/v1/auth/login",
        json={"email": email, "password": password},
        headers={
            "Origin": "http://testserver",
            "X-CSRF-Token": pre_login_token,
            "User-Agent": user_agent,
        },
    )
    assert login_resp.status_code == 200
    return login_resp.json(), pre_login_token


def test_m2_identity_lifecycle_against_isolated_postgres(
    migrated_test_db: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Exercise migrations, CLI, CSRF, throttling, sessions, expiry, and isolation."""
    database_url = migrated_test_db

    storage_root = tmp_path / "data"
    settings = _make_settings(database_url, storage_root)
    sync_engine = create_engine(database_url)
    session_factory = sessionmaker(bind=sync_engine, expire_on_commit=False)

    try:
        # 1. CLI provisioning, validation, duplicate rejection, and listing
        assert (
            run_cli(
                [
                    "create-user",
                    "--email",
                    "Alice@Example.COM",
                    "--display-name",
                    "Alice Reader",
                    "--password",
                    "alice-secret-passphrase-1",
                ],
                settings=settings,
                engine=sync_engine,
            )
            == 0
        )
        alice_out = json.loads(capsys.readouterr().out.strip())
        assert alice_out["email"] == "alice@example.com"

        assert (
            run_cli(
                [
                    "create-user",
                    "--email",
                    "bob@example.com",
                    "--display-name",
                    "Bob Reader",
                    "--password",
                    "bob-secret-passphrase-1",
                ],
                settings=settings,
                engine=sync_engine,
            )
            == 0
        )
        bob_out = json.loads(capsys.readouterr().out.strip())

        # Duplicate & short password rejected
        assert (
            run_cli(
                [
                    "create-user",
                    "--email",
                    "alice@example.com",
                    "--password",
                    "alice-secret-passphrase-1",
                ],
                settings=settings,
                engine=sync_engine,
            )
            == 1
        )
        capsys.readouterr()
        assert (
            run_cli(
                [
                    "create-user",
                    "--email",
                    "carol@example.com",
                    "--password",
                    "too-short",
                ],
                settings=settings,
                engine=sync_engine,
            )
            == 1
        )
        capsys.readouterr()

        assert run_cli(["list-users"], settings=settings, engine=sync_engine) == 0
        listed = json.loads(capsys.readouterr().out.strip())
        assert [u["email"] for u in listed] == ["alice@example.com", "bob@example.com"]
        assert all("hashed_password" not in u for u in listed)

        app = create_app(settings)
        with (
            TestClient(app) as alice_dev1,
            TestClient(app) as alice_dev2,
            TestClient(app) as bob_client,
        ):
            # 2. Readiness confirms DB + ParadeDB + storage
            ready_resp = alice_dev1.get("/health/ready")
            assert ready_resp.status_code == 200
            assert ready_resp.json()["checks"]["paradedb"]["status"] == "ok"

            # 3. Unauthenticated request returns 401 envelope
            unauth = alice_dev1.get("/api/v1/me")
            assert unauth.status_code == 401
            assert unauth.json()["error"]["code"] == "unauthorized"
            assert unauth.headers.get("cache-control") == "private, no-store"

            # 4. Login throttling on repeated failures -> 429 + Retry-After
            csrf_token = alice_dev1.get("/api/v1/auth/csrf").json()["token"]
            for _ in range(3):
                bad = alice_dev1.post(
                    "/api/v1/auth/login",
                    json={"email": "alice@example.com", "password": "wrong-password-12345"},
                    headers={"Origin": "http://testserver", "X-CSRF-Token": csrf_token},
                )
                assert bad.status_code == 401

            throttled = alice_dev1.post(
                "/api/v1/auth/login",
                json={"email": "alice@example.com", "password": "wrong-password-12345"},
                headers={"Origin": "http://testserver", "X-CSRF-Token": csrf_token},
            )
            assert throttled.status_code == 429
            assert int(throttled.headers["retry-after"]) >= 1
            assert throttled.json()["error"]["code"] == "rate_limited"

            # Bob is unaffected by Alice's account throttle; login succeeds and rotates CSRF.
            bob_acct, bob_pre_csrf = _login_client(
                bob_client,
                email="bob@example.com",
                password="bob-secret-passphrase-1",
                user_agent="BobBrowser/1.0",
            )
            assert bob_acct["email"] == "bob@example.com"

            # Stale pre-login CSRF token must fail after login rotation.
            stale_csrf = bob_client.patch(
                "/api/v1/me",
                json={"analytics_enabled": False},
                headers={"Origin": "http://testserver", "X-CSRF-Token": bob_pre_csrf},
            )
            assert stale_csrf.status_code == 403

            # Refreshed CSRF token succeeds and updates analytics_enabled.
            bob_csrf = bob_client.get("/api/v1/auth/csrf").json()["token"]
            bob_patch = bob_client.patch(
                "/api/v1/me",
                json={"analytics_enabled": False},
                headers={"Origin": "http://testserver", "X-CSRF-Token": bob_csrf},
            )
            assert bob_patch.status_code == 200
            assert bob_patch.json()["analytics_enabled"] is False
            assert bob_client.get("/api/v1/me").json()["analytics_enabled"] is False

        # 5. Clear throttle via fresh app (or time) and test multi-device sessions for Alice
        app2 = create_app(
            _make_settings(database_url, storage_root, login_rate_limit_max_attempts=5)
        )
        with (
            TestClient(app2) as alice_dev1,
            TestClient(app2) as alice_dev2,
            TestClient(app2) as bob_client,
        ):
            _login_client(
                alice_dev1,
                email="alice@example.com",
                password="alice-secret-passphrase-1",
                user_agent="AliceLaptop/1.0",
            )
            _login_client(
                alice_dev2,
                email="alice@example.com",
                password="alice-secret-passphrase-1",
                user_agent="AlicePhone/2.0",
            )
            _login_client(
                bob_client,
                email="bob@example.com",
                password="bob-secret-passphrase-1",
                user_agent="BobPhone/1.0",
            )

            # Verify raw cookie token is NOT stored in auth_sessions; only SHA-256 hash is stored.
            raw_cookie_dev1 = alice_dev1.cookies.get("dogear_session")
            assert raw_cookie_dev1 is not None
            with session_factory() as db:
                alice_sessions = list(
                    db.execute(
                        select(AuthSession).where(AuthSession.user_id == uuid.UUID(alice_out["id"]))
                    )
                    .scalars()
                    .all()
                )
                assert len(alice_sessions) == 2
                hashes = {s.token_hash for s in alice_sessions}
                assert raw_cookie_dev1 not in hashes
                assert hash_session_token(raw_cookie_dev1) in hashes

            # Session listing + cursor pagination + current flag
            page1 = alice_dev2.get("/api/v1/sessions?limit=1").json()
            assert len(page1["items"]) == 1
            assert page1["next_cursor"] is not None
            page2 = alice_dev2.get(f"/api/v1/sessions?limit=1&cursor={page1['next_cursor']}").json()
            assert len(page2["items"]) == 1
            assert page2["next_cursor"] is None

            all_alice = alice_dev2.get("/api/v1/sessions").json()["items"]
            assert len(all_alice) == 2
            current_items = [s for s in all_alice if s["current"]]
            other_items = [s for s in all_alice if not s["current"]]
            assert len(current_items) == 1
            assert current_items[0]["user_agent"] == "AlicePhone/2.0"
            assert len(other_items) == 1
            dev1_session_id = other_items[0]["id"]

            # Cross-account isolation: Alice cannot revoke Bob's session (404).
            bob_session_id = bob_client.get("/api/v1/sessions").json()["items"][0]["id"]
            alice_csrf2 = alice_dev2.get("/api/v1/auth/csrf").json()["token"]
            cross_revoke = alice_dev2.delete(
                f"/api/v1/sessions/{bob_session_id}",
                headers={"Origin": "http://testserver", "X-CSRF-Token": alice_csrf2},
            )
            assert cross_revoke.status_code == 404
            assert bob_client.get("/api/v1/me").status_code == 200

            # Remote revocation: Alice revokes dev1 from dev2; dev1 fails immediately.
            revoke_resp = alice_dev2.delete(
                f"/api/v1/sessions/{dev1_session_id}",
                headers={"Origin": "http://testserver", "X-CSRF-Token": alice_csrf2},
            )
            assert revoke_resp.status_code == 204
            assert alice_dev1.get("/api/v1/me").status_code == 401

            # 6. In-app password change rotates session and invalidates old tokens
            pw_resp = alice_dev2.post(
                "/api/v1/me/password",
                json={
                    "current_password": "alice-secret-passphrase-1",
                    "new_password": "alice-new-passphrase-2",
                },
                headers={"Origin": "http://testserver", "X-CSRF-Token": alice_csrf2},
            )
            assert pw_resp.status_code == 204
            # Old CSRF token rejected after password change rotation.
            assert (
                alice_dev2.patch(
                    "/api/v1/me",
                    json={"analytics_enabled": False},
                    headers={"Origin": "http://testserver", "X-CSRF-Token": alice_csrf2},
                ).status_code
                == 403
            )
            # Rotated session cookie remains valid.
            assert alice_dev2.get("/api/v1/me").status_code == 200

            # 7. Idle expiry (30d) and absolute expiry (90d) enforced in DB
            dev2_cookie = alice_dev2.cookies.get("dogear_session")
            assert dev2_cookie is not None
            with session_factory() as db:
                db.execute(
                    update(AuthSession)
                    .where(AuthSession.token_hash == hash_session_token(dev2_cookie))
                    .values(last_active_at=datetime.now(UTC) - timedelta(days=31))
                )
                db.commit()
            assert alice_dev2.get("/api/v1/me").status_code == 401

            # Log back in and test 90-day absolute expiry even with fresh last_active_at
            _login_client(
                alice_dev2,
                email="alice@example.com",
                password="alice-new-passphrase-2",
                user_agent="AlicePhone/2.1",
            )
            dev2_cookie_new = alice_dev2.cookies.get("dogear_session")
            assert dev2_cookie_new is not None
            with session_factory() as db:
                db.execute(
                    update(AuthSession)
                    .where(AuthSession.token_hash == hash_session_token(dev2_cookie_new))
                    .values(
                        last_active_at=datetime.now(UTC),
                        expires_at=datetime.now(UTC) - timedelta(seconds=5),
                    )
                )
                db.commit()
            assert alice_dev2.get("/api/v1/me").status_code == 401

            # 8. Logout-all and CLI reset-password + delete-user cleanup
            _login_client(
                alice_dev1,
                email="alice@example.com",
                password="alice-new-passphrase-2",
                user_agent="AliceLaptop/2.0",
            )
            _login_client(
                alice_dev2,
                email="alice@example.com",
                password="alice-new-passphrase-2",
                user_agent="AlicePhone/2.2",
            )
            csrf_logout_all = alice_dev2.get("/api/v1/auth/csrf").json()["token"]
            logout_all_resp = alice_dev2.post(
                "/api/v1/auth/logout-all",
                headers={"Origin": "http://testserver", "X-CSRF-Token": csrf_logout_all},
            )
            assert logout_all_resp.status_code == 204
            assert alice_dev1.get("/api/v1/me").status_code == 401
            assert alice_dev2.get("/api/v1/me").status_code == 401
            assert bob_client.get("/api/v1/me").status_code == 200

            # CLI reset-password revokes Bob's active session
            capsys.readouterr()
            assert (
                run_cli(
                    [
                        "reset-password",
                        "--email",
                        "bob@example.com",
                        "--password",
                        "bob-reset-passphrase-2",
                    ],
                    settings=settings,
                    engine=sync_engine,
                )
                == 0
            )
            reset_out = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
            assert reset_out["revoked_sessions"] >= 1
            assert bob_client.get("/api/v1/me").status_code == 401

        # Create dummy files for Alice and Bob, then delete Alice via CLI
        alice_dir = storage_root / "users" / alice_out["id"] / "books" / "book-1"
        bob_dir = storage_root / "users" / bob_out["id"] / "books" / "book-2"
        alice_dir.mkdir(parents=True)
        bob_dir.mkdir(parents=True)
        (alice_dir / "original.pdf").write_bytes(b"%PDF-1.4")
        (bob_dir / "original.pdf").write_bytes(b"%PDF-1.4")

        capsys.readouterr()
        assert (
            run_cli(
                ["delete-user", "--email", "alice@example.com", "--yes"],
                settings=settings,
                engine=sync_engine,
            )
            == 0
        )
        del_out = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
        assert del_out["storage_removed"] is True
        assert not (storage_root / "users" / alice_out["id"]).exists()
        assert (bob_dir / "original.pdf").exists()

        with session_factory() as db:
            assert (
                db.execute(
                    select(User).where(func.lower(User.email) == "alice@example.com")
                ).scalar_one_or_none()
                is None
            )
    finally:
        sync_engine.dispose()
