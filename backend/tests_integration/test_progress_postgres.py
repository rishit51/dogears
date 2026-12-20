"""End-to-end M7 reading progress, concurrency, reset, and library join/sort tests."""

from __future__ import annotations

import asyncio
import uuid
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.orm import sessionmaker

from app.cli import run_cli
from app.core.config import Settings
from app.core.errors import AppError
from app.main import create_app
from app.models.library import Book
from app.schemas.reading import PdfPosition, ProgressUpdateRequest
from app.services.reading import update_progress

FIXTURES_DIR = Path(__file__).resolve().parents[2] / "tests" / "fixtures"


def _make_settings(database_url: str, storage_root: Path, **overrides: object) -> Settings:
    storage_root.mkdir(parents=True, exist_ok=True)
    params: dict[str, object] = {
        "_env_file": None,
        "database_url": database_url,
        "storage_root": storage_root,
        "cookie_secure": False,
        "secret_key": "progress-integration-secret-key-at-least-32-chars",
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


async def _run_true_concurrent_first_saves(
    database_url: str,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
) -> list[Any]:
    engine = create_async_engine(database_url)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    try:
        barrier = asyncio.Barrier(2)

        async def _worker(page_idx: int, progress: float) -> Any:
            async with session_factory() as db:
                await barrier.wait()
                try:
                    return await update_progress(
                        db,
                        user_id=user_id,
                        book_id=book_id,
                        payload=ProgressUpdateRequest(
                            expected_version=0,
                            current_position=PdfPosition(
                                kind="pdf",
                                page_index=page_idx,
                                offset_ratio=0.5,
                            ),
                            current_progress=progress,
                        ),
                    )
                except AppError as exc:
                    return exc

        return list(await asyncio.gather(_worker(0, 25.0), _worker(1, 75.0)))
    finally:
        await engine.dispose()


async def _run_true_concurrent_updates(
    database_url: str,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    expected_version: int,
) -> list[Any]:
    engine = create_async_engine(database_url)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    try:
        barrier = asyncio.Barrier(2)

        async def _worker(offset: float, progress: float) -> Any:
            async with session_factory() as db:
                await barrier.wait()
                try:
                    return await update_progress(
                        db,
                        user_id=user_id,
                        book_id=book_id,
                        payload=ProgressUpdateRequest(
                            expected_version=expected_version,
                            current_position=PdfPosition(
                                kind="pdf",
                                page_index=1,
                                offset_ratio=offset,
                            ),
                            current_progress=progress,
                        ),
                    )
                except AppError as exc:
                    return exc

        return list(await asyncio.gather(_worker(0.2, 60.0), _worker(0.8, 85.0)))
    finally:
        await engine.dispose()


def test_m7_progress_concurrency_reset_and_library_sort_postgres(
    migrated_test_db: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Verify M7 progress persistence, true concurrent first saves, reset, and library joins."""
    database_url = migrated_test_db
    storage_root = tmp_path / "m7_data"
    settings = _make_settings(database_url, storage_root)
    sync_engine = create_engine(database_url)
    session_factory = sessionmaker(bind=sync_engine, expire_on_commit=False)

    try:
        for email, pw in (
            ("prog-alice@example.com", "prog-alice-passphrase-1"),
            ("prog-bob@example.com", "prog-bob-passphrase-1"),
        ):
            assert (
                run_cli(
                    ["create-user", "--email", email, "--password", pw],
                    settings=settings,
                    engine=sync_engine,
                )
                == 0
            )
            capsys.readouterr()

        app = create_app(settings)
        with TestClient(app) as alice, TestClient(app) as bob:
            alice_csrf = _login_and_get_csrf(
                alice,
                email="prog-alice@example.com",
                password="prog-alice-passphrase-1",
            )
            _login_and_get_csrf(
                bob,
                email="prog-bob@example.com",
                password="prog-bob-passphrase-1",
            )
            alice_headers = {"Origin": "http://testserver", "X-CSRF-Token": alice_csrf}
            alice_id = uuid.UUID(alice.get("/api/v1/me").json()["id"])

            pdf_up = alice.post(
                "/api/v1/uploads",
                files={
                    "file": (
                        "text.pdf",
                        (FIXTURES_DIR / "text.pdf").read_bytes(),
                        "application/pdf",
                    )
                },
                headers=alice_headers,
            )
            assert pdf_up.status_code == 202
            pdf_book_id = uuid.UUID(pdf_up.json()["book_id"])

            epub_up = alice.post(
                "/api/v1/uploads",
                files={
                    "file": (
                        "reflow.epub",
                        (FIXTURES_DIR / "reflow.epub").read_bytes(),
                        "application/epub+zip",
                    )
                },
                headers=alice_headers,
            )
            assert epub_up.status_code == 202
            epub_book_id = uuid.UUID(epub_up.json()["book_id"])

            # 1. Before first save: version=0 and sort=last_read returns empty
            init_prog = alice.get(f"/api/v1/books/{pdf_book_id}/progress")
            assert init_prog.status_code == 200
            assert init_prog.json() == {
                "book_id": str(pdf_book_id),
                "current_position": None,
                "current_progress": 0.0,
                "furthest_progress": 0.0,
                "is_completed": False,
                "completed_at": None,
                "version": 0,
                "last_read_at": None,
                "updated_at": None,
            }
            assert alice.get("/api/v1/books?sort=last_read&limit=1").json() == {
                "items": [],
                "next_cursor": None,
            }

            # Ownership isolation
            assert bob.get(f"/api/v1/books/{pdf_book_id}/progress").status_code == 404

            # Format mismatch rejected (EPUB position on PDF book -> 422)
            bad_pos = alice.put(
                f"/api/v1/books/{pdf_book_id}/progress",
                json={
                    "expected_version": 0,
                    "current_position": {
                        "kind": "epub",
                        "spine_ref": "chapter.xhtml",
                        "anchor": "p1",
                    },
                    "current_progress": 10.0,
                },
                headers=alice_headers,
            )
            assert bad_pos.status_code == 422

            # 2. True concurrent first saves (expected_version=0) ->
            #    1 succeeds (v1), 1 gets 409 stale_progress
            concurrent_first = asyncio.run(
                _run_true_concurrent_first_saves(
                    database_url,
                    user_id=alice_id,
                    book_id=pdf_book_id,
                )
            )
            winners = [r for r in concurrent_first if not isinstance(r, AppError)]
            losers = [r for r in concurrent_first if isinstance(r, AppError)]
            assert len(winners) == 1
            assert len(losers) == 1
            assert winners[0].version == 1
            assert losers[0].status_code == 409
            assert losers[0].code == "stale_progress"
            assert losers[0].extra is not None
            assert losers[0].extra["current"]["version"] == 1

            # True concurrent conditional updates at expected_version=1 -> 1 wins (v2), 1 gets 409
            concurrent_next = asyncio.run(
                _run_true_concurrent_updates(
                    database_url,
                    user_id=alice_id,
                    book_id=pdf_book_id,
                    expected_version=1,
                )
            )
            winners2 = [r for r in concurrent_next if not isinstance(r, AppError)]
            losers2 = [r for r in concurrent_next if isinstance(r, AppError)]
            assert len(winners2) == 1 and winners2[0].version == 2
            assert len(losers2) == 1 and losers2[0].code == "stale_progress"
            assert losers2[0].extra is not None
            assert losers2[0].extra["current"]["version"] == 2

            # 3. Jump to 95%, return to 40% -> furthest stays 95%, current is 40%
            jump95 = alice.put(
                f"/api/v1/books/{pdf_book_id}/progress",
                json={
                    "expected_version": 2,
                    "current_position": {"kind": "pdf", "page_index": 1, "offset_ratio": 0.9},
                    "current_progress": 95.0,
                },
                headers=alice_headers,
            )
            assert jump95.status_code == 200
            assert jump95.json()["version"] == 3
            assert jump95.json()["furthest_progress"] == 95.0

            back40 = alice.put(
                f"/api/v1/books/{pdf_book_id}/progress",
                json={
                    "expected_version": 3,
                    "current_position": {"kind": "pdf", "page_index": 0, "offset_ratio": 0.4},
                    "current_progress": 40.0,
                },
                headers=alice_headers,
            )
            assert back40.status_code == 200
            assert back40.json()["version"] == 4
            assert back40.json()["current_progress"] == 40.0
            assert back40.json()["furthest_progress"] == 95.0

            # Save EPUB progress after PDF so EPUB becomes most recently read
            epub_save = alice.put(
                f"/api/v1/books/{epub_book_id}/progress",
                json={
                    "expected_version": 0,
                    "current_position": {
                        "kind": "epub",
                        "spine_ref": "chapter.xhtml",
                        "anchor": "p42",
                    },
                    "current_progress": 42.5,
                },
                headers=alice_headers,
            )
            assert epub_save.status_code == 200
            assert epub_save.json()["version"] == 1

            # 4. Library joins and sort=last_read
            home_top = alice.get("/api/v1/books?sort=last_read&limit=1").json()
            assert len(home_top["items"]) == 1
            assert home_top["items"][0]["id"] == str(epub_book_id)
            assert home_top["items"][0]["current_progress"] == 42.5
            assert home_top["next_cursor"] is not None

            home_next = alice.get(
                f"/api/v1/books?sort=last_read&limit=1&cursor={home_top['next_cursor']}"
            ).json()
            assert len(home_next["items"]) == 1
            assert home_next["items"][0]["id"] == str(pdf_book_id)
            assert home_next["items"][0]["current_progress"] == 40.0
            assert home_next["items"][0]["furthest_progress"] == 95.0
            assert home_next["next_cursor"] is None

            pdf_card = alice.get(f"/api/v1/books/{pdf_book_id}").json()
            assert pdf_card["current_progress"] == 40.0
            assert pdf_card["furthest_progress"] == 95.0
            assert pdf_card["last_read_at"] is not None

            # 5. Manual completion & unread
            stale_complete = alice.post(
                f"/api/v1/books/{pdf_book_id}/progress/complete",
                json={"expected_version": 3},
                headers=alice_headers,
            )
            assert stale_complete.status_code == 409
            assert stale_complete.json()["error"]["code"] == "stale_progress"
            assert stale_complete.json()["error"]["current"]["version"] == 4

            completed = alice.post(
                f"/api/v1/books/{pdf_book_id}/progress/complete",
                json={"expected_version": 4},
                headers=alice_headers,
            )
            assert completed.status_code == 200
            assert completed.json()["version"] == 5
            assert completed.json()["is_completed"] is True
            assert completed.json()["completed_at"] is not None

            unread = alice.post(
                f"/api/v1/books/{pdf_book_id}/progress/unread",
                json={"expected_version": 5},
                headers=alice_headers,
            )
            assert unread.status_code == 200
            assert unread.json()["version"] == 6
            assert unread.json()["is_completed"] is False
            assert unread.json()["completed_at"] is None
            assert unread.json()["furthest_progress"] == 95.0

            # 6. Reset clears position, progress, completion, last_read_at, retains version sequence
            reset_resp = alice.post(
                f"/api/v1/books/{pdf_book_id}/progress/reset",
                json={"expected_version": 6},
                headers=alice_headers,
            )
            assert reset_resp.status_code == 200
            assert reset_resp.json()["version"] == 7
            assert reset_resp.json()["current_position"] is None
            assert reset_resp.json()["current_progress"] == 0.0
            assert reset_resp.json()["furthest_progress"] == 0.0
            assert reset_resp.json()["is_completed"] is False
            assert reset_resp.json()["completed_at"] is None
            assert reset_resp.json()["last_read_at"] is None

            # Stale write with pre-reset version (6) or version 0 fails with 409 stale_progress
            for stale_ver in (0, 6):
                stale_after_reset = alice.put(
                    f"/api/v1/books/{pdf_book_id}/progress",
                    json={
                        "expected_version": stale_ver,
                        "current_position": {"kind": "pdf", "page_index": 1, "offset_ratio": 0.5},
                        "current_progress": 50.0,
                    },
                    headers=alice_headers,
                )
                assert stale_after_reset.status_code == 409
                err = stale_after_reset.json()["error"]
                assert err["code"] == "stale_progress"
                assert err["current"]["version"] == 7
                assert err["current"]["current_position"] is None
                assert err["current"]["last_read_at"] is None

            # Reset book is no longer returned by sort=last_read
            remaining_last_read = alice.get("/api/v1/books?sort=last_read").json()["items"]
            assert [b["id"] for b in remaining_last_read] == [str(epub_book_id)]

            # Trashed book is excluded from sort=last_read
            assert (
                alice.delete(f"/api/v1/books/{epub_book_id}", headers=alice_headers).status_code
                == 204
            )
            assert alice.get("/api/v1/books?sort=last_read").json()["items"] == []

            # Re-saving after reset uses version 7 -> advances to version 8
            after_reset_save = alice.put(
                f"/api/v1/books/{pdf_book_id}/progress",
                json={
                    "expected_version": 7,
                    "current_position": {"kind": "pdf", "page_index": 0, "offset_ratio": 0.1},
                    "current_progress": 10.0,
                },
                headers=alice_headers,
            )
            assert after_reset_save.status_code == 200
            assert after_reset_save.json()["version"] == 8

            # A forward jump and return between saves must preserve both positions.
            for version, peak in [(8, 95.0), (9, 30.0)]:
                saved = alice.put(
                    f"/api/v1/books/{pdf_book_id}/progress",
                    json={
                        "expected_version": version,
                        "current_position": {"kind": "pdf", "page_index": 0, "offset_ratio": 0.8},
                        "current_progress": 40.0,
                        "furthest_progress": peak,
                    },
                    headers=alice_headers,
                )
                assert saved.status_code == 200
                assert saved.json()["current_progress"] == 40.0
                assert saved.json()["furthest_progress"] == 95.0

            # Non-READY book is excluded from sort=last_read
            with session_factory() as db:
                row = db.execute(select(Book).where(Book.id == pdf_book_id)).scalar_one()
                row.processing_status = "FAILED"
                db.commit()
            assert alice.get("/api/v1/books?sort=last_read").json()["items"] == []
    finally:
        sync_engine.dispose()
