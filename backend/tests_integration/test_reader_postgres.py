"""End-to-end M5/M6 PDF range, outline, EPUB manifest, and resource security tests."""

from __future__ import annotations

import io
import uuid
from pathlib import Path
from zipfile import ZipFile, ZipInfo

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from pypdf import PdfWriter
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from tests.test_storage import _InMemoryS3Client

from app.cli import run_cli
from app.core.config import Settings
from app.main import create_app
from app.models.library import Book
from app.services.storage import S3StorageBackend, book_original_key

FIXTURES_DIR = Path(__file__).resolve().parents[2] / "tests" / "fixtures"


def _make_settings(database_url: str, storage_root: Path, **overrides: object) -> Settings:
    storage_root.mkdir(parents=True, exist_ok=True)
    params: dict[str, object] = {
        "_env_file": None,
        "database_url": database_url,
        "storage_root": storage_root,
        "cookie_secure": False,
        "secret_key": "reader-integration-secret-key-at-least-32-chars",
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


def _build_pdf_with_outline() -> bytes:
    base_bytes = (FIXTURES_DIR / "text.pdf").read_bytes()
    writer = PdfWriter(clone_from=io.BytesIO(base_bytes))
    writer.add_outline_item(title="Chapter 1", page_number=0)
    writer.add_outline_item(title="Chapter 2", page_number=1)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def _build_rich_epub() -> bytes:
    png_buf = io.BytesIO()
    Image.new("RGB", (64, 64), color=(249, 115, 54)).save(png_buf, format="PNG")
    png_bytes = png_buf.getvalue()

    buf = io.BytesIO()
    with ZipFile(buf, "w") as zf:

        def add(name: str, data: str | bytes) -> None:
            zf.writestr(ZipInfo(name), data)

        add("mimetype", "application/epub+zip")
        add(
            "META-INF/container.xml",
            '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
            '<rootfiles><rootfile full-path="OEBPS/book.opf" '
            'media-type="application/oebps-package+xml"/></rootfiles></container>',
        )
        add(
            "OEBPS/book.opf",
            """<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
            <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
              <dc:identifier id="uid">rich-epub</dc:identifier>
              <dc:title>Rich EPUB Fixture</dc:title>
              <dc:creator>Fixture Author</dc:creator>
            </metadata>
            <manifest>
              <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
              <item id="ch1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
              <item id="ch2" href="Text/ch2.xhtml" media-type="application/xhtml+xml"/>
              <item id="css" href="Styles/book.css" media-type="text/css"/>
              <item id="pic" href="Images/pic.png" media-type="image/png" properties="cover-image"/>
              <item id="eviljs" href="Scripts/evil.js" media-type="application/javascript"/>
            </manifest>
            <spine>
              <itemref idref="ch1"/>
              <itemref idref="ch2"/>
            </spine>
            </package>""",
        )
        add(
            "OEBPS/nav.xhtml",
            """<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
            <body><nav epub:type="toc"><ol>
              <li><a href="Text/ch1.xhtml#start">Part One</a></li>
              <li><a href="Text/ch2.xhtml#sec2">Part Two</a></li>
            </ol></nav></body></html>""",
        )
        add(
            "OEBPS/Text/ch1.xhtml",
            """<html xmlns="http://www.w3.org/1999/xhtml">
            <head>
              <title>Part One</title>
              <script src="../Scripts/evil.js"></script>
              <script>window.pwned = true;</script>
              <link rel="stylesheet" href="https://evil.example/remote.css"/>
              <link rel="stylesheet" href="../Styles/book.css"/>
            </head>
            <body onload="alert(1)">
              <h1 id="start">Part One</h1>
              <img src="https://evil.example/pixel.png" onerror="alert(2)"/>
              <img src="../Images/pic.png" alt="Art"/>
              <p><a href="ch2.xhtml#sec2">Go to Part Two</a></p>
              <p><a href="https://example.org/reference">External ref</a></p>
              <p><a href="../../etc/passwd">Escape attempt</a></p>
              <p><a href="javascript:alert(3)">JS link</a></p>
            </body></html>""",
        )
        add(
            "OEBPS/Text/ch2.xhtml",
            """<html xmlns="http://www.w3.org/1999/xhtml">
            <head><title>Part Two</title></head>
            <body><h2 id="sec2">Part Two</h2><p>Lighthouse tide.</p></body></html>""",
        )
        add(
            "OEBPS/Styles/book.css",
            """@import url("https://evil.example/remote.css");
            body { background-image: url("../Images/pic.png"); }
            .spy { background-image: url("https://evil.example/spy.png"); }""",
        )
        add("OEBPS/Images/pic.png", png_bytes)
        add("OEBPS/Scripts/evil.js", "console.log('should never execute');")
    return buf.getvalue()


def test_m5_m6_pdf_ranges_outline_and_secure_epub_delivery_postgres(
    migrated_test_db: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Verify M5 PDF range/outline and M6 EPUB manifest/sanitization on local and S3 storage."""
    database_url = migrated_test_db
    storage_root = tmp_path / "reader_data"
    settings = _make_settings(database_url, storage_root)
    sync_engine = create_engine(database_url)
    session_factory = sessionmaker(bind=sync_engine, expire_on_commit=False)

    try:
        for email, pw in (
            ("read-alice@example.com", "read-alice-passphrase-1"),
            ("read-bob@example.com", "read-bob-passphrase-1"),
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

        pdf_bytes = _build_pdf_with_outline()
        epub_bytes = _build_rich_epub()

        app = create_app(settings)
        with TestClient(app) as alice, TestClient(app) as bob:
            alice_csrf = _login_and_get_csrf(
                alice,
                email="read-alice@example.com",
                password="read-alice-passphrase-1",
            )
            _login_and_get_csrf(
                bob,
                email="read-bob@example.com",
                password="read-bob-passphrase-1",
            )
            alice_headers = {"Origin": "http://testserver", "X-CSRF-Token": alice_csrf}

            pdf_up = alice.post(
                "/api/v1/uploads",
                files={"file": ("outlined.pdf", pdf_bytes, "application/pdf")},
                headers=alice_headers,
            )
            assert pdf_up.status_code == 202
            pdf_book_id = pdf_up.json()["book_id"]

            epub_up = alice.post(
                "/api/v1/uploads",
                files={"file": ("rich.epub", epub_bytes, "application/epub+zip")},
                headers=alice_headers,
            )
            assert epub_up.status_code == 202
            epub_book_id = epub_up.json()["book_id"]

            # 1. PDF full (200), partial (206), invalid (416), and outline
            full_pdf = alice.get(f"/api/v1/books/{pdf_book_id}/content")
            assert full_pdf.status_code == 200
            assert full_pdf.headers["accept-ranges"] == "bytes"
            assert full_pdf.headers["cache-control"] == "private, no-store"
            assert full_pdf.headers["x-content-type-options"] == "nosniff"
            assert full_pdf.content == pdf_bytes

            part_pdf = alice.get(
                f"/api/v1/books/{pdf_book_id}/content",
                headers={"Range": "bytes=0-127"},
            )
            assert part_pdf.status_code == 206
            assert part_pdf.headers["content-range"] == f"bytes 0-127/{len(pdf_bytes)}"
            assert part_pdf.content == pdf_bytes[:128]

            bad_range = alice.get(
                f"/api/v1/books/{pdf_book_id}/content",
                headers={"Range": f"bytes={len(pdf_bytes) + 10}-{len(pdf_bytes) + 50}"},
            )
            assert bad_range.status_code == 416
            assert bad_range.headers["content-range"] == f"bytes */{len(pdf_bytes)}"
            assert bad_range.json()["error"]["code"] == "range_not_satisfiable"

            pdf_outline = alice.get(f"/api/v1/books/{pdf_book_id}/outline")
            assert pdf_outline.status_code == 200
            outline_items = pdf_outline.json()["items"]
            assert [item["title"] for item in outline_items] == ["Chapter 1", "Chapter 2"]
            assert [item["page_index"] for item in outline_items] == [0, 1]

            # PDF cannot call EPUB manifest/resources, and EPUB cannot call PDF /content
            assert alice.get(f"/api/v1/books/{pdf_book_id}/manifest").status_code == 409
            assert alice.get(f"/api/v1/books/{epub_book_id}/content").status_code == 409

            # Cross-account isolation on /content, /outline, /manifest, /resources
            assert bob.get(f"/api/v1/books/{pdf_book_id}/content").status_code == 404
            assert bob.get(f"/api/v1/books/{pdf_book_id}/outline").status_code == 404
            assert bob.get(f"/api/v1/books/{epub_book_id}/manifest").status_code == 404

            # Ready-only guard: PENDING book returns 409
            with session_factory() as db:
                row = db.get(Book, uuid.UUID(pdf_book_id))
                assert row is not None
                row.processing_status = "PENDING"
                db.commit()
            assert alice.get(f"/api/v1/books/{pdf_book_id}/content").status_code == 409
            assert alice.get(f"/api/v1/books/{pdf_book_id}/outline").status_code == 409
            with session_factory() as db:
                row = db.get(Book, uuid.UUID(pdf_book_id))
                assert row is not None
                row.processing_status = "READY"
                db.commit()

            # 2. EPUB manifest & opaque resource delivery + sanitization
            manifest_resp = alice.get(f"/api/v1/books/{epub_book_id}/manifest")
            assert manifest_resp.status_code == 200
            manifest = manifest_resp.json()
            assert manifest["title"] == "Rich EPUB Fixture"
            assert manifest["author"] == "Fixture Author"
            assert len(manifest["spine"]) == 2
            assert manifest["spine"][0]["source_reference"] == "OEBPS/Text/ch1.xhtml"
            assert manifest["spine"][1]["source_reference"] == "OEBPS/Text/ch2.xhtml"

            # JavaScript item MUST NOT appear in manifest resources
            source_refs = {r["source_reference"] for r in manifest["resources"]}
            assert "OEBPS/Scripts/evil.js" not in source_refs
            assert "OEBPS/Styles/book.css" in source_refs
            assert "OEBPS/Images/pic.png" in source_refs

            # TOC resolved to opaque resource_ids
            assert len(manifest["toc"]) == 2
            ch1_res_id = manifest["spine"][0]["resource_id"]
            ch2_res_id = manifest["spine"][1]["resource_id"]
            assert manifest["toc"][0]["resource_id"] == ch1_res_id
            assert manifest["toc"][0]["fragment"] == "start"
            assert manifest["toc"][1]["resource_id"] == ch2_res_id
            assert manifest["toc"][1]["fragment"] == "sec2"

            # Independent EPUB outline matches resolved resource IDs
            epub_outline = alice.get(f"/api/v1/books/{epub_book_id}/outline").json()["items"]
            assert epub_outline[1]["resource_id"] == ch2_res_id
            assert epub_outline[1]["fragment"] == "sec2"

            # Fetch sanitized XHTML chapter 1
            ch1_resp = alice.get(manifest["spine"][0]["href"])
            assert ch1_resp.status_code == 200
            assert "script-src 'none'" in ch1_resp.headers["content-security-policy"]
            assert "connect-src 'none'" in ch1_resp.headers["content-security-policy"]
            assert ch1_resp.headers["x-content-type-options"] == "nosniff"
            assert ch1_resp.headers["cache-control"] == "private, no-store"

            ch1_html = ch1_resp.text
            assert "<script" not in ch1_html
            assert "evil.js" not in ch1_html
            assert "onload" not in ch1_html
            assert "onerror" not in ch1_html
            assert "evil.example" not in ch1_html
            assert "../../etc/passwd" not in ch1_html
            assert "javascript:" not in ch1_html

            css_entry = next(
                r for r in manifest["resources"] if r["source_reference"] == "OEBPS/Styles/book.css"
            )
            pic_entry = next(
                r for r in manifest["resources"] if r["source_reference"] == "OEBPS/Images/pic.png"
            )
            ch2_href = manifest["spine"][1]["href"]
            assert css_entry["href"] in ch1_html
            assert pic_entry["href"] in ch1_html
            assert f"{ch2_href}#sec2" in ch1_html
            assert f'data-dogear-resource-id="{ch2_res_id}"' in ch1_html
            assert 'href="https://example.org/reference"' in ch1_html
            assert 'target="_blank"' in ch1_html

            # Fetch sanitized CSS
            css_resp = alice.get(css_entry["href"])
            assert css_resp.status_code == 200
            assert "evil.example" not in css_resp.text
            assert pic_entry["href"] in css_resp.text

            # Fetch binary PNG image
            pic_resp = alice.get(pic_entry["href"])
            assert pic_resp.status_code == 200
            assert pic_resp.headers["content-type"].startswith("image/png")
            assert pic_resp.content.startswith(b"\x89PNG")

            # Path escapes, non-manifest archive entries, and foreign resource requests fail 404
            for bad_id in (
                "../../etc/passwd",
                "OEBPS/Scripts/evil.js",
                "0" * 32,
                "not-hex",
            ):
                assert (
                    alice.get(f"/api/v1/books/{epub_book_id}/resources/{bad_id}").status_code == 404
                )
            assert bob.get(manifest["spine"][0]["href"]).status_code == 404

            # 3. Verify identical PDF range & EPUB manifest/resource delivery on S3StorageBackend
            alice_id = uuid.UUID(alice.get("/api/v1/me").json()["id"])
            s3_client = _InMemoryS3Client("dogear-s3-reader")
            s3_backend = S3StorageBackend(bucket="dogear-s3-reader", client=s3_client)
            s3_backend.put_bytes(
                book_original_key(alice_id, uuid.UUID(pdf_book_id), "PDF"),
                pdf_bytes,
                content_type="application/pdf",
            )
            s3_backend.put_bytes(
                book_original_key(alice_id, uuid.UUID(epub_book_id), "EPUB"),
                epub_bytes,
                content_type="application/epub+zip",
            )
            orig_storage = app.state.storage
            app.state.storage = s3_backend
            try:
                s3_range = alice.get(
                    f"/api/v1/books/{pdf_book_id}/content",
                    headers={"Range": "bytes=0-63"},
                )
                assert s3_range.status_code == 206
                assert s3_range.content == pdf_bytes[:64]
                assert (
                    alice.get(
                        f"/api/v1/books/{pdf_book_id}/content",
                        headers={"Range": "bytes=999999-1000000"},
                    ).status_code
                    == 416
                )
                s3_manifest = alice.get(f"/api/v1/books/{epub_book_id}/manifest")
                assert s3_manifest.status_code == 200
                s3_ch1 = alice.get(s3_manifest.json()["spine"][0]["href"])
                assert s3_ch1.status_code == 200
                assert "evil.example" not in s3_ch1.text
            finally:
                app.state.storage = orig_storage
    finally:
        sync_engine.dispose()
