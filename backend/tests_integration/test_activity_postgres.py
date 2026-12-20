"""End-to-end M10 optional reading activity, abandon recovery, and history deletion tests."""

from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.orm import sessionmaker

from app.cli import run_cli
from app.core.config import Settings
from app.core.errors import AppError
from app.main import create_app
from app.models.identity import User
from app.models.reading import ReadingProgress, ReadingSession
from app.schemas.activity import ActivitySessionItem, UpdateActivityRequest
from app.services.activity import recover_abandoned_reading_sessions, update_reading_session

FIXTURES_DIR = Path(__file__).resolve().parents[2] / "tests" / "fixtures"


def _make_settings(database_url: str, storage_root: Path, **overrides: object) -> Settings:
    storage_root.mkdir(parents=True, exist_ok=True)
    params: dict[str, object] = {
        "_env_file": None,
        "database_url": database_url,
        "storage_root": storage_root,
        "cookie_secure": False,
        "secret_key": "activity-integration-secret-key-min-32-chars",
        "login_rate_limit_max_attempts": 10,
        "login_rate_limit_ip_max_attempts": 100,
        "log_json": True,
    }
    params.update(overrides)
    return Settings(**params)  # type: ignore[arg-type]


def _login_and_get_csrf(client: TestClient, *, email: str, password: str) -> str:
    pre_csrf = client.get("/api/v1/auth/csrf").json()["token"]
    resp = client.post(
        "/api/v1/auth/login",
        json={"email": email, "password": password},
        headers={"Origin": "http://testserver", "X-CSRF-Token": pre_csrf},
    )
    assert resp.status_code == 200
    return str(client.get("/api/v1/auth/csrf").json()["token"])


async def _run_concurrent_heartbeat_and_close(
    database_url: str,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    session_id: uuid.UUID,
) -> list[Any]:
    engine = create_async_engine(database_url)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    try:
        barrier = asyncio.Barrier(2)

        async def _worker(duration: int, closed: bool) -> Any:
            async with session_factory() as db:
                user = await db.get(User, user_id)
                assert user is not None
                await barrier.wait()
                try:
                    return await update_reading_session(
                        db,
                        user=user,
                        book_id=book_id,
                        session_id=session_id,
                        payload=UpdateActivityRequest(
                            active_duration_seconds=duration,
                            closed=closed,
                        ),
                        abandon_seconds=900,
                    )
                except AppError as exc:
                    return exc

        return list(await asyncio.gather(_worker(45, False), _worker(50, True)))
    finally:
        await engine.dispose()


