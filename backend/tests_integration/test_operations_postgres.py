"""End-to-end M11 host operations, storage failure correlation, backup/restore, and cleanup."""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select, update
from sqlalchemy.orm import sessionmaker

from app.cli import run_cli
from app.core.config import Settings
from app.core.metrics import METRICS
from app.main import create_app
from app.models.annotations import Bookmark, Highlight
from app.models.library import Book
from app.models.reading import ReadingProgress, ReadingSession
from app.services.operations import backup_storage, restore_storage, verify_book_storage_checksums
from app.services.storage import LocalStorageBackend, book_original_key

FIXTURES_DIR = Path(__file__).resolve().parents[2] / "tests" / "fixtures"


def _make_settings(database_url: str, storage_root: Path, **overrides: object) -> Settings:
    storage_root.mkdir(parents=True, exist_ok=True)
    params: dict[str, object] = {
        "_env_file": None,
        "database_url": database_url,
        "storage_root": storage_root,
        "cookie_secure": False,
        "secret_key": "ops-integration-secret-key-min-32-chars-value",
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


def test_m11_storage_outage_correlation_checksums_backup_restore_and_cleanup_postgres(
    migrated_test_db: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Verify M11 metrics, outage request_id correlation, storage backup/restore, and cleanup."""
    database_url = migrated_test_db
    storage_root = tmp_path / "ops_primary_data"
    settings = _make_settings(database_url, storage_root)
    sync_engine = create_engine(database_url)
    session_factory = sessionmaker(bind=sync_engine, expire_on_commit=False)

    try:
        METRICS.reset()
        assert (
            run_cli(
                [
                    "create-user",
                    "--email",
                    "m11_alice@example.com",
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
                    "m11_bob@example.com",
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
                    email="m11_alice@example.com",
                    password="alice-pass-long-123",
                ),
            }
            bob_headers = {
                "Origin": "http://testserver",
                "X-CSRF-Token": _login_and_get_csrf(
                    bob,
                    email="m11_bob@example.com",
                    password="bob-pass-long-456",
                ),
            }
            alice_id = uuid.UUID(alice.get("/api/v1/me").json()["id"])

            # 1. Populate both accounts with real PDF/EPUB, progress, annotations, and activity
            pdf_book_id = uuid.UUID(
                alice.post(
                    "/api/v1/uploads",
                    files={
                        "file": (
                            "text.pdf",
                            (FIXTURES_DIR / "text.pdf").read_bytes(),
                            "application/pdf",
                        )
                    },
                    headers=alice_headers,
                ).json()["book_id"]
            )
            epub_book_id = uuid.UUID(
                bob.post(
                    "/api/v1/uploads",
                    files={
                        "file": (
                            "reflow.epub",
                            (FIXTURES_DIR / "reflow.epub").read_bytes(),
                            "application/epub+zip",
                        )
                    },
                    headers=bob_headers,
                ).json()["book_id"]
            )

            assert (
                alice.put(
                    f"/api/v1/books/{pdf_book_id}/progress",
                    json={
                        "expected_version": 0,
                        "current_position": {"kind": "pdf", "page_index": 1, "offset_ratio": 0.4},
                        "current_progress": 75.0,
                    },
                    headers=alice_headers,
                ).status_code
                == 200
            )
            hl = alice.post(
                f"/api/v1/books/{pdf_book_id}/highlights",
                json={
                    "selected_text": "Confidential Signal Passage",
                    "color": "yellow",
                    "comment": "Private M11 Comment",
                    "anchor": {
                        "kind": "pdf",
                        "start_page_index": 0,
                        "end_page_index": 0,
                        "rects": [
                            {"page_index": 0, "x": 0.1, "y": 0.2, "width": 0.5, "height": 0.03}
                        ],
                    },
                },
                headers=alice_headers,
            )
            assert hl.status_code == 201

            bm = alice.post(
                f"/api/v1/books/{pdf_book_id}/bookmarks",
                json={"name": "Important Page", "position": {"kind": "pdf", "page_index": 1}},
                headers=alice_headers,
            )
            assert bm.status_code == 201

            sess = alice.post(
                f"/api/v1/books/{pdf_book_id}/activity",
                json={
                    "start_position": {"kind": "pdf", "page_index": 0, "offset_ratio": 0.0},
                    "device": "M11-Private-Tablet",
                },
                headers=alice_headers,
            )
            assert sess.status_code == 201

            bob_id = uuid.UUID(bob.get("/api/v1/me").json()["id"])

            # 2. Verify CLI verify-storage-checksums succeeds for both accounts
            for account_email in ("m11_alice@example.com", "m11_bob@example.com"):
                capsys.readouterr()
                assert (
                    run_cli(
                        ["verify-storage-checksums", "--email", account_email],
                        settings=settings,
                        engine=sync_engine,
                    )
                    == 0
                )
                checksum_out = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
                assert checksum_out["checked_books"] == 1
                assert checksum_out["verified_books"] == 1
                assert checksum_out["missing_books"] == []
                assert checksum_out["mismatched_books"] == []

            # 3. Coordinated backup -> clean target storage -> restore -> verify digests intact
            backup_dir = tmp_path / "ops_backup_bundle"
            storage_backend = LocalStorageBackend(storage_root)
            bak = backup_storage(storage_backend, dest_dir=backup_dir)
            assert bak.object_count >= 2

            clean_storage_root = tmp_path / "ops_restored_data"
            restored_storage = LocalStorageBackend(clean_storage_root)
            restore_res = restore_storage(
                restored_storage, source_dir=backup_dir, clean_target=True
            )
            assert restore_res.restored_objects == bak.object_count

            with session_factory() as db:
                for check_uid in (alice_id, bob_id):
                    restored_check = verify_book_storage_checksums(
                        db,
                        restored_storage,
                        user_id=check_uid,
                    )
                    assert restored_check.checked_books == 1
                    assert restored_check.verified_books == 1
                    assert restored_check.missing_books == []
                    assert restored_check.mismatched_books == []

            # 4. Storage outage correlation without exposing reading content
            # Swap storage_root with a file temporarily to simulate mount/I/O outage.
            stashed_root = tmp_path / "ops_primary_data_stashed"
            storage_root.rename(stashed_root)
            storage_root.write_text("outage-blocker", encoding="utf-8")

            capsys.readouterr()
            try:
                content_fail = alice.get(
                    f"/api/v1/books/{pdf_book_id}/content",
                    headers={"X-Request-ID": "req-storage-outage-1"},
                )
                assert content_fail.status_code == 503
                assert content_fail.json()["error"]["code"] == "storage_unavailable"
                assert content_fail.json()["error"]["request_id"] == "req-storage-outage-1"
                # Liveness stays 200 and readiness fails 503 during storage outage
                assert alice.get("/health/live").status_code == 200
                assert alice.get("/health/ready").status_code == 503
            finally:
                storage_root.unlink(missing_ok=True)
                stashed_root.rename(storage_root)

            outage_logs = capsys.readouterr().out
            matching_warn = [
                json.loads(line)
                for line in outage_logs.splitlines()
                if line.strip() and "local_storage_stat_failed" in line
            ]
            assert len(matching_warn) >= 1
            assert matching_warn[0]["request_id"] == "req-storage-outage-1"
            assert "Confidential Signal Passage" not in outage_logs
            assert "Private M11 Comment" not in outage_logs
            assert "M11-Private-Tablet" not in outage_logs

            metrics_text = alice.get("/metrics").text
            assert 'dogear_storage_errors_total{backend="local",operation="stat"}' in metrics_text
            assert (
                'dogear_storage_errors_total{backend="local",operation="health_check"}'
                in metrics_text
            )

            # Healthy again once storage restored
            assert alice.get("/health/ready").status_code == 200

            # 5. Recovery command + expired trash purge + permanent account cleanup
            assert (
                run_cli(
                    ["recover"],
                    settings=settings,
                    engine=sync_engine,
                )
                == 0
            )
            capsys.readouterr()

            # Trash Bob's book and age past 30 days -> purge-trash removes DB row & files
            assert (
                bob.delete(f"/api/v1/books/{epub_book_id}", headers=bob_headers).status_code == 204
            )
            with session_factory() as db:
                db.execute(
                    update(Book)
                    .where(Book.id == epub_book_id)
                    .values(deleted_at=datetime.now(UTC) - timedelta(days=31))
                )
                db.commit()

            capsys.readouterr()
            assert run_cli(["purge-trash"], settings=settings, engine=sync_engine) == 0
            purge_out = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
            assert purge_out["purged_books"] >= 1
            assert not (
                storage_root
                / book_original_key(
                    uuid.UUID(bob.get("/api/v1/me").json()["id"]), epub_book_id, "EPUB"
                )
            ).exists()

            # Delete Alice permanently via CLI -> cascades DB and deletes remaining files
            assert (
                run_cli(
                    ["delete-user", "--email", "m11_alice@example.com", "--yes"],
                    settings=settings,
                    engine=sync_engine,
                )
                == 0
            )
            capsys.readouterr()
            with session_factory() as db:
                assert (
                    db.scalar(select(func.count()).select_from(Book).where(Book.id == pdf_book_id))
                    == 0
                )
                assert (
                    db.scalar(
                        select(func.count())
                        .select_from(Highlight)
                        .where(Highlight.book_id == pdf_book_id)
                    )
                    == 0
                )
                assert (
                    db.scalar(
                        select(func.count())
                        .select_from(Bookmark)
                        .where(Bookmark.book_id == pdf_book_id)
                    )
                    == 0
                )
                assert (
                    db.scalar(
                        select(func.count())
                        .select_from(ReadingProgress)
                        .where(ReadingProgress.book_id == pdf_book_id)
                    )
                    == 0
                )
                assert (
                    db.scalar(
                        select(func.count())
                        .select_from(ReadingSession)
                        .where(ReadingSession.book_id == pdf_book_id)
                    )
                    == 0
                )
            assert not (storage_root / f"users/{alice_id}").exists()

            # Suppress unused Any warning cleanly if needed
            _: Any = None
    finally:
        for cleanup_email in ("m11_alice@example.com", "m11_bob@example.com"):
            run_cli(
                ["delete-user", "--email", cleanup_email, "--yes"],
                settings=settings,
                engine=sync_engine,
            )
        capsys.readouterr()
        sync_engine.dispose()
