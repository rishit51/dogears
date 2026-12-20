"""End-to-end M9 ParadeDB search tests against isolated PostgreSQL."""

from __future__ import annotations

import io
import json
import uuid
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, delete
from sqlalchemy.orm import sessionmaker

from app.cli import run_cli
from app.core.config import Settings
from app.main import create_app
from app.models.document import DocumentText

FIXTURES_DIR = Path(__file__).resolve().parents[2] / "tests" / "fixtures"


def _make_settings(database_url: str, storage_root: Path, **overrides: object) -> Settings:
    storage_root.mkdir(parents=True, exist_ok=True)
    params: dict[str, object] = {
        "_env_file": None,
        "database_url": database_url,
        "storage_root": storage_root,
        "cookie_secure": False,
        "secret_key": "search-integration-secret-key-at-least-32-chars",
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


def _build_searchable_epub() -> bytes:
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
                <dc:identifier id="uid">m9-search-epub</dc:identifier>
                <dc:title>Beacon Lore</dc:title>
                <dc:language>en</dc:language>
              </metadata>
              <manifest>
                <item id="nav" href="nav.xhtml"
                      media-type="application/xhtml+xml" properties="nav"/>
                <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
                <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
                <item id="c3" href="ch3.xhtml" media-type="application/xhtml+xml"/>
              </manifest>
              <spine>
                <itemref idref="c1"/>
                <itemref idref="c2"/>
                <itemref idref="c3"/>
              </spine>
            </package>""",
        )
        zf.writestr(
            "OEBPS/nav.xhtml",
            "<html xmlns='http://www.w3.org/1999/xhtml' xmlns:epub='http://www.idpf.org/2007/ops'>"
            "<body><nav epub:type='toc'><ol>"
            "<li><a href='ch1.xhtml'>One</a></li>"
            "<li><a href='ch2.xhtml'>Two</a></li>"
            "<li><a href='ch3.xhtml'>Three</a></li>"
            "</ol></nav></body></html>",
        )
        zf.writestr(
            "OEBPS/ch1.xhtml",
            "<html xmlns='http://www.w3.org/1999/xhtml'><body>"
            "<p>The   lighthouse   keeper watched the sea. Lighthouse keeper repeated again.</p>"
            "</body></html>",
        )
        zf.writestr(
            "OEBPS/ch2.xhtml",
            "<html xmlns='http://www.w3.org/1999/xhtml'><body>"
            "<p>A self-hosted beacon used sig-\nnal\u00adbeam pulses by the lighthouse keeper.</p>"
            "<p>Uncommon café naïve phrase here too.</p>"
            "</body></html>",
        )
        zf.writestr(
            "OEBPS/ch3.xhtml",
            "<html xmlns='http://www.w3.org/1999/xhtml'><body>"
            "<p>Final log of the lighthouse keeper before dawn.</p>"
            "</body></html>",
        )
    return buf.getvalue()


def test_m9_paradedb_search_ordering_paging_extraction_and_isolation_postgres(
    migrated_test_db: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Verify M9 ParadeDB search, scoping, snippets, paging, hyphenation, and image-only PDFs."""
    database_url = migrated_test_db
    storage_root = tmp_path / "m9_data"
    settings = _make_settings(database_url, storage_root)
    sync_engine = create_engine(database_url)
    session_factory = sessionmaker(bind=sync_engine, expire_on_commit=False)

    try:
        assert (
            run_cli(
                [
                    "create-user",
                    "--email",
                    "m9_alice@example.com",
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
                    "m9_bob@example.com",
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
                    email="m9_alice@example.com",
                    password="alice-pass-long-123",
                ),
            }
            bob_headers = {
                "Origin": "http://testserver",
                "X-CSRF-Token": _login_and_get_csrf(
                    bob,
                    email="m9_bob@example.com",
                    password="bob-pass-long-456",
                ),
            }

            # Upload real text.pdf, real scan.pdf (image-only), and multi-spine searchable EPUB
            text_pdf_id = uuid.UUID(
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
            scan_pdf_id = uuid.UUID(
                alice.post(
                    "/api/v1/uploads",
                    files={
                        "file": (
                            "scan.pdf",
                            (FIXTURES_DIR / "scan.pdf").read_bytes(),
                            "application/pdf",
                        )
                    },
                    headers=alice_headers,
                ).json()["book_id"]
            )
            epub_id = uuid.UUID(
                alice.post(
                    "/api/v1/uploads",
                    files={
                        "file": (
                            "beacon.epub",
                            _build_searchable_epub(),
                            "application/epub+zip",
                        )
                    },
                    headers=alice_headers,
                ).json()["book_id"]
            )
            # Bob uploads text.pdf to verify strict book_id and owner isolation
            bob_pdf_id = uuid.UUID(
                bob.post(
                    "/api/v1/uploads",
                    files={
                        "file": (
                            "text.pdf",
                            (FIXTURES_DIR / "text.pdf").read_bytes(),
                            "application/pdf",
                        )
                    },
                    headers=bob_headers,
                ).json()["book_id"]
            )

            # 1. Security checks: CSRF (403) and owner isolation (404)
            assert (
                alice.post(
                    f"/api/v1/books/{text_pdf_id}/search",
                    json={"q": "lighthouse"},
                    headers={"Origin": "http://testserver"},
                ).status_code
                == 403
            )
            assert (
                bob.post(
                    f"/api/v1/books/{text_pdf_id}/search",
                    json={"q": "lighthouse"},
                    headers=bob_headers,
                ).status_code
                == 404
            )
            assert (
                alice.post(
                    f"/api/v1/books/{bob_pdf_id}/search",
                    json={"q": "lighthouse"},
                    headers=alice_headers,
                ).status_code
                == 404
            )

            # 2. Real text.pdf search -> source-ordered page + plain snippet
            pdf_res = alice.post(
                f"/api/v1/books/{text_pdf_id}/search",
                json={"q": "lighthouse keeper"},
                headers=alice_headers,
            )
            assert pdf_res.status_code == 200
            pdf_hits = pdf_res.json()["items"]
            assert len(pdf_hits) >= 1
            assert pdf_hits[0]["position"] == 0
            assert pdf_hits[0]["source_reference"] is None
            assert pdf_hits[0]["resource_id"] is None
            assert "lighthouse" in pdf_hits[0]["snippet"].lower()
            assert "<b>" not in pdf_hits[0]["snippet"]

            # Blank query rejected (422); punctuation & syntax characters don't 500
            assert (
                alice.post(
                    f"/api/v1/books/{text_pdf_id}/search",
                    json={"q": "   "},
                    headers=alice_headers,
                ).status_code
                == 422
            )
            assert alice.post(
                f"/api/v1/books/{text_pdf_id}/search",
                json={"q": 'foo: (bar "baz...'},
                headers=alice_headers,
            ).json() == {"items": [], "next_cursor": None}

            # 3. Image-only PDF (scan.pdf): search_available=False, returns empty list cleanly
            scan_detail = alice.get(f"/api/v1/books/{scan_pdf_id}").json()
            assert scan_detail["search_available"] is False
            assert alice.post(
                f"/api/v1/books/{scan_pdf_id}/search",
                json={"q": "lighthouse"},
                headers=alice_headers,
            ).json() == {"items": [], "next_cursor": None}

            # 4. Multi-spine EPUB: repeated terms, whitespace, hyphenation, manifest IDs & paging
            manifest = alice.get(f"/api/v1/books/{epub_id}/manifest").json()
            spine_by_pos = {item["position"]: item for item in manifest["spine"]}

            capsys.readouterr()
            page1 = alice.post(
                f"/api/v1/books/{epub_id}/search",
                json={"q": "  lighthouse   keeper  ", "limit": 1},
                headers=alice_headers,
            ).json()
            assert len(page1["items"]) == 1
            assert page1["items"][0]["position"] == 0
            assert page1["items"][0]["source_reference"] == spine_by_pos[0]["source_reference"]
            assert page1["items"][0]["resource_id"] == spine_by_pos[0]["resource_id"]
            assert page1["next_cursor"] is not None

            wrong_book = alice.post(
                f"/api/v1/books/{text_pdf_id}/search",
                json={"q": "lighthouse keeper", "cursor": page1["next_cursor"]},
                headers=alice_headers,
            )
            assert wrong_book.status_code == 400
            assert wrong_book.json()["error"]["code"] == "invalid_cursor"

            # Mismatched query with cursor -> 400 invalid_cursor
            bad_cur = alice.post(
                f"/api/v1/books/{epub_id}/search",
                json={"q": "different term", "cursor": page1["next_cursor"]},
                headers=alice_headers,
            )
            assert bad_cur.status_code == 400
            assert bad_cur.json()["error"]["code"] == "invalid_cursor"

            page2 = alice.post(
                f"/api/v1/books/{epub_id}/search",
                json={"q": "lighthouse keeper", "cursor": page1["next_cursor"], "limit": 1},
                headers=alice_headers,
            ).json()
            assert [h["position"] for h in page2["items"]] == [1]
            assert page2["next_cursor"] is not None

            page3 = alice.post(
                f"/api/v1/books/{epub_id}/search",
                json={"q": "lighthouse keeper", "cursor": page2["next_cursor"], "limit": 1},
                headers=alice_headers,
            ).json()
            assert [h["position"] for h in page3["items"]] == [2]
            assert page3["next_cursor"] is None

            # Verify hyphenation, soft hyphens, compounds, and accents in ParadeDB
            for term, expected_pos in (
                ("signalbeam", 1),
                ("self-hosted", 1),
                ("self hosted", 1),
                ("café naïve", 1),
            ):
                resp = alice.post(
                    f"/api/v1/books/{epub_id}/search",
                    json={"q": term},
                    headers=alice_headers,
                )
                assert resp.status_code == 200
                assert [item["position"] for item in resp.json()["items"]] == [expected_pos]

            # Never log query string or document content in structured stdout logs
            captured_logs = capsys.readouterr().out
            for line in captured_logs.splitlines():
                if "book_search_completed" in line:
                    parsed = json.loads(line)
                    assert "q" not in parsed
                    assert "lighthouse" not in line.lower()

            # 5. Trash hides book from search (404), restore brings search back (200)
            assert (
                alice.delete(f"/api/v1/books/{epub_id}", headers=alice_headers).status_code == 204
            )
            assert (
                alice.post(
                    f"/api/v1/books/{epub_id}/search",
                    json={"q": "lighthouse"},
                    headers=alice_headers,
                ).status_code
                == 404
            )
            assert (
                alice.post(
                    f"/api/v1/books/{epub_id}/restore",
                    headers=alice_headers,
                ).status_code
                == 200
            )
            assert (
                len(
                    alice.post(
                        f"/api/v1/books/{epub_id}/search",
                        json={"q": "lighthouse"},
                        headers=alice_headers,
                    ).json()["items"]
                )
                == 3
            )

            # 6. Missing index (document_text deleted even while search_available=True) -> empty 200
            with session_factory() as sync_db:
                sync_db.execute(delete(DocumentText).where(DocumentText.book_id == epub_id))
                sync_db.commit()

            assert alice.post(
                f"/api/v1/books/{epub_id}/search",
                json={"q": "lighthouse"},
                headers=alice_headers,
            ).json() == {"items": [], "next_cursor": None}
    finally:
        for cleanup_email in ("m9_alice@example.com", "m9_bob@example.com"):
            run_cli(
                ["delete-user", "--email", cleanup_email, "--yes"],
                settings=settings,
                engine=sync_engine,
            )
        capsys.readouterr()
        sync_engine.dispose()
