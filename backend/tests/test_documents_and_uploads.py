"""Unit tests for document validation, extraction, streaming limits, and staging cleanup."""

from __future__ import annotations

import io
import json
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from zipfile import ZipFile

import pytest
from PIL import Image
from starlette.requests import Request

from app.core.errors import AppError
from app.services.documents import (
    CoverValidationError,
    DocumentValidationError,
    extract_document,
    process_uploaded_cover_bytes,
    validate_document_file,
)
from app.services.storage import (
    LocalStorageBackend,
    StorageUnavailableError,
    staging_bin_key,
    staging_meta_key,
)
from app.services.uploads import (
    ActiveUploadTracker,
    cleanup_expired_staging,
    stream_multipart_book_upload,
)

FIXTURES_DIR = Path(__file__).resolve().parents[2] / "tests" / "fixtures"


def _build_epub(path: Path, entries: dict[str, str | bytes]) -> None:
    with ZipFile(path, "w") as zf:
        for name, data in entries.items():
            zf.writestr(name, data)


def test_real_fixtures_validation_and_extraction() -> None:
    """Validate and extract real text.pdf, scan.pdf, reflow.epub, broken.pdf, broken.epub."""
    text_pdf = FIXTURES_DIR / "text.pdf"
    scan_pdf = FIXTURES_DIR / "scan.pdf"
    reflow_epub = FIXTURES_DIR / "reflow.epub"
    broken_pdf = FIXTURES_DIR / "broken.pdf"
    broken_epub = FIXTURES_DIR / "broken.epub"

    validate_document_file(text_pdf, "PDF")
    extracted_text = extract_document(text_pdf, "PDF")
    assert extracted_text.page_count == 2
    assert len(extracted_text.text_chunks) == 2
    assert extracted_text.text_chunks[0].position == 0
    assert "lighthouse keeper" in extracted_text.text_chunks[0].content.lower()
    assert extracted_text.cover_webp is not None and len(extracted_text.cover_webp) > 0
    assert extracted_text.thumbnail_webp is not None and len(extracted_text.thumbnail_webp) > 0
    assert extracted_text.warnings == []

    validate_document_file(scan_pdf, "PDF")
    extracted_scan = extract_document(scan_pdf, "PDF")
    assert extracted_scan.page_count == 1
    assert extracted_scan.text_chunks == []
    assert extracted_scan.cover_webp is not None
    assert any("no searchable text" in w.lower() for w in extracted_scan.warnings)

    validate_document_file(reflow_epub, "EPUB")
    extracted_epub = extract_document(reflow_epub, "EPUB")
    assert extracted_epub.title == "The Keeper"
    assert extracted_epub.page_count is None
    assert extracted_epub.table_of_contents is not None
    assert extracted_epub.table_of_contents[0]["title"] == "The Keeper"
    assert len(extracted_epub.text_chunks) == 1
    assert extracted_epub.text_chunks[0].position == 0
    assert extracted_epub.text_chunks[0].source_reference == "chapter.xhtml"
    assert "lighthouse keeper" in extracted_epub.text_chunks[0].content.lower()
    assert extracted_epub.warnings == []

    with pytest.raises(DocumentValidationError):
        validate_document_file(broken_pdf, "PDF")
    with pytest.raises(DocumentValidationError):
        validate_document_file(broken_epub, "EPUB")


def test_rejects_fixed_layout_drm_and_path_escape_epubs(tmp_path: Path) -> None:
    """Reject fixed-layout, DRM-encrypted, and path-escaping EPUB archives."""
    fixed_epub = tmp_path / "fixed.epub"
    _build_epub(
        fixed_epub,
        {
            "mimetype": "application/epub+zip",
            "META-INF/container.xml": (
                '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
                '<rootfiles><rootfile full-path="book.opf" '
                'media-type="application/oebps-package+xml"/></rootfiles></container>'
            ),
            "book.opf": (
                '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">'
                '<metadata><meta property="rendition:layout">pre-paginated</meta></metadata>'
                '<manifest><item id="c1" href="c1.xhtml" '
                'media-type="application/xhtml+xml"/></manifest>'
                '<spine><itemref idref="c1"/></spine></package>'
            ),
            "c1.xhtml": "<html><body><p>Page 1</p></body></html>",
        },
    )
    with pytest.raises(DocumentValidationError, match="Fixed-layout"):
        validate_document_file(fixed_epub, "EPUB")

    drm_epub = tmp_path / "drm.epub"
    _build_epub(
        drm_epub,
        {
            "mimetype": "application/epub+zip",
            "META-INF/encryption.xml": (
                '<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
                '<EncryptedData><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/>'
                "</EncryptedData></encryption>"
            ),
            "META-INF/container.xml": (
                '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
                '<rootfiles><rootfile full-path="book.opf" '
                'media-type="application/oebps-package+xml"/></rootfiles></container>'
            ),
            "book.opf": (
                '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">'
                "<metadata/>"
                '<manifest><item id="c1" href="c1.xhtml" '
                'media-type="application/xhtml+xml"/></manifest>'
                '<spine><itemref idref="c1"/></spine></package>'
            ),
            "c1.xhtml": "<html><body><p>Encrypted</p></body></html>",
        },
    )
    with pytest.raises(DocumentValidationError, match="DRM"):
        validate_document_file(drm_epub, "EPUB")

    escape_epub = tmp_path / "escape.epub"
    _build_epub(
        escape_epub,
        {
            "mimetype": "application/epub+zip",
            "../../etc/passwd": "root:x:0:0",
        },
    )
    with pytest.raises(DocumentValidationError, match="path escape"):
        validate_document_file(escape_epub, "EPUB")


