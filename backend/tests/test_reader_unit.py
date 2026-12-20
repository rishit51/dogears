"""Unit tests for M5 byte range parsing and M6 EPUB sanitization."""

from __future__ import annotations

import uuid
from pathlib import Path

import pytest

from app.services.reader import (
    ParsedManifestEntry,
    RangeNotSatisfiableError,
    derive_epub_resource_id,
    parse_byte_range,
    sanitize_epub_css,
    sanitize_epub_markup,
)
from app.services.storage import LocalStorageBackend, S3StorageBackend
from tests.test_storage import _InMemoryS3Client


def test_parse_byte_range_covers_200_206_and_416_cases() -> None:
    """Validate full, clamped, open-ended, suffix, and invalid HTTP Range headers."""
    assert parse_byte_range(None, 1000) == (False, 0, 999)
    assert parse_byte_range(None, 0) == (False, 0, -1)

    assert parse_byte_range("bytes=0-65535", 1024) == (True, 0, 1023)
    assert parse_byte_range("bytes=10-20", 1000) == (True, 10, 20)
    assert parse_byte_range("bytes=900-", 1000) == (True, 900, 999)
    assert parse_byte_range("bytes=-50", 1000) == (True, 950, 999)
    assert parse_byte_range("bytes=-2000", 1000) == (True, 0, 999)

    for bad in (
        "bytes=1000-1010",
        "bytes=1000-",
        "bytes=20-10",
        "bytes=0-5,10-15",
        "bytes=-0",
        "bytes=-",
        "items=0-5",
        "bytes=abc-def",
    ):
        with pytest.raises(RangeNotSatisfiableError) as exc_info:
            parse_byte_range(bad, 1000)
        assert exc_info.value.total_size == 1000

    with pytest.raises(RangeNotSatisfiableError) as empty_exc:
        parse_byte_range("bytes=0-1", 0)
    assert empty_exc.value.total_size == 0


def test_iter_range_parity_across_local_and_s3(tmp_path: Path) -> None:
    """Ensure LocalStorageBackend and S3StorageBackend stream identical range chunks."""
    payload = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
    key = f"users/{uuid.uuid4()}/books/{uuid.uuid4()}/original.pdf"

    local_root = tmp_path / "local"
    local_root.mkdir()
    local = LocalStorageBackend(local_root)
    local.put_bytes(key, payload)

    s3_client = _InMemoryS3Client("dogear-test")
    s3 = S3StorageBackend(bucket="dogear-test", client=s3_client)
    s3.put_bytes(key, payload)

    local_chunks = list(local.iter_range(key, 5, 20, chunk_size=4))
    s3_chunks = list(s3.iter_range(key, 5, 20, chunk_size=4))
    assert b"".join(local_chunks) == payload[5:21]
    assert b"".join(s3_chunks) == payload[5:21]


def test_sanitize_epub_markup_and_css_blocks_scripts_remote_loads_and_escapes() -> None:
    """Strip scripts/remote loads/path escapes and rewrite internal links to opaque IDs."""
    book_id = uuid.uuid4()
    ch1_path = "OEBPS/Text/ch1.xhtml"
    ch2_path = "OEBPS/Text/ch2.xhtml"
    css_path = "OEBPS/Styles/main.css"
    img_path = "OEBPS/Images/cover.png"

    by_path = {
        p: ParsedManifestEntry(
            manifest_id=p,
            resource_id=derive_epub_resource_id(book_id, p),
            archive_path=p,
            media_type="text/css" if p.endswith(".css") else "application/xhtml+xml",
            properties=[],
        )
        for p in (ch1_path, ch2_path, css_path, img_path)
    }

    raw_html = b"""<html xmlns="http://www.w3.org/1999/xhtml">
    <head>
      <meta http-equiv="refresh" content="0;url=https://evil.example"/>
      <script>alert('xss')</script>
      <link rel="stylesheet" href="https://evil.example/remote.css"/>
      <link rel="stylesheet" href="../Styles/main.css"/>
    </head>
    <body onload="steal()" style="background:url('https://evil.example/bg.png')">
      <iframe src="https://evil.example/frame.html"></iframe>
      <img src="https://evil.example/track.png" onerror="xss()"/>
      <img src="../Images/cover.png" alt="Cover"/>
      <img src="../../etc/passwd" alt="Escape"/>
      <a href="ch2.xhtml#sec2">Next</a>
      <a href="javascript:alert(1)">BadJS</a>
      <a href="../../secret.txt">BadEscape</a>
      <a href="https://example.org/docs">External</a>
    </body></html>"""

    sanitized = sanitize_epub_markup(
        raw_html,
        book_id=book_id,
        current_archive_path=ch1_path,
        by_archive_path=by_path,
    ).decode("utf-8")

    assert "<script" not in sanitized
    assert "<iframe" not in sanitized
    assert "http-equiv" not in sanitized
    assert "onload" not in sanitized
    assert "onerror" not in sanitized
    assert "javascript:" not in sanitized
    assert "evil.example" not in sanitized
    assert "../../etc/passwd" not in sanitized
    assert "../../secret.txt" not in sanitized

    css_id = by_path[css_path].resource_id
    img_id = by_path[img_path].resource_id
    ch2_id = by_path[ch2_path].resource_id
    assert f"/api/v1/books/{book_id}/resources/{css_id}" in sanitized
    assert f"/api/v1/books/{book_id}/resources/{img_id}" in sanitized
    assert f"/api/v1/books/{book_id}/resources/{ch2_id}#sec2" in sanitized
    assert f'data-dogear-resource-id="{ch2_id}"' in sanitized
    assert 'data-dogear-fragment="sec2"' in sanitized
    assert 'href="https://example.org/docs"' in sanitized
    assert 'target="_blank"' in sanitized
    assert 'rel="noopener noreferrer nofollow"' in sanitized

    raw_css = """
    @import url("https://evil.example/bad.css");
    @import "main.css";
    body { background: url("../Images/cover.png"); color: expression(alert(1)); }
    .remote { background-image: url("https://evil.example/spy.png"); }
    .escape { background-image: url("../../etc/shadow"); }
    """
    sanitized_css = sanitize_epub_css(
        raw_css,
        book_id=book_id,
        current_archive_path=css_path,
        by_archive_path=by_path,
    )
    assert "evil.example" not in sanitized_css
    assert "expression(" not in sanitized_css
    assert "../../etc/shadow" not in sanitized_css
    assert f'url("/api/v1/books/{book_id}/resources/{img_id}")' in sanitized_css
    assert f'@import url("/api/v1/books/{book_id}/resources/{css_id}")' in sanitized_css
