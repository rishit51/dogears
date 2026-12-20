"""End-to-end M3 library, folders, moves, trash, isolation, and storage integration tests."""

from __future__ import annotations

import hashlib
import json
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.cli import run_cli
from app.core.config import Settings
from app.main import create_app
from app.models.library import Book, Folder
from app.services.library import purge_expired_trash
from app.services.storage import (
    LocalStorageBackend,
    StorageUnavailableError,
    book_cover_key,
    book_original_key,
)


def _make_settings(database_url: str, storage_root: Path, **overrides: object) -> Settings:
    storage_root.mkdir(parents=True, exist_ok=True)
    params: dict[str, object] = {
        "_env_file": None,
        "database_url": database_url,
        "storage_root": storage_root,
        "cookie_secure": False,
        "secret_key": "library-integration-secret-key-at-least-32-chars",
        "login_rate_limit_max_attempts": 10,
        "login_rate_limit_ip_max_attempts": 100,
        "log_json": True,
    }
    params.update(overrides)
    return Settings(**params)  # type: ignore[arg-type]


def _login_and_get_csrf(
    client: TestClient,
    *,
    email: str,
    password: str,
) -> tuple[dict[str, Any], str]:
    pre_csrf = client.get("/api/v1/auth/csrf").json()["token"]
    login_resp = client.post(
        "/api/v1/auth/login",
        json={"email": email, "password": password},
        headers={"Origin": "http://testserver", "X-CSRF-Token": pre_csrf},
    )
    assert login_resp.status_code == 200
    csrf_token = client.get("/api/v1/auth/csrf").json()["token"]
    return login_resp.json(), csrf_token


def _seed_book(
    session: Session,
    storage: LocalStorageBackend,
    *,
    user_id: uuid.UUID,
    folder_id: uuid.UUID | None,
    title: str,
    original_filename: str,
    author: str | None = None,
    book_format: str = "PDF",
    processing_status: str = "READY",
    has_cover: bool = False,
    content_bytes: bytes = b"%PDF-1.4\nfixture-bytes",
    cover_bytes: bytes = b"RIFFWEBPCOVER",
    created_at: datetime | None = None,
) -> Book:
    book_id = uuid.uuid4()
    now = created_at or datetime.now(UTC)
    orig_key = book_original_key(user_id, book_id, book_format)
    storage.put_bytes(orig_key, content_bytes, content_type="application/pdf")
    if has_cover:
        storage.put_bytes(
            book_cover_key(user_id, book_id),
            cover_bytes,
            content_type="image/webp",
        )

    book = Book(
        id=book_id,
        user_id=user_id,
        folder_id=folder_id,
        title=title,
        original_filename=original_filename,
        author=author,
        format=book_format,
        page_count=12 if book_format == "PDF" else None,
        file_size_bytes=len(content_bytes),
        checksum=hashlib.sha256(content_bytes).hexdigest(),
        has_cover=has_cover,
        search_available=(processing_status == "READY"),
        processing_status=processing_status,
        metadata_overrides={},
        created_at=now,
        updated_at=now,
    )
    session.add(book)
    session.commit()
    session.refresh(book)
    return book