def test_cover_image_validation_and_webp_conversion() -> None:
    """Validate valid image conversion to WebP and reject corrupt image payloads."""
    buf = io.BytesIO()
    Image.new("RGB", (400, 600), color=(240, 120, 80)).save(buf, format="PNG")
    cover_webp, thumb_webp = process_uploaded_cover_bytes(buf.getvalue())
    assert cover_webp.startswith(b"RIFF") and b"WEBP" in cover_webp[:16]
    assert thumb_webp.startswith(b"RIFF") and b"WEBP" in thumb_webp[:16]

    with pytest.raises(CoverValidationError):
        process_uploaded_cover_bytes(b"not-an-image")


def test_active_upload_tracker_per_user_concurrency() -> None:
    """Block second upload for same user while allowing concurrent users."""
    tracker = ActiveUploadTracker()
    user_a = uuid.uuid4()
    user_b = uuid.uuid4()

    assert tracker.try_acquire(user_a) is True
    assert tracker.try_acquire(user_a) is False
    assert tracker.try_acquire(user_b) is True
    tracker.release(user_a)
    assert tracker.try_acquire(user_a) is True
    tracker.release(user_a)
    tracker.release(user_b)


@pytest.mark.anyio
async def test_streaming_multipart_enforces_byte_cap_without_leaking_temp_files() -> None:
    """Abort streaming multipart upload immediately when file bytes exceed max_file_bytes."""
    boundary = "----dogearboundary"
    payload = (
        (
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="file"; filename="big.pdf"\r\n'
            "Content-Type: application/pdf\r\n\r\n"
        ).encode()
        + (b"A" * 2048)
        + f"\r\n--{boundary}--\r\n".encode()
    )

    sent = False

    async def receive() -> dict[str, object]:
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": payload, "more_body": False}
        return {"type": "http.disconnect"}

    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/v1/uploads",
        "headers": [
            (b"content-type", f"multipart/form-data; boundary={boundary}".encode("ascii")),
        ],
    }
    request = Request(scope, receive)
    with pytest.raises(AppError) as exc_info:
        await stream_multipart_book_upload(request, max_file_bytes=1024)
    assert exc_info.value.status_code == 413
    assert exc_info.value.code == "payload_too_large"


def test_cleanup_expired_staging_removes_expired_and_orphan_files(tmp_path: Path) -> None:
    """Delete expired staging files and orphan .bin payloads while keeping active ones."""
    root = tmp_path / "store"
    root.mkdir()
    storage = LocalStorageBackend(root)
    uid = uuid.uuid4()

    expired_id = uuid.uuid4()
    active_id = uuid.uuid4()
    orphan_id = uuid.uuid4()

    storage.put_bytes(staging_bin_key(uid, expired_id), b"old")
    storage.put_bytes(
        staging_meta_key(uid, expired_id),
        json.dumps(
            {
                "upload_id": str(expired_id),
                "user_id": str(uid),
                "expires_at": (datetime.now(UTC) - timedelta(minutes=1)).isoformat(),
            }
        ).encode("utf-8"),
    )

    storage.put_bytes(staging_bin_key(uid, active_id), b"fresh")
    storage.put_bytes(
        staging_meta_key(uid, active_id),
        json.dumps(
            {
                "upload_id": str(active_id),
                "user_id": str(uid),
                "expires_at": (datetime.now(UTC) + timedelta(minutes=10)).isoformat(),
            }
        ).encode("utf-8"),
    )

    storage.put_bytes(staging_bin_key(uid, orphan_id), b"orphan")

    removed = cleanup_expired_staging(storage, delete_orphan_bins=True)
    assert removed == 3
    assert storage.exists(staging_bin_key(uid, expired_id)) is False
    assert storage.exists(staging_meta_key(uid, expired_id)) is False
    assert storage.exists(staging_bin_key(uid, orphan_id)) is False
    assert storage.exists(staging_bin_key(uid, active_id)) is True
    assert storage.exists(staging_meta_key(uid, active_id)) is True


