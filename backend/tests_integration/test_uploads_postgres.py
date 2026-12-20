"""End-to-end M4 upload, duplicate staging, extraction, retry, and recovery tests."""

from __future__ import annotations

import io
import json
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import sessionmaker

from app.cli import run_cli
from app.core.config import Settings
from app.main import create_app
from app.models.document import DocumentText
from app.models.library import Book
from app.services.storage import (
    LocalStorageBackend,
    book_cover_key,
    book_original_key,
    staging_bin_key,
    staging_meta_key,
)

FIXTURES_DIR = Path(__file__).resolve().parents[2] / "tests" / "fixtures"


def _make_settings(database_url: str, storage_root: Path, **overrides: object) -> Settings:
    storage_root.mkdir(parents=True, exist_ok=True)
    params: dict[str, object] = {
        "_env_file": None,
        "database_url": database_url,
        "storage_root": storage_root,
        "cookie_secure": False,
        "secret_key": "uploads-integration-secret-key-at-least-32-chars",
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


def test_m4_uploads_extraction_duplicates_retries_and_recovery_postgres(
    migrated_test_db: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Exercise M4 uploads, streaming cap, duplicates, extraction, retry, and recovery."""
    database_url = migrated_test_db
    storage_root = tmp_path / "m4_data"
    settings = _make_settings(database_url, storage_root)
    storage = LocalStorageBackend(storage_root)
    sync_engine = create_engine(database_url)
    session_factory = sessionmaker(bind=sync_engine, expire_on_commit=False)

    try:
        for email, pw in (
            ("up-alice@example.com", "up-alice-passphrase-1"),
            ("up-bob@example.com", "up-bob-passphrase-1"),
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
                email="up-alice@example.com",
                password="up-alice-passphrase-1",
            )
            bob_csrf = _login_and_get_csrf(
                bob,
                email="up-bob@example.com",
                password="up-bob-passphrase-1",
            )
            alice_headers = {"Origin": "http://testserver", "X-CSRF-Token": alice_csrf}
            bob_headers = {"Origin": "http://testserver", "X-CSRF-Token": bob_csrf}

            # 1. Invalid / unsupported / corrupt files rejected cleanly
            bad_ext = alice.post(
                "/api/v1/uploads",
                files={"file": ("notes.txt", b"hello", "text/plain")},
                headers=alice_headers,
            )
            assert bad_ext.status_code == 415

            broken_pdf_resp = alice.post(
                "/api/v1/uploads",
                files={
                    "file": (
                        "broken.pdf",
                        (FIXTURES_DIR / "broken.pdf").read_bytes(),
                        "application/pdf",
                    )
                },
                headers=alice_headers,
            )
            assert broken_pdf_resp.status_code == 422

            broken_epub_resp = alice.post(
                "/api/v1/uploads",
                files={
                    "file": (
                        "broken.epub",
                        (FIXTURES_DIR / "broken.epub").read_bytes(),
                        "application/epub+zip",
                    )
                },
                headers=alice_headers,
            )
            assert broken_epub_resp.status_code == 422

            # 2. Per-user upload concurrency guard (409 when user already uploading)
            alice_row = alice.get("/api/v1/me").json()
            alice_id = uuid.UUID(alice_row["id"])
            tracker = app.state.upload_tracker
            assert tracker.try_acquire(alice_id) is True
            try:
                blocked = alice.post(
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
                assert blocked.status_code == 409
                assert blocked.json()["error"]["code"] == "upload_in_progress"

                # Different user (Bob) can upload concurrently while Alice holds a slot.
                bob_upload = bob.post(
                    "/api/v1/uploads",
                    files={
                        "file": (
                            "text.pdf",
                            (FIXTURES_DIR / "text.pdf").read_bytes(),
                            "application/pdf",
                        )
                    },
                    headers=bob_headers,
                )
                assert bob_upload.status_code == 202
            finally:
                tracker.release(alice_id)

            # 3. Upload text.pdf, scan.pdf, and reflow.epub into Alice's library
            text_bytes = (FIXTURES_DIR / "text.pdf").read_bytes()
            text_up = alice.post(
                "/api/v1/uploads",
                files={"file": ("lighthouse-text.pdf", text_bytes, "application/pdf")},
                headers=alice_headers,
            )
            assert text_up.status_code == 202
            text_book_id = text_up.json()["book_id"]

            scan_up = alice.post(
                "/api/v1/uploads",
                files={
                    "file": (
                        "scan.pdf",
                        (FIXTURES_DIR / "scan.pdf").read_bytes(),
                        "application/pdf",
                    )
                },
                headers=alice_headers,
            )
            assert scan_up.status_code == 202
            scan_book_id = scan_up.json()["book_id"]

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
            epub_book_id = epub_up.json()["book_id"]

            # Verify extracted metadata, covers, and ParadeDB document_text index
            text_detail = alice.get(f"/api/v1/books/{text_book_id}").json()
            assert text_detail["processing_status"] == "READY"
            assert text_detail["page_count"] == 2
            assert text_detail["has_cover"] is True
            assert text_detail["search_available"] is True
            assert alice.get(f"/api/v1/books/{text_book_id}/cover").status_code == 200

            scan_detail = alice.get(f"/api/v1/books/{scan_book_id}").json()
            assert scan_detail["processing_status"] == "READY_WITH_WARNINGS"
            assert scan_detail["search_available"] is False
            assert scan_detail["has_cover"] is True

            epub_detail = alice.get(f"/api/v1/books/{epub_book_id}").json()
            assert epub_detail["processing_status"] == "READY"
            assert epub_detail["title"] == "The Keeper"
            assert epub_detail["search_available"] is True

            with session_factory() as db:
                paradedb_hits = (
                    db.execute(
                        text(
                            "SELECT position FROM document_text "
                            "WHERE book_id = :bid AND content @@@ 'lighthouse' "
                            "ORDER BY position"
                        ),
                        {"bid": uuid.UUID(text_book_id)},
                    )
                    .scalars()
                    .all()
                )
                assert list(paradedb_hits) == [0, 1]

            # 4. Duplicate staging: cancel + confirm + replay rejection + expiry
            dup1 = alice.post(
                "/api/v1/uploads",
                files={"file": ("dup-copy.pdf", text_bytes, "application/pdf")},
                headers=alice_headers,
            )
            assert dup1.status_code == 409
            dup1_err: dict[str, Any] = dup1.json()["error"]
            assert dup1_err["code"] == "duplicate"
            assert dup1_err["existing_book_id"] == text_book_id
            cancel_upload_id = uuid.UUID(dup1_err["upload_id"])

            assert (
                alice.delete(
                    f"/api/v1/uploads/{cancel_upload_id}",
                    headers=alice_headers,
                ).status_code
                == 204
            )
            assert storage.exists(staging_bin_key(alice_id, cancel_upload_id)) is False
            assert (
                alice.post(
                    f"/api/v1/uploads/{cancel_upload_id}/confirm",
                    headers=alice_headers,
                ).status_code
                == 404
            )

            # Second duplicate -> confirm creates independent copy; replay rejected
            dup2 = alice.post(
                "/api/v1/uploads",
                files={"file": ("override-copy.pdf", text_bytes, "application/pdf")},
                headers=alice_headers,
            )
            assert dup2.status_code == 409
            confirm_upload_id = uuid.UUID(dup2.json()["error"]["upload_id"])

            # Bob cannot confirm or cancel Alice's staged upload
            assert (
                bob.post(
                    f"/api/v1/uploads/{confirm_upload_id}/confirm",
                    headers=bob_headers,
                ).status_code
                == 404
            )

            confirmed = alice.post(
                f"/api/v1/uploads/{confirm_upload_id}/confirm",
                headers=alice_headers,
            )
            assert confirmed.status_code == 202
            override_book_id = confirmed.json()["book_id"]
            assert override_book_id != text_book_id
            assert (
                storage.get_bytes(book_original_key(alice_id, uuid.UUID(override_book_id), "PDF"))
                == text_bytes
            )

            # Replay must be rejected without creating another book
            replay = alice.post(
                f"/api/v1/uploads/{confirm_upload_id}/confirm",
                headers=alice_headers,
            )
            assert replay.status_code == 409
            assert replay.json()["error"]["code"] == "upload_already_consumed"

            # Expired staged upload returns 404 on confirm and is removed
            dup3 = alice.post(
                "/api/v1/uploads",
                files={"file": ("expired.pdf", text_bytes, "application/pdf")},
                headers=alice_headers,
            )
            expired_upload_id = uuid.UUID(dup3.json()["error"]["upload_id"])
            meta_key = staging_meta_key(alice_id, expired_upload_id)
            meta = json.loads(storage.get_bytes(meta_key).decode("utf-8"))
            meta["expires_at"] = (datetime.now(UTC) - timedelta(minutes=1)).isoformat()
            storage.put_bytes(meta_key, json.dumps(meta).encode("utf-8"))
            assert (
                alice.post(
                    f"/api/v1/uploads/{expired_upload_id}/confirm",
                    headers=alice_headers,
                ).status_code
                == 404
            )
            assert storage.exists(staging_bin_key(alice_id, expired_upload_id)) is False

            # 5. Manual retry preserves metadata and custom cover overrides + avoids duplicate rows
            assert (
                alice.patch(
                    f"/api/v1/books/{text_book_id}",
                    json={"title": "Custom Keeper Title"},
                    headers=alice_headers,
                ).status_code
                == 200
            )
            img_buf = io.BytesIO()
            Image.new("RGB", (200, 300), color=(20, 90, 180)).save(img_buf, format="PNG")
            cover_put = alice.put(
                f"/api/v1/books/{text_book_id}/cover",
                files={"file": ("custom.png", img_buf.getvalue(), "image/png")},
                headers=alice_headers,
            )
            assert cover_put.status_code == 200
            custom_cover_bytes = storage.get_bytes(
                book_cover_key(alice_id, uuid.UUID(text_book_id))
            )

            retry_resp = alice.post(
                f"/api/v1/books/{text_book_id}/retry",
                headers=alice_headers,
            )
            assert retry_resp.status_code == 202

            retried_detail = alice.get(f"/api/v1/books/{text_book_id}").json()
            assert retried_detail["processing_status"] == "READY"
            assert retried_detail["title"] == "Custom Keeper Title"
            assert (
                storage.get_bytes(book_cover_key(alice_id, uuid.UUID(text_book_id)))
                == custom_cover_bytes
            )
            with session_factory() as db:
                rows = list(
                    db.execute(
                        select(DocumentText).where(DocumentText.book_id == uuid.UUID(text_book_id))
                    )
                    .scalars()
                    .all()
                )
                assert len(rows) == 2

        # 6. Streaming byte-limit rejection on tight max_upload_bytes
        cap_app = create_app(_make_settings(database_url, storage_root, max_upload_bytes=256))
        with TestClient(cap_app) as cap_client:
            cap_csrf = _login_and_get_csrf(
                cap_client,
                email="up-alice@example.com",
                password="up-alice-passphrase-1",
            )
            too_big = cap_client.post(
                "/api/v1/uploads",
                files={"file": ("text.pdf", text_bytes, "application/pdf")},
                headers={"Origin": "http://testserver", "X-CSRF-Token": cap_csrf},
            )
            assert too_big.status_code == 413
            assert too_big.json()["error"]["code"] == "payload_too_large"

        # 7. Startup recovery resets interrupted PROCESSING book & cleans abandoned staging
        abandoned_bin = staging_bin_key(alice_id, uuid.uuid4())
        storage.put_bytes(abandoned_bin, b"abandoned")
        with session_factory() as db:
            interrupted = db.get(Book, uuid.UUID(text_book_id))
            assert interrupted is not None
            interrupted.processing_status = "PROCESSING"
            interrupted.search_available = False
            trashed = db.get(Book, uuid.UUID(override_book_id))
            assert trashed is not None
            trashed.deleted_at = datetime.now(UTC)
            trashed.processing_status = "PENDING"
            db.commit()

        recovered_app = create_app(settings)
        with TestClient(recovered_app) as rec_client:
            task = getattr(recovered_app.state, "recovery_task", None)
            if task is not None:
                # Wait briefly for in-process recovery task to complete.
                import time

                for _ in range(50):
                    if task.done():
                        break
                    time.sleep(0.05)
            assert storage.exists(abandoned_bin) is False
            rec_csrf = _login_and_get_csrf(
                rec_client,
                email="up-alice@example.com",
                password="up-alice-passphrase-1",
            )
            # Trash hides a book without stranding its processing job.
            assert rec_client.get(f"/api/v1/books/{override_book_id}").status_code == 404
            restored = rec_client.post(
                f"/api/v1/books/{override_book_id}/restore",
                headers={"Origin": "http://testserver", "X-CSRF-Token": rec_csrf},
            )
            assert restored.json()["processing_status"] == "READY"
            rec_detail = rec_client.get(f"/api/v1/books/{text_book_id}").json()
            assert rec_detail["processing_status"] == "READY"
            assert rec_detail["search_available"] is True
            assert rec_detail["title"] == "Custom Keeper Title"
    finally:
        sync_engine.dispose()