def test_m3_library_folders_moves_trash_isolation_and_storage(
    migrated_test_db: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Exercise M3 folders, books, atomic moves, trash, isolation, and local storage."""
    database_url = migrated_test_db
    storage_root = tmp_path / "library_data"
    settings = _make_settings(database_url, storage_root)
    storage = LocalStorageBackend(storage_root)
    sync_engine = create_engine(database_url)
    session_factory = sessionmaker(bind=sync_engine, expire_on_commit=False)

    try:
        assert (
            run_cli(
                [
                    "create-user",
                    "--email",
                    "lib-alice@example.com",
                    "--display-name",
                    "Library Alice",
                    "--password",
                    "lib-alice-passphrase-1",
                ],
                settings=settings,
                engine=sync_engine,
            )
            == 0
        )
        alice_id = uuid.UUID(json.loads(capsys.readouterr().out.strip().splitlines()[-1])["id"])

        assert (
            run_cli(
                [
                    "create-user",
                    "--email",
                    "lib-bob@example.com",
                    "--display-name",
                    "Library Bob",
                    "--password",
                    "lib-bob-passphrase-1",
                ],
                settings=settings,
                engine=sync_engine,
            )
            == 0
        )
        bob_id = uuid.UUID(json.loads(capsys.readouterr().out.strip().splitlines()[-1])["id"])

        app = create_app(settings)
        with TestClient(app) as alice, TestClient(app) as bob:
            _, alice_csrf = _login_and_get_csrf(
                alice,
                email="lib-alice@example.com",
                password="lib-alice-passphrase-1",
            )
            _, bob_csrf = _login_and_get_csrf(
                bob,
                email="lib-bob@example.com",
                password="lib-bob-passphrase-1",
            )
            alice_headers = {"Origin": "http://testserver", "X-CSRF-Token": alice_csrf}
            bob_headers = {"Origin": "http://testserver", "X-CSRF-Token": bob_csrf}

            # 1. Folder creation, root uniqueness ignoring case, and omitted parent_id -> root
            f_scifi = alice.post(
                "/api/v1/folders",
                json={"name": "Sci-Fi", "parent_id": None},
                headers=alice_headers,
            )
            assert f_scifi.status_code == 201
            scifi_id = f_scifi.json()["id"]

            # Case-insensitive root collision -> 409
            dup_root = alice.post(
                "/api/v1/folders",
                json={"name": "sci-fi", "parent_id": None},
                headers=alice_headers,
            )
            assert dup_root.status_code == 409
            assert dup_root.json()["error"]["code"] == "folder_name_conflict"

            f_archive = alice.post(
                "/api/v1/folders",
                json={"name": "Archive", "parent_id": None},
                headers=alice_headers,
            ).json()
            archive_id = f_archive["id"]

            # Nested folders under Sci-Fi
            f_classics = alice.post(
                "/api/v1/folders",
                json={"name": "Classics", "parent_id": scifi_id},
                headers=alice_headers,
            ).json()
            classics_id = f_classics["id"]

            f_deep = alice.post(
                "/api/v1/folders",
                json={"name": "Deep", "parent_id": classics_id},
                headers=alice_headers,
            ).json()
            deep_id = f_deep["id"]

            # GET /folders with parent_id omitted returns ONLY root folders
            root_folders_omitted = alice.get("/api/v1/folders")
            assert root_folders_omitted.status_code == 200
            assert [f["name"] for f in root_folders_omitted.json()["items"]] == [
                "Archive",
                "Sci-Fi",
            ]
            # GET /folders?parent_id=root matches omitted parent_id
            root_folders_explicit = alice.get("/api/v1/folders?parent_id=root")
            assert root_folders_explicit.json() == root_folders_omitted.json()

            # GET /folders?parent_id=<uuid> returns direct children
            scifi_children = alice.get(f"/api/v1/folders?parent_id={scifi_id}").json()
            assert [f["name"] for f in scifi_children["items"]] == ["Classics"]

            # Bob can create his own "Sci-Fi" root folder, and cannot access Alice's folders
            bob_scifi = bob.post(
                "/api/v1/folders",
                json={"name": "Sci-Fi", "parent_id": None},
                headers=bob_headers,
            )
            assert bob_scifi.status_code == 201
            assert bob.get(f"/api/v1/folders?parent_id={scifi_id}").status_code == 404
            assert (
                bob.post(
                    "/api/v1/folders",
                    json={"name": "Sub", "parent_id": scifi_id},
                    headers=bob_headers,
                ).status_code
                == 404
            )
            assert (
                bob.patch(
                    f"/api/v1/folders/{scifi_id}",
                    json={"name": "Hijacked"},
                    headers=bob_headers,
                ).status_code
                == 404
            )
            assert bob.delete(f"/api/v1/folders/{scifi_id}", headers=bob_headers).status_code == 404

            # 2. Seed books with real private storage assets
            t0 = datetime.now(UTC) - timedelta(minutes=10)
            with session_factory() as db:
                book_dune = _seed_book(
                    db,
                    storage,
                    user_id=alice_id,
                    folder_id=None,
                    title="Dune",
                    original_filename="dune-1965.pdf",
                    author="Frank Herbert",
                    has_cover=True,
                    content_bytes=b"ORIGINAL-DUNE-BYTES",
                    cover_bytes=b"DUNE-WEBP-COVER",
                    created_at=t0,
                )
                book_solaris = _seed_book(
                    db,
                    storage,
                    user_id=alice_id,
                    folder_id=uuid.UUID(scifi_id),
                    title="Solaris",
                    original_filename="solaris_scan.epub",
                    author="Stanislaw Lem",
                    book_format="EPUB",
                    processing_status="READY_WITH_WARNINGS",
                    has_cover=False,
                    content_bytes=b"ORIGINAL-SOLARIS-EPUB",
                    created_at=t0 + timedelta(minutes=1),
                )
                book_bob = _seed_book(
                    db,
                    storage,
                    user_id=bob_id,
                    folder_id=None,
                    title="Bob Secret Book",
                    original_filename="bob-secret.pdf",
                    author="Bob",
                    has_cover=True,
                    cover_bytes=b"BOB-WEBP-COVER",
                    created_at=t0 + timedelta(minutes=2),
                )

            # 3. Home sort=last_read returns empty cleanly until M7 progress exists
            last_read_resp = alice.get("/api/v1/books?sort=last_read&limit=1")
            assert last_read_resp.status_code == 200
            assert last_read_resp.json() == {"items": [], "next_cursor": None}
            assert alice.get("/api/v1/books?sort=unknown").status_code == 422

            # 4. Book listing, folder filtering, metadata search, detail, cover, and isolation
            all_books = alice.get("/api/v1/books").json()
            assert [b["title"] for b in all_books["items"]] == ["Solaris", "Dune"]

            root_books = alice.get("/api/v1/books?folder_id=root").json()
            assert [b["title"] for b in root_books["items"]] == ["Dune"]

            scifi_books = alice.get(f"/api/v1/books?folder_id={scifi_id}").json()
            assert [b["title"] for b in scifi_books["items"]] == ["Solaris"]

            # Metadata search matches title, author, and original_filename
            assert [b["title"] for b in alice.get("/api/v1/books?q=herbert").json()["items"]] == [
                "Dune"
            ]
            assert [
                b["title"] for b in alice.get("/api/v1/books?q=solaris_scan").json()["items"]
            ] == ["Solaris"]
            # Search % wildcard is escaped literally
            assert alice.get("/api/v1/books?q=%25").json()["items"] == []

            # Cursor pagination on books
            page1 = alice.get("/api/v1/books?limit=1").json()
            assert len(page1["items"]) == 1
            assert page1["next_cursor"] is not None
            page2 = alice.get(f"/api/v1/books?limit=1&cursor={page1['next_cursor']}").json()
            assert len(page2["items"]) == 1
            assert page2["next_cursor"] is None
            assert page1["items"][0]["id"] != page2["items"][0]["id"]

            # Cover delivery & cross-account isolation
            cover_resp = alice.get(f"/api/v1/books/{book_dune.id}/cover")
            assert cover_resp.status_code == 200
            assert cover_resp.content == b"DUNE-WEBP-COVER"
            assert cover_resp.headers["content-type"] == "image/webp"
            assert alice.get(f"/api/v1/books/{book_solaris.id}/cover").status_code == 404
            assert bob.get(f"/api/v1/books/{book_dune.id}/cover").status_code == 404
            assert bob.get(f"/api/v1/books/{book_dune.id}").status_code == 404
            assert (
                bob.patch(
                    f"/api/v1/books/{book_dune.id}",
                    json={"title": "Stolen"},
                    headers=bob_headers,
                ).status_code
                == 404
            )
            assert (
                bob.delete(f"/api/v1/books/{book_dune.id}", headers=bob_headers).status_code == 404
            )
            assert bob.get(f"/api/v1/books/{book_bob.id}/cover").content == b"BOB-WEBP-COVER"

            # Metadata edit records metadata_overrides
            patched = alice.patch(
                f"/api/v1/books/{book_dune.id}",
                json={"title": "Dune (Revised)", "description": "Arrakis chronicle"},
                headers=alice_headers,
            )
            assert patched.status_code == 200
            assert patched.json()["title"] == "Dune (Revised)"
            assert patched.json()["description"] == "Arrakis chronicle"
            with session_factory() as db:
                refreshed_dune = db.get(Book, book_dune.id)
                assert refreshed_dune is not None
                assert refreshed_dune.metadata_overrides == {"title": True, "description": True}

            # 5. Atomic bulk moves, cycle rejection, conflict rejection, and unchanged storage bytes
            # Failing batch: move book_dune AND cycle scifi -> deep -> must roll back book_dune too!
            cycle_move = alice.post(
                "/api/v1/moves",
                json={
                    "book_ids": [str(book_dune.id)],
                    "folder_ids": [scifi_id],
                    "destination_id": deep_id,
                },
                headers=alice_headers,
            )
            assert cycle_move.status_code == 409
            assert cycle_move.json()["error"]["code"] == "folder_cycle"
            # Verify book_dune stayed at root (atomic rollback)
            assert alice.get(f"/api/v1/books/{book_dune.id}").json()["folder_id"] is None

            # Failing batch: sibling name conflict ("Classics" under Archive collides)
            alice.post(
                "/api/v1/folders",
                json={"name": "classics", "parent_id": archive_id},
                headers=alice_headers,
            )
            conflict_move = alice.post(
                "/api/v1/moves",
                json={
                    "book_ids": [str(book_dune.id)],
                    "folder_ids": [classics_id],
                    "destination_id": archive_id,
                },
                headers=alice_headers,
            )
            assert conflict_move.status_code == 409
            assert conflict_move.json()["error"]["code"] == "folder_name_conflict"
            assert alice.get(f"/api/v1/books/{book_dune.id}").json()["folder_id"] is None

            # Cross-account move rejected atomically
            foreign_move = alice.post(
                "/api/v1/moves",
                json={
                    "book_ids": [str(book_dune.id)],
                    "folder_ids": [],
                    "destination_id": bob_scifi.json()["id"],
                },
                headers=alice_headers,
            )
            assert foreign_move.status_code == 404
            assert alice.get(f"/api/v1/books/{book_dune.id}").json()["folder_id"] is None

            # Valid move into deep_id preserves original bytes at canonical storage key
            dune_key = book_original_key(alice_id, book_dune.id, "PDF")
            assert storage.get_bytes(dune_key) == b"ORIGINAL-DUNE-BYTES"
            good_move = alice.post(
                "/api/v1/moves",
                json={
                    "book_ids": [str(book_dune.id)],
                    "folder_ids": [],
                    "destination_id": deep_id,
                },
                headers=alice_headers,
            )
            assert good_move.status_code == 200
            assert alice.get(f"/api/v1/books/{book_dune.id}").json()["folder_id"] == deep_id
            assert storage.get_bytes(dune_key) == b"ORIGINAL-DUNE-BYTES"

            # 6. Trash, folder deletion promotion (trashed books + suffix collisions), restore
            assert (
                alice.delete(f"/api/v1/books/{book_solaris.id}", headers=alice_headers).status_code
                == 204
            )
            # Hidden from normal endpoints & moves
            assert alice.get(f"/api/v1/books/{book_solaris.id}").status_code == 404
            assert (
                alice.post(
                    "/api/v1/moves",
                    json={
                        "book_ids": [str(book_solaris.id)],
                        "folder_ids": [],
                        "destination_id": None,
                    },
                    headers=alice_headers,
                ).status_code
                == 404
            )
            trashed_list = alice.get("/api/v1/books?trashed=true").json()
            assert [b["id"] for b in trashed_list["items"]] == [str(book_solaris.id)]

            # Create colliding folders under Sci-Fi and parent (root) to test suffix promotion:
            # Root already has "Archive". Create "Archive" and "Archive (1)" under Sci-Fi.
            f_child_a = alice.post(
                "/api/v1/folders",
                json={"name": "Archive", "parent_id": scifi_id},
                headers=alice_headers,
            ).json()
            f_child_a1 = alice.post(
                "/api/v1/folders",
                json={"name": "Archive (1)", "parent_id": scifi_id},
                headers=alice_headers,
            ).json()

            # Delete Sci-Fi: promotes Classics, Archive -> Archive (2), Archive (1),
            # and trashed Solaris -> root.
            del_scifi = alice.delete(f"/api/v1/folders/{scifi_id}", headers=alice_headers)
            assert del_scifi.status_code == 204

            with session_factory() as db:
                promoted_a = db.get(Folder, uuid.UUID(f_child_a["id"]))
                promoted_a1 = db.get(Folder, uuid.UUID(f_child_a1["id"]))
                promoted_classics = db.get(Folder, uuid.UUID(classics_id))
                promoted_solaris = db.get(Book, book_solaris.id)
                assert promoted_a is not None and promoted_a.parent_id is None
                assert promoted_a1 is not None and promoted_a1.parent_id is None
                assert promoted_a.name == "Archive (2)"
                assert promoted_a1.name == "Archive (1)"
                assert promoted_classics is not None and promoted_classics.parent_id is None
                assert promoted_solaris is not None and promoted_solaris.folder_id is None

            # Restore Solaris -> restores to its surviving parent (root)
            restored = alice.post(f"/api/v1/books/{book_solaris.id}/restore", headers=alice_headers)
            assert restored.status_code == 200
            assert restored.json()["deleted_at"] is None
            assert restored.json()["folder_id"] is None

            # 7. Expired trash (>30d) cannot be restored and is cleaned up by purge-trash
            assert (
                alice.delete(f"/api/v1/books/{book_solaris.id}", headers=alice_headers).status_code
                == 204
            )
            with session_factory() as db:
                solaris_row = db.get(Book, book_solaris.id)
                assert solaris_row is not None
                solaris_row.deleted_at = datetime.now(UTC) - timedelta(days=31)
                db.commit()

            assert (
                alice.post(
                    f"/api/v1/books/{book_solaris.id}/restore",
                    headers=alice_headers,
                ).status_code
                == 404
            )
            assert alice.get("/api/v1/books?trashed=true").json()["items"] == []

            # Interrupted storage failure during purge leaves DB row intact for retry
            solaris_key = book_original_key(alice_id, book_solaris.id, "EPUB")
            assert storage.exists(solaris_key) is True

            class _FailingDeleteStorage(LocalStorageBackend):
                def delete_prefix(self, prefix: str) -> int:
                    raise StorageUnavailableError("transient s3/disk error")

            with session_factory() as db:
                purged, failed = purge_expired_trash(
                    db,
                    _FailingDeleteStorage(storage_root),
                    retention_days=30,
                )
                assert (purged, failed) == (0, 1)
                assert db.get(Book, book_solaris.id) is not None

            # Retry via CLI purge-trash succeeds and removes both DB row and stored files
            capsys.readouterr()
            assert run_cli(["purge-trash"], settings=settings, engine=sync_engine) == 0
            purge_out = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
            assert purge_out["purged_books"] == 1
            assert purge_out["failed_books"] == 0
            assert storage.exists(solaris_key) is False
            assert storage.exists(dune_key) is True
            with session_factory() as db:
                assert db.get(Book, book_solaris.id) is None
                assert (
                    db.execute(select(Book).where(Book.id == book_dune.id)).scalar_one_or_none()
                    is not None
                )
    finally:
        sync_engine.dispose()
