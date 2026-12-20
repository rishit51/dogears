"""End-to-end M8 highlights and bookmarks integration tests against PostgreSQL."""

from __future__ import annotations

import asyncio
import io
import uuid
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, delete, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.orm import sessionmaker

from app.cli import run_cli
from app.core.config import Settings
from app.core.errors import AppError
from app.main import create_app
from app.models.document import DocumentText
from app.models.library import Book
from app.schemas.annotations import (
    BookmarkItem,
    CreateBookmarkRequest,
    CreateHighlightRequest,
    HighlightItem,
)
from app.services.annotations import create_bookmark, create_highlight

FIXTURES_DIR = Path(__file__).resolve().parents[2] / "tests" / "fixtures"


def _make_settings(database_url: str, storage_root: Path, **overrides: object) -> Settings:
    storage_root.mkdir(parents=True, exist_ok=True)
    params: dict[str, object] = {
        "_env_file": None,
        "database_url": database_url,
        "storage_root": storage_root,
        "cookie_secure": False,
        "secret_key": "annotations-integration-secret-key-min-32-chars",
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


def _build_two_chapter_epub() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("mimetype", "application/epub+zip")
        zf.writestr(
            "META-INF/container.xml",
            """<?xml version="1.0" encoding="utf-8"?>
            <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
              <rootfiles>
                <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
              </rootfiles>
            </container>""",
        )
        zf.writestr(
            "OEBPS/content.opf",
            """<?xml version="1.0" encoding="utf-8"?>
            <package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
              <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
                <dc:identifier id="uid">m8-two-ch</dc:identifier>
                <dc:title>Two Chapters</dc:title>
                <dc:language>en</dc:language>
              </metadata>
              <manifest>
                <item id="nav" href="nav.xhtml"
                      media-type="application/xhtml+xml" properties="nav"/>
                <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
                <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
              </manifest>
              <spine>
                <itemref idref="c1"/>
                <itemref idref="c2"/>
              </spine>
            </package>""",
        )
        zf.writestr(
            "OEBPS/nav.xhtml",
            """<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
            <body><nav epub:type="toc"><ol>
              <li><a href="ch1.xhtml">Chapter One</a></li>
              <li><a href="ch2.xhtml">Chapter Two</a></li>
            </ol></nav></body></html>""",
        )
        zf.writestr(
            "OEBPS/ch1.xhtml",
            "<html xmlns='http://www.w3.org/1999/xhtml'>"
            "<body><h1 id='h1'>Chapter One</h1>"
            "<p id='p1'>First passage across chapters.</p></body></html>",
        )
        zf.writestr(
            "OEBPS/ch2.xhtml",
            "<html xmlns='http://www.w3.org/1999/xhtml'>"
            "<body><h1 id='h2'>Chapter Two</h1>"
            "<p id='p2'>Continuation in second chapter.</p></body></html>",
        )
    return buf.getvalue()


async def _run_concurrent_highlight_creates(
    database_url: str,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    payloads: list[CreateHighlightRequest],
) -> list[HighlightItem | AppError]:
    engine = create_async_engine(database_url)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    try:
        barrier = asyncio.Barrier(len(payloads))

        async def _worker(payload: CreateHighlightRequest) -> HighlightItem | AppError:
            async with session_factory() as db:
                await barrier.wait()
                try:
                    return await create_highlight(
                        db,
                        user_id=user_id,
                        book_id=book_id,
                        payload=payload,
                    )
                except AppError as exc:
                    return exc

        return list(await asyncio.gather(*[_worker(p) for p in payloads]))
    finally:
        await engine.dispose()


async def _run_concurrent_bookmark_creates(
    database_url: str,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    payloads: list[CreateBookmarkRequest],
) -> list[BookmarkItem | AppError]:
    engine = create_async_engine(database_url)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    try:
        barrier = asyncio.Barrier(len(payloads))

        async def _worker(payload: CreateBookmarkRequest) -> BookmarkItem | AppError:
            async with session_factory() as db:
                await barrier.wait()
                try:
                    return await create_bookmark(
                        db,
                        user_id=user_id,
                        book_id=book_id,
                        payload=payload,
                    )
                except AppError as exc:
                    return exc

        return list(await asyncio.gather(*[_worker(p) for p in payloads]))
    finally:
        await engine.dispose()


def test_m8_annotations_bookmarks_concurrency_filters_and_lifecycle_postgres(
    migrated_test_db: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Verify M8 highlights/bookmarks, concurrent overlap, uniqueness, filtering, and survival."""
    database_url = migrated_test_db
    storage_root = tmp_path / "m8_data"
    settings = _make_settings(database_url, storage_root)
    sync_engine = create_engine(database_url)
    session_factory = sessionmaker(bind=sync_engine, expire_on_commit=False)

    try:
        assert (
            run_cli(
                [
                    "create-user",
                    "--email",
                    "m8_alice@example.com",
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
                    "m8_bob@example.com",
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
                    email="m8_alice@example.com",
                    password="alice-pass-long-123",
                ),
            }
            _login_and_get_csrf(
                bob,
                email="m8_bob@example.com",
                password="bob-pass-long-456",
            )
            alice_id = uuid.UUID(alice.get("/api/v1/me").json()["id"])

            # Upload real text.pdf, reflow.epub, and multi-spine EPUB.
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
                files={"file": ("two.epub", _build_two_chapter_epub(), "application/epub+zip")},
                headers=alice_headers,
            )
            assert epub_up.status_code == 202
            epub_book_id = uuid.UUID(epub_up.json()["book_id"])

            # Uploaded fixtures process inline in TestClient.
            pdf_detail = alice.get(f"/api/v1/books/{pdf_book_id}").json()
            assert pdf_detail["processing_status"] in {"READY", "READY_WITH_WARNINGS"}
            assert pdf_detail["page_count"] >= 2

            # CSRF check on unsafe method without token -> 403
            no_csrf = alice.post(
                f"/api/v1/books/{pdf_book_id}/bookmarks",
                json={"position": {"kind": "pdf", "page_index": 0}},
                headers={"Origin": "http://testserver"},
            )
            assert no_csrf.status_code == 403

            # Owner isolation -> Bob receives 404 on Alice's books.
            assert bob.get(f"/api/v1/books/{pdf_book_id}/highlights").status_code == 404
            assert bob.get(f"/api/v1/books/{pdf_book_id}/bookmarks").status_code == 404

            # Format mismatch & page out of bounds -> 422
            bad_fmt = alice.post(
                f"/api/v1/books/{pdf_book_id}/highlights",
                json={
                    "selected_text": "Wrong format",
                    "color": "yellow",
                    "anchor": {
                        "kind": "epub",
                        "start_spine_ref": "OEBPS/ch1.xhtml",
                        "end_spine_ref": "OEBPS/ch1.xhtml",
                        "start_anchor": "v1:res:#p1:0:0.000000",
                        "end_anchor": "v1:res:#p1:10:0.500000",
                        "start_offset": 0,
                        "end_offset": 10,
                    },
                },
                headers=alice_headers,
            )
            assert bad_fmt.status_code == 422

            oob_pdf = alice.post(
                f"/api/v1/books/{pdf_book_id}/bookmarks",
                json={"position": {"kind": "pdf", "page_index": pdf_detail["page_count"] + 5}},
                headers=alice_headers,
            )
            assert oob_pdf.status_code == 422

            # 1. PDF Highlight CRUD, cross-page highlight, overlap, and comment deletion
            hl1_resp = alice.post(
                f"/api/v1/books/{pdf_book_id}/highlights",
                json={
                    "selected_text": "Chapter 1 passage across page break",
                    "color": "yellow",
                    "comment": "Initial note on signal",
                    "anchor": {
                        "kind": "pdf",
                        "start_page_index": 0,
                        "end_page_index": 1,
                        "rects": [
                            {"page_index": 0, "x": 0.1, "y": 0.85, "width": 0.75, "height": 0.03},
                            {"page_index": 1, "x": 0.1, "y": 0.12, "width": 0.45, "height": 0.03},
                        ],
                        "prefix_context": "Before cross page ",
                        "suffix_context": " after break.",
                    },
                },
                headers=alice_headers,
            )
            assert hl1_resp.status_code == 201
            hl1 = hl1_resp.json()
            assert hl1["color"] == "yellow"
            assert hl1["comment"] == "Initial note on signal"

            # Overlapping highlight on page 1 -> 409 highlight_overlap with existing_highlight_id
            hl_overlap = alice.post(
                f"/api/v1/books/{pdf_book_id}/highlights",
                json={
                    "selected_text": "Overlap text",
                    "color": "pink",
                    "anchor": {
                        "kind": "pdf",
                        "start_page_index": 1,
                        "end_page_index": 1,
                        "rects": [
                            {"page_index": 1, "x": 0.2, "y": 0.125, "width": 0.3, "height": 0.025}
                        ],
                    },
                },
                headers=alice_headers,
            )
            assert hl_overlap.status_code == 409
            assert hl_overlap.json()["error"]["code"] == "highlight_overlap"
            assert hl_overlap.json()["error"]["existing_highlight_id"] == hl1["id"]

            # Non-overlapping highlight below on page 1 -> 201
            hl2_resp = alice.post(
                f"/api/v1/books/{pdf_book_id}/highlights",
                json={
                    "selected_text": "Key observatory theorem",
                    "color": "mint",
                    "comment": "Verify derivation",
                    "anchor": {
                        "kind": "pdf",
                        "start_page_index": 1,
                        "end_page_index": 1,
                        "rects": [
                            {"page_index": 1, "x": 0.1, "y": 0.30, "width": 0.6, "height": 0.03}
                        ],
                    },
                },
                headers=alice_headers,
            )
            assert hl2_resp.status_code == 201
            hl2 = hl2_resp.json()

            # Third highlight (lavender, no comment)
            hl3_resp = alice.post(
                f"/api/v1/books/{pdf_book_id}/highlights",
                json={
                    "selected_text": "Final summary sentence",
                    "color": "lavender",
                    "anchor": {
                        "kind": "pdf",
                        "start_page_index": 1,
                        "end_page_index": 1,
                        "rects": [
                            {"page_index": 1, "x": 0.1, "y": 0.50, "width": 0.5, "height": 0.03}
                        ],
                    },
                },
                headers=alice_headers,
            )
            assert hl3_resp.status_code == 201
            hl3 = hl3_resp.json()

            # Recolor hl1 without losing comment, then edit & delete comment
            recolor = alice.patch(
                f"/api/v1/books/{pdf_book_id}/highlights/{hl1['id']}",
                json={"color": "orange"},
                headers=alice_headers,
            )
            assert recolor.status_code == 200
            assert recolor.json()["color"] == "orange"
            assert recolor.json()["comment"] == "Initial note on signal"

            del_comment = alice.patch(
                f"/api/v1/books/{pdf_book_id}/highlights/{hl1['id']}",
                json={"comment": None},
                headers=alice_headers,
            )
            assert del_comment.status_code == 200
            assert del_comment.json()["comment"] is None
            assert del_comment.json()["color"] == "orange"

            # Filters (color, text/comment q), sorting, and cursor pagination
            by_color = alice.get(f"/api/v1/books/{pdf_book_id}/highlights?color=orange").json()
            assert [h["id"] for h in by_color["items"]] == [hl1["id"]]

            by_comment_q = alice.get(f"/api/v1/books/{pdf_book_id}/highlights?q=derivation").json()
            assert [h["id"] for h in by_comment_q["items"]] == [hl2["id"]]

            by_text_q = alice.get(f"/api/v1/books/{pdf_book_id}/highlights?q=summary").json()
            assert [h["id"] for h in by_text_q["items"]] == [hl3["id"]]

            # Cursor paging (limit=2 -> 2 pages, no duplicates)
            p1 = alice.get(
                f"/api/v1/books/{pdf_book_id}/highlights?sort=created_asc&limit=2"
            ).json()
            assert len(p1["items"]) == 2
            assert p1["next_cursor"] is not None
            p2 = alice.get(
                f"/api/v1/books/{pdf_book_id}/highlights?sort=created_asc&limit=2&cursor={p1['next_cursor']}"
            ).json()
            assert len(p2["items"]) == 1
            assert p2["next_cursor"] is None
            assert [x["id"] for x in p1["items"] + p2["items"]] == [hl1["id"], hl2["id"], hl3["id"]]

            # Invalid cursor sort mismatch -> 400
            bad_cursor = alice.get(
                f"/api/v1/books/{pdf_book_id}/highlights?sort=created_desc&cursor={p1['next_cursor']}"
            )
            assert bad_cursor.status_code == 400
            assert bad_cursor.json()["error"]["code"] == "invalid_cursor"

            # Delete hl3 -> 204, gone afterwards
            assert (
                alice.delete(
                    f"/api/v1/books/{pdf_book_id}/highlights/{hl3['id']}",
                    headers=alice_headers,
                ).status_code
                == 204
            )
            assert (
                alice.delete(
                    f"/api/v1/books/{pdf_book_id}/highlights/{hl3['id']}",
                    headers=alice_headers,
                ).status_code
                == 404
            )

            # 2. True simultaneous overlapping creates -> strictly 1 succeeds, 1 returns 409
            req_race_a = CreateHighlightRequest.model_validate(
                {
                    "selected_text": "Race highlight A",
                    "color": "yellow",
                    "anchor": {
                        "kind": "pdf",
                        "start_page_index": 0,
                        "end_page_index": 0,
                        "rects": [
                            {"page_index": 0, "x": 0.1, "y": 0.2, "width": 0.5, "height": 0.04}
                        ],
                    },
                }
            )
            req_race_b = CreateHighlightRequest.model_validate(
                {
                    "selected_text": "Race highlight B",
                    "color": "pink",
                    "anchor": {
                        "kind": "pdf",
                        "start_page_index": 0,
                        "end_page_index": 0,
                        "rects": [
                            {"page_index": 0, "x": 0.3, "y": 0.21, "width": 0.5, "height": 0.04}
                        ],
                    },
                }
            )
            race_results = asyncio.run(
                _run_concurrent_highlight_creates(
                    database_url,
                    user_id=alice_id,
                    book_id=pdf_book_id,
                    payloads=[req_race_a, req_race_b],
                )
            )
            created_winners = [r for r in race_results if isinstance(r, HighlightItem)]
            conflict_errors = [r for r in race_results if isinstance(r, AppError)]
            assert len(created_winners) == 1
            assert len(conflict_errors) == 1
            assert conflict_errors[0].status_code == 409
            assert conflict_errors[0].code == "highlight_overlap"
            assert conflict_errors[0].extra == {"existing_highlight_id": str(created_winners[0].id)}

            # 3. EPUB cross-spine highlights & overlap via manifest & source references
            manifest = alice.get(f"/api/v1/books/{epub_book_id}/manifest").json()
            c1_item, c2_item = manifest["spine"][0], manifest["spine"][1]
            c1_res = c1_item["resource_id"]
            c2_res = c2_item["resource_id"]

            epub_cross_resp = alice.post(
                f"/api/v1/books/{epub_book_id}/highlights",
                json={
                    "selected_text": "First passage Continuation in",
                    "color": "mint",
                    "anchor": {
                        "kind": "epub",
                        "start_spine_ref": c1_res,
                        "end_spine_ref": c2_res,
                        "start_anchor": f"v1:{c1_res}:#p1:15:0.5",
                        "end_anchor": f"v1:{c2_res}:#p2:12:0.4",
                        "start_offset": 15,
                        "end_offset": 12,
                    },
                },
                headers=alice_headers,
            )
            assert epub_cross_resp.status_code == 201
            epub_cross = epub_cross_resp.json()
            # Canonicalized source_reference and 6-decimal anchors stored
            assert epub_cross["anchor"]["start_spine_ref"] == c1_item["source_reference"]
            assert epub_cross["anchor"]["end_spine_ref"] == c2_item["source_reference"]
            assert epub_cross["anchor"]["start_anchor"] == (
                f"v1:{c1_item['source_reference']}:#p1:15:0.500000"
            )

            # Unknown or mismatched EPUB spine references rejected -> 422
            bad_epub_hl = alice.post(
                f"/api/v1/books/{epub_book_id}/highlights",
                json={
                    "selected_text": "Unknown spine",
                    "color": "yellow",
                    "anchor": {
                        "kind": "epub",
                        "start_spine_ref": "OEBPS/nonexistent.xhtml",
                        "end_spine_ref": "OEBPS/nonexistent.xhtml",
                        "start_anchor": "v1:OEBPS/nonexistent.xhtml:#p1:0:0.000000",
                        "end_anchor": "v1:OEBPS/nonexistent.xhtml:#p1:5:0.100000",
                        "start_offset": 0,
                        "end_offset": 5,
                    },
                },
                headers=alice_headers,
            )
            assert bad_epub_hl.status_code == 422

            mismatch_epub_hl = alice.post(
                f"/api/v1/books/{epub_book_id}/highlights",
                json={
                    "selected_text": "Mismatched v1 spine",
                    "color": "yellow",
                    "anchor": {
                        "kind": "epub",
                        "start_spine_ref": c1_res,
                        "end_spine_ref": c1_res,
                        "start_anchor": f"v1:{c2_res}:#p1:0:0.000000",
                        "end_anchor": f"v1:{c1_res}:#p1:5:0.100000",
                        "start_offset": 0,
                        "end_offset": 5,
                    },
                },
                headers=alice_headers,
            )
            assert mismatch_epub_hl.status_code == 422

            # Overlapping highlight in ch2 using source_reference instead of resource_id
            epub_overlap = alice.post(
                f"/api/v1/books/{epub_book_id}/highlights",
                json={
                    "selected_text": "Chapter Two overlap",
                    "color": "orange",
                    "anchor": {
                        "kind": "epub",
                        "start_spine_ref": c2_item["source_reference"],
                        "end_spine_ref": c2_item["source_reference"],
                        "start_anchor": f"v1:{c2_res}:#h2:0:0.000000",
                        "end_anchor": f"v1:{c2_res}:#h2:10:0.200000",
                        "start_offset": 0,
                        "end_offset": 10,
                    },
                },
                headers=alice_headers,
            )
            assert epub_overlap.status_code == 409
            assert epub_overlap.json()["error"]["existing_highlight_id"] == epub_cross["id"]

            # 4. Canonical Bookmarks & Simultaneous Duplicate Prevention
            bm1_resp = alice.post(
                f"/api/v1/books/{pdf_book_id}/bookmarks",
                json={
                    "name": "Observatory Page 1",
                    "position": {"kind": "pdf", "page_index": 0, "offset_ratio": 0.15},
                },
                headers=alice_headers,
            )
            assert bm1_resp.status_code == 201
            bm1 = bm1_resp.json()
            # Stored canonical PDF position strips offset_ratio
            assert bm1["position"] == {"kind": "pdf", "page_index": 0}

            # Same PDF page with different offset_ratio & name -> 409 duplicate_bookmark
            bm_dup = alice.post(
                f"/api/v1/books/{pdf_book_id}/bookmarks",
                json={
                    "name": "Different name",
                    "position": {"kind": "pdf", "page_index": 0, "offset_ratio": 0.92},
                },
                headers=alice_headers,
            )
            assert bm_dup.status_code == 409
            assert bm_dup.json()["error"]["code"] == "duplicate_bookmark"
            assert bm_dup.json()["error"]["existing_bookmark_id"] == bm1["id"]

            # True simultaneous duplicate EPUB bookmark creates across resource_id/source_reference
            c1_src = c1_item["source_reference"]
            epub_bm_a = CreateBookmarkRequest.model_validate(
                {
                    "name": "Phone Bookmark",
                    "position": {
                        "kind": "epub",
                        "spine_ref": c1_res,
                        "anchor": f"v1:{c1_res}:#p1:12:0.4",
                        "page_index": 2,
                        "page_count": 8,
                    },
                }
            )
            epub_bm_b = CreateBookmarkRequest.model_validate(
                {
                    "name": "Desktop Bookmark",
                    "position": {
                        "kind": "epub",
                        "spine_ref": c1_src,
                        "anchor": f"v1:{c1_src}:#p1:12:0.400000",
                        "page_index": 0,
                        "page_count": 2,
                    },
                }
            )
            bm_race = asyncio.run(
                _run_concurrent_bookmark_creates(
                    database_url,
                    user_id=alice_id,
                    book_id=epub_book_id,
                    payloads=[epub_bm_a, epub_bm_b],
                )
            )
            bm_winners = [r for r in bm_race if isinstance(r, BookmarkItem)]
            bm_conflicts = [r for r in bm_race if isinstance(r, AppError)]
            assert len(bm_winners) == 1
            assert len(bm_conflicts) == 1
            assert bm_conflicts[0].code == "duplicate_bookmark"
            assert bm_conflicts[0].extra == {"existing_bookmark_id": str(bm_winners[0].id)}
            assert bm_winners[0].position.model_dump() == {
                "kind": "epub",
                "spine_ref": c1_src,
                "anchor": f"v1:{c1_src}:#p1:12:0.400000",
            }

            # Unknown bookmark spine_ref rejected -> 422
            bad_epub_bm = alice.post(
                f"/api/v1/books/{epub_book_id}/bookmarks",
                json={
                    "position": {
                        "kind": "epub",
                        "spine_ref": "OEBPS/missing.xhtml",
                        "anchor": "#p1",
                    }
                },
                headers=alice_headers,
            )
            assert bad_epub_bm.status_code == 422

            # Manifest fallback without document_text: delete document_text rows and verify
            # cross-spine overlap prevention, alias uniqueness, and unknown-ref rejection.
            with session_factory() as sync_db:
                sync_db.execute(delete(DocumentText).where(DocumentText.book_id == epub_book_id))
                sync_db.commit()

            assert (
                alice.post(
                    f"/api/v1/books/{epub_book_id}/highlights",
                    json={
                        "selected_text": "Overlap without document_text",
                        "color": "lavender",
                        "anchor": {
                            "kind": "epub",
                            "start_spine_ref": (c2_src := c2_item["source_reference"]),
                            "end_spine_ref": c2_src,
                            "start_anchor": f"v1:{c2_src}:#h2:0:0.0",
                            "end_anchor": f"v1:{c2_src}:#h2:8:0.2",
                            "start_offset": 0,
                            "end_offset": 8,
                        },
                    },
                    headers=alice_headers,
                ).status_code
                == 409
            )
            assert (
                alice.post(
                    f"/api/v1/books/{epub_book_id}/bookmarks",
                    json={
                        "position": {
                            "kind": "epub",
                            "spine_ref": c1_res,
                            "anchor": f"v1:{c1_res}:#p1:12:0.400000",
                        }
                    },
                    headers=alice_headers,
                ).status_code
                == 409
            )
            assert (
                alice.post(
                    f"/api/v1/books/{epub_book_id}/bookmarks",
                    json={
                        "position": {
                            "kind": "epub",
                            "spine_ref": "OEBPS/unknown-after-delete.xhtml",
                            "anchor": "#p1",
                        }
                    },
                    headers=alice_headers,
                ).status_code
                == 422
            )

            # Bookmark PATCH label, filter, paging, and DELETE
            bm_patch = alice.patch(
                f"/api/v1/books/{pdf_book_id}/bookmarks/{bm1['id']}",
                json={"name": "Renamed Bookmark"},
                headers=alice_headers,
            )
            assert bm_patch.status_code == 200
            assert bm_patch.json()["name"] == "Renamed Bookmark"

            bm2_resp = alice.post(
                f"/api/v1/books/{pdf_book_id}/bookmarks",
                json={
                    "name": "Second Page Marker",
                    "position": {"kind": "pdf", "page_index": 1},
                },
                headers=alice_headers,
            )
            assert bm2_resp.status_code == 201
            bm2 = bm2_resp.json()

            assert [
                b["id"]
                for b in alice.get(f"/api/v1/books/{pdf_book_id}/bookmarks?q=Renamed").json()[
                    "items"
                ]
            ] == [bm1["id"]]

            bm_p1 = alice.get(
                f"/api/v1/books/{pdf_book_id}/bookmarks?sort=created_asc&limit=1"
            ).json()
            assert [b["id"] for b in bm_p1["items"]] == [bm1["id"]]
            assert bm_p1["next_cursor"] is not None
            bm_p2 = alice.get(
                f"/api/v1/books/{pdf_book_id}/bookmarks?sort=created_asc&limit=1&cursor={bm_p1['next_cursor']}"
            ).json()
            assert [b["id"] for b in bm_p2["items"]] == [bm2["id"]]
            assert bm_p2["next_cursor"] is None

            assert (
                alice.delete(
                    f"/api/v1/books/{pdf_book_id}/bookmarks/{bm2['id']}",
                    headers=alice_headers,
                ).status_code
                == 204
            )

            # 5. Survival across progress reset, folder move, trash (404 while trashed), and restore
            prog_save = alice.put(
                f"/api/v1/books/{pdf_book_id}/progress",
                json={
                    "expected_version": 0,
                    "current_position": {"kind": "pdf", "page_index": 1, "offset_ratio": 0.5},
                    "current_progress": 50.0,
                },
                headers=alice_headers,
            )
            assert prog_save.status_code == 200
            reset_resp = alice.post(
                f"/api/v1/books/{pdf_book_id}/progress/reset",
                json={"expected_version": 1},
                headers=alice_headers,
            )
            assert reset_resp.status_code == 200

            folder = alice.post(
                "/api/v1/folders",
                json={"name": "Annotated", "parent_id": None},
                headers=alice_headers,
            )
            assert folder.status_code == 201
            assert (
                alice.post(
                    "/api/v1/moves",
                    json={
                        "book_ids": [str(pdf_book_id)],
                        "folder_ids": [],
                        "destination_id": folder.json()["id"],
                    },
                    headers=alice_headers,
                ).status_code
                == 200
            )
            assert (
                alice.delete(f"/api/v1/books/{pdf_book_id}", headers=alice_headers).status_code
                == 204
            )
            assert alice.get(f"/api/v1/books/{pdf_book_id}/highlights").status_code == 404
            assert alice.get(f"/api/v1/books/{pdf_book_id}/bookmarks").status_code == 404

            assert (
                alice.post(
                    f"/api/v1/books/{pdf_book_id}/restore",
                    headers=alice_headers,
                ).status_code
                == 200
            )
            restored_highlights = alice.get(f"/api/v1/books/{pdf_book_id}/highlights").json()[
                "items"
            ]
            restored_bookmarks = alice.get(f"/api/v1/books/{pdf_book_id}/bookmarks").json()["items"]
            assert len(restored_highlights) == 3  # hl1, hl2, and winner of race
            assert [b["id"] for b in restored_bookmarks] == [bm1["id"]]

            # Sanity check DB still references the exact same book row
            with session_factory() as sync_db:
                row = sync_db.scalar(select(Book).where(Book.id == pdf_book_id))
                assert row is not None
                assert row.folder_id == uuid.UUID(folder.json()["id"])
    finally:
        for cleanup_email in ("m8_alice@example.com", "m8_bob@example.com"):
            run_cli(
                ["delete-user", "--email", cleanup_email, "--yes"],
                settings=settings,
                engine=sync_engine,
            )
        capsys.readouterr()
        sync_engine.dispose()