def test_cleanup_preserves_unreadable_staging(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    storage = LocalStorageBackend(tmp_path)
    owner, upload = uuid.uuid4(), uuid.uuid4()
    meta, binary = staging_meta_key(owner, upload), staging_bin_key(owner, upload)
    storage.put_bytes(meta, b"{}")
    storage.put_bytes(binary, b"pending")

    def unavailable(key: str) -> bytes:
        raise StorageUnavailableError("temporary outage")

    monkeypatch.setattr(storage, "get_bytes", unavailable)
    assert cleanup_expired_staging(storage, delete_orphan_bins=True) == 0
    assert storage.exists(meta) and storage.exists(binary)


@pytest.mark.anyio
async def test_reject_multiple_file_parts() -> None:
    part = (
        b'--test\r\nContent-Disposition: form-data; name="file"; filename="book.pdf"\r\n\r\nabc\r\n'
    )

    async def receive() -> dict[str, object]:
        return {"type": "http.request", "body": part * 2 + b"--test--\r\n", "more_body": False}

    request = Request(
        {
            "type": "http",
            "method": "POST",
            "headers": [(b"content-type", b"multipart/form-data; boundary=test")],
        },
        receive,
    )
    with pytest.raises(AppError) as error:
        await stream_multipart_book_upload(request, max_file_bytes=1024)
    assert error.value.code == "invalid_multipart"


@pytest.mark.anyio
async def test_disconnected_upload_is_not_a_server_error() -> None:
    async def receive() -> dict[str, object]:
        return {"type": "http.disconnect"}

    request = Request(
        {
            "type": "http",
            "method": "POST",
            "headers": [(b"content-type", b"multipart/form-data; boundary=test")],
        },
        receive,
    )
    with pytest.raises(AppError) as error:
        await stream_multipart_book_upload(request, max_file_bytes=1024)
    assert error.value.status_code == 499
    assert error.value.code == "upload_cancelled"


def test_extraction_strips_nul_bytes_and_unpaired_surrogates(tmp_path: Path) -> None:
    """Ensure extracted PDF/EPUB text and outlines omit PostgreSQL-invalid characters."""
    from pypdf import PdfReader, PdfWriter

    from app.services.documents import _clean_text, _normalize_extracted_text

    reader = PdfReader(str(FIXTURES_DIR / "text.pdf"))
    writer = PdfWriter()
    for page in reader.pages:
        writer.add_page(page)
    writer.add_metadata({"/Title": "My\x00 Book", "/Author": "Ada\x00 Lovelace"})
    writer.add_outline_item(title="Cover\x00", page_number=0)

    pdf_path = tmp_path / "nul_outline.pdf"
    with pdf_path.open("wb") as handle:
        writer.write(handle)

    extracted_pdf = extract_document(pdf_path, "PDF")
    assert extracted_pdf.title == "My Book"
    assert extracted_pdf.author == "Ada Lovelace"
    assert extracted_pdf.table_of_contents is not None
    assert extracted_pdf.table_of_contents[0]["title"] == "Cover"
    assert "\x00" not in json.dumps(extracted_pdf.table_of_contents)

    epub_path = tmp_path / "nul.epub"
    _build_epub(
        epub_path,
        {
            "mimetype": "application/epub+zip",
            "META-INF/container.xml": (
                '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
                '<rootfiles><rootfile full-path="book.opf" '
                'media-type="application/oebps-package+xml"/></rootfiles></container>'
            ),
            "book.opf": (
                '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">'
                '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
                "<dc:title>Book Title</dc:title>"
                "</metadata>"
                '<manifest>'
                '<item id="nav" href="nav.xhtml" '
                'media-type="application/xhtml+xml" properties="nav"/>'
                '<item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>'
                "</manifest>"
                '<spine><itemref idref="c1"/></spine></package>'
            ),
            "nav.xhtml": (
                '<html xmlns="http://www.w3.org/1999/xhtml" '
                'xmlns:epub="http://www.idpf.org/2007/ops">'
                '<body><nav epub:type="toc"><ol><li>'
                '<a href="c1.xhtml#sec1">Cover</a>'
                "</li></ol></nav></body></html>"
            ),
            "c1.xhtml": (
                '<html xmlns="http://www.w3.org/1999/xhtml">'
                "<body><p>Hello\x00 World\x00!</p></body></html>"
            ),
        },
    )
    extracted_epub = extract_document(epub_path, "EPUB")
    assert extracted_epub.title == "Book Title"
    assert extracted_epub.table_of_contents is not None
    assert extracted_epub.table_of_contents[0]["title"] == "Cover"
    assert extracted_epub.table_of_contents[0]["href"] == "c1.xhtml#sec1"
    assert extracted_epub.text_chunks[0].content == "Hello World!"

    assert _clean_text("A\x00B\ud800") == "AB"
    assert _clean_text("\x00\x00") is None
    assert _normalize_extracted_text("Hello\x00\ud800 World") == "Hello World"