def test_m10_activity_heartbeats_opt_out_recovery_and_history_postgres(
    migrated_test_db: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Verify M10 activity sessions, retry/cap invariants, opt-out, abandon, and history."""
    database_url = migrated_test_db
    storage_root = tmp_path / "m10_data"
    settings = _make_settings(database_url, storage_root, activity_abandon_seconds=300)
    sync_engine = create_engine(database_url)
    session_factory = sessionmaker(bind=sync_engine, expire_on_commit=False)

    try:
        assert (
            run_cli(
                [
                    "create-user",
                    "--email",
                    "m10_alice@example.com",
                    "--password",
                    "alice-pass-long-123",
                ],
                settings=settings,
            )
            == 0
        )
        assert (
            run_cli(
                [
                    "create-user",
                    "--email",
                    "m10_bob@example.com",
                    "--password",
                    "bob-pass-long-456",
                ],
                settings=settings,
            )
            == 0
        )
        capsys.readouterr()

        app = create_app(settings=settings)
        with (
            TestClient(app, base_url="http://testserver") as alice,
            TestClient(app, base_url="http://testserver") as bob,
        ):
            alice_headers = {
                "Origin": "http://testserver",
                "X-CSRF-Token": _login_and_get_csrf(
                    alice,
                    email="m10_alice@example.com",
                    password="alice-pass-long-123",
                ),
            }
            bob_headers = {
                "Origin": "http://testserver",
                "X-CSRF-Token": _login_and_get_csrf(
                    bob,
                    email="m10_bob@example.com",
                    password="bob-pass-long-456",
                ),
            }
            alice_id = uuid.UUID(alice.get("/api/v1/me").json()["id"])

            pdf_bytes = (FIXTURES_DIR / "text.pdf").read_bytes()
            alice_book_id = uuid.UUID(
                alice.post(
                    "/api/v1/uploads",
                    files={"file": ("text.pdf", pdf_bytes, "application/pdf")},
                    headers=alice_headers,
                ).json()["book_id"]
            )
            bob_book_id = uuid.UUID(
                bob.post(
                    "/api/v1/uploads",
                    files={"file": ("text.pdf", pdf_bytes, "application/pdf")},
                    headers=bob_headers,
                ).json()["book_id"]
            )

            # 1. Start concurrent/overlapping sessions across two devices
            capsys.readouterr()
            s1_resp = alice.post(
                f"/api/v1/books/{alice_book_id}/activity",
                json={
                    "start_position": {"kind": "pdf", "page_index": 0, "offset_ratio": 0.1},
                    "device": "SecretPrivateDeviceName-Laptop",
                },
                headers=alice_headers,
            )
            assert s1_resp.status_code == 201
            s1 = s1_resp.json()
            s1_id = uuid.UUID(s1["id"])
            assert s1["active_duration_seconds"] == 0
            assert s1["closed"] is False
            assert s1["device"] == "SecretPrivateDeviceName-Laptop"

            s2_resp = alice.post(
                f"/api/v1/books/{alice_book_id}/activity",
                json={
                    "start_position": {"kind": "pdf", "page_index": 1, "offset_ratio": 0.2},
                    "device": "Phone Safari",
                },
                headers=alice_headers,
            )
            assert s2_resp.status_code == 201
            s2_id = uuid.UUID(s2_resp.json()["id"])

            # Bob starts a session on Bob's own book (must survive Alice's history delete)
            bob_s_resp = bob.post(
                f"/api/v1/books/{bob_book_id}/activity",
                json={"start_position": {"kind": "pdf", "page_index": 0, "offset_ratio": 0.0}},
                headers=bob_headers,
            )
            assert bob_s_resp.status_code == 201
            bob_s_id = uuid.UUID(bob_s_resp.json()["id"])

            # Ownership & CSRF isolation
            assert (
                alice.post(
                    f"/api/v1/books/{alice_book_id}/activity",
                    json={"start_position": {"kind": "pdf", "page_index": 0, "offset_ratio": 0.0}},
                    headers={"Origin": "http://testserver"},
                ).status_code
                == 403
            )
            assert (
                bob.put(
                    f"/api/v1/books/{alice_book_id}/activity/{s1_id}",
                    json={"active_duration_seconds": 10},
                    headers=bob_headers,
                ).status_code
                == 404
            )

            # 2. Backdate s1 started_at by 120s for cumulative retries, monotonicity & elapsed cap
            now = datetime.now(UTC)
            with session_factory() as db:
                db.execute(
                    update(ReadingSession)
                    .where(ReadingSession.id == s1_id)
                    .values(started_at=now - timedelta(seconds=120))
                )
                db.commit()

            hb1 = alice.put(
                f"/api/v1/books/{alice_book_id}/activity/{s1_id}",
                json={
                    "active_duration_seconds": 30,
                    "end_position": {"kind": "pdf", "page_index": 1, "offset_ratio": 0.5},
                    "closed": False,
                },
                headers=alice_headers,
            )
            assert hb1.status_code == 200
            assert hb1.json()["active_duration_seconds"] == 30

            # Duplicate retry with 30s does NOT inflate to 60s
            hb1_retry = alice.put(
                f"/api/v1/books/{alice_book_id}/activity/{s1_id}",
                json={
                    "active_duration_seconds": 30,
                    "end_position": {"kind": "pdf", "page_index": 1, "offset_ratio": 0.5},
                    "closed": False,
                },
                headers=alice_headers,
            )
            assert hb1_retry.status_code == 200
            assert hb1_retry.json()["active_duration_seconds"] == 30

            # Out-of-order smaller duration (15s) preserves monotonic 30s
            hb_older = alice.put(
                f"/api/v1/books/{alice_book_id}/activity/{s1_id}",
                json={"active_duration_seconds": 15, "closed": False},
                headers=alice_headers,
            )
            assert hb_older.status_code == 200
            assert hb_older.json()["active_duration_seconds"] == 30

            # Excessively large duration (99999s) capped to elapsed time (~120s)
            hb_cap = alice.put(
                f"/api/v1/books/{alice_book_id}/activity/{s1_id}",
                json={"active_duration_seconds": 99999, "closed": False},
                headers=alice_headers,
            )
            assert hb_cap.status_code == 200
            assert 119 <= hb_cap.json()["active_duration_seconds"] <= 125

            # Concurrent close + heartbeat -> serialized cleanly; once closed, cannot reopen
            race = asyncio.run(
                _run_concurrent_heartbeat_and_close(
                    database_url,
                    user_id=alice_id,
                    book_id=alice_book_id,
                    session_id=s2_id,
                )
            )
            successes = [r for r in race if isinstance(r, ActivitySessionItem)]
            conflicts = [r for r in race if isinstance(r, AppError)]
            assert len(successes) >= 1
            assert any(r.closed for r in successes) or len(conflicts) == 1

            reopen = alice.put(
                f"/api/v1/books/{alice_book_id}/activity/{s2_id}",
                json={"active_duration_seconds": 5, "closed": False},
                headers=alice_headers,
            )
            assert reopen.status_code == 409
            assert reopen.json()["error"]["code"] == "activity_session_closed"

            # 3. Abandoned session recovery (backdate last_heartbeat_at beyond abandon_seconds=300)
            s3_resp = alice.post(
                f"/api/v1/books/{alice_book_id}/activity",
                json={"start_position": {"kind": "pdf", "page_index": 0, "offset_ratio": 0.0}},
                headers=alice_headers,
            )
            assert s3_resp.status_code == 201
            s3_id = uuid.UUID(s3_resp.json()["id"])
            abandoned_hb_at = datetime.now(UTC) - timedelta(seconds=600)
            with session_factory() as db:
                db.execute(
                    update(ReadingSession)
                    .where(ReadingSession.id == s3_id)
                    .values(
                        started_at=abandoned_hb_at - timedelta(seconds=45),
                        last_heartbeat_at=abandoned_hb_at,
                        active_duration_seconds=45,
                    )
                )
                db.commit()

            recovered = recover_abandoned_reading_sessions(session_factory, abandon_seconds=300)
            assert recovered >= 1
            with session_factory() as db:
                s3_row = db.scalar(select(ReadingSession).where(ReadingSession.id == s3_id))
                assert s3_row is not None
                assert s3_row.ended_at == s3_row.last_heartbeat_at
                assert s3_row.active_duration_seconds == 45

            # Late heartbeat against abandoned/recovered session fails cleanly (never reopens)
            late_abandoned = alice.put(
                f"/api/v1/books/{alice_book_id}/activity/{s3_id}",
                json={"active_duration_seconds": 400, "closed": False},
                headers=alice_headers,
            )
            assert late_abandoned.status_code == 409
            assert late_abandoned.json()["error"]["code"] == "activity_session_closed"

            # 4. Opt-out stops tracking & closes open sessions while keeping progress sync working
            opt_out = alice.patch(
                "/api/v1/me",
                json={"analytics_enabled": False},
                headers=alice_headers,
            )
            assert opt_out.status_code == 200
            assert opt_out.json()["analytics_enabled"] is False

            async def stale_heartbeat() -> None:
                engine = create_async_engine(database_url)
                try:
                    async with async_sessionmaker(engine)() as activity_db:
                        with pytest.raises(AppError) as rejected:
                            await update_reading_session(
                                activity_db,
                                user=User(id=alice_id, analytics_enabled=True),
                                book_id=alice_book_id,
                                session_id=s1_id,
                                payload=UpdateActivityRequest(active_duration_seconds=90),
                                abandon_seconds=300,
                            )
                        assert rejected.value.code == "analytics_disabled"
                finally:
                    await engine.dispose()

            asyncio.run(stale_heartbeat())

            # s1 (previously open) was closed at its last_heartbeat_at upon opt-out
            with session_factory() as db:
                s1_row = db.scalar(select(ReadingSession).where(ReadingSession.id == s1_id))
                assert s1_row is not None
                assert s1_row.ended_at == s1_row.last_heartbeat_at

            # Starting or updating activity while opted out -> 409 analytics_disabled
            blocked_start = alice.post(
                f"/api/v1/books/{alice_book_id}/activity",
                json={"start_position": {"kind": "pdf", "page_index": 0, "offset_ratio": 0.0}},
                headers=alice_headers,
            )
            assert blocked_start.status_code == 409
            assert blocked_start.json()["error"]["code"] == "analytics_disabled"

            blocked_put = alice.put(
                f"/api/v1/books/{alice_book_id}/activity/{s1_id}",
                json={"active_duration_seconds": 90},
                headers=alice_headers,
            )
            assert blocked_put.status_code == 409
            assert blocked_put.json()["error"]["code"] == "analytics_disabled"

            # Progress save and reset work normally even with analytics_enabled=False
            prog_save = alice.put(
                f"/api/v1/books/{alice_book_id}/progress",
                json={
                    "expected_version": 0,
                    "current_position": {"kind": "pdf", "page_index": 1, "offset_ratio": 0.6},
                    "current_progress": 80.0,
                },
                headers=alice_headers,
            )
            assert prog_save.status_code == 200
            assert prog_save.json()["version"] == 1

            # 5. History deletion deletes only Alice's reading_sessions, preserving progress & Bob's
            assert alice.delete("/api/v1/me/history", headers=alice_headers).status_code == 204
            with session_factory() as db:
                alice_sessions = db.scalar(
                    select(func.count())
                    .select_from(ReadingSession)
                    .where(ReadingSession.book_id == alice_book_id)
                )
                bob_sessions = db.scalar(
                    select(func.count())
                    .select_from(ReadingSession)
                    .where(ReadingSession.id == bob_s_id)
                )
                alice_progress = db.scalar(
                    select(ReadingProgress).where(ReadingProgress.book_id == alice_book_id)
                )
                assert alice_sessions == 0
                assert bob_sessions == 1
                assert alice_progress is not None
                assert float(alice_progress.furthest_progress) == 80.0

            # Privacy: device name and positions never appeared in structured stdout logs
            log_text = capsys.readouterr().out
            assert "SecretPrivateDeviceName-Laptop" not in log_text
            assert "offset_ratio" not in log_text
    finally:
        for cleanup_email in ("m10_alice@example.com", "m10_bob@example.com"):
            run_cli(
                ["delete-user", "--email", cleanup_email, "--yes"],
                settings=settings,
                engine=sync_engine,
            )
        capsys.readouterr()
        sync_engine.dispose()
