"""Unit tests for M7 progress schemas and zero-copy EPUB read-only storage handles."""

from __future__ import annotations

import uuid
import zipfile
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.models.library import Book
from app.schemas.reading import ProgressUpdateRequest
from app.services.reader import (
    build_epub_manifest,
    load_sanitized_epub_resource,
)
from app.services.storage import LocalStorageBackend, S3StorageBackend, book_original_key
from tests.test_storage import _InMemoryS3Client

FIXTURES_DIR = Path(__file__).resolve().parents[2] / "tests" / "fixtures"


def test_progress_position_contract_validation() -> None:
    """Enforce exact PDF and EPUB current_position contracts and bounds."""
    pdf_req = ProgressUpdateRequest(
        expected_version=0,
        current_position={"kind": "pdf", "page_index": 3, "offset_ratio": 0.45},  # type: ignore[arg-type]
        current_progress=40.25,
    )
    assert pdf_req.current_position.kind == "pdf"
    assert pdf_req.current_position.page_index == 3

    epub_req = ProgressUpdateRequest(
        expected_version=2,
        current_position={"kind": "epub", "spine_ref": "chapter.xhtml", "anchor": "p10"},  # type: ignore[arg-type]
        current_progress=12.5,
    )
    assert epub_req.current_position.kind == "epub"
    assert epub_req.current_position.spine_ref == "chapter.xhtml"

    for bad_payload in (
        {
            "expected_version": -1,
            "current_position": {"kind": "pdf", "page_index": 0, "offset_ratio": 0.0},
            "current_progress": 0.0,
        },
        {
            "expected_version": 0,
            "current_position": {"kind": "pdf", "page_index": True, "offset_ratio": 0.0},
            "current_progress": 0.0,
        },
        {
            "expected_version": 0,
            "current_position": {"kind": "pdf", "page_index": 0, "offset_ratio": 1.1},
            "current_progress": 0.0,
        },
        {
            "expected_version": 0,
            "current_position": {"kind": "epub", "spine_ref": "   ", "anchor": "p1"},
            "current_progress": 10.0,
        },
        {
            "expected_version": 0,
            "current_position": {"kind": "pdf", "page_index": 0, "offset_ratio": 0.5, "extra": 1},
            "current_progress": 10.0,
        },
        {
            "expected_version": 0,
            "current_position": {"kind": "pdf", "page_index": 0, "offset_ratio": 0.5},
            "current_progress": float("nan"),
        },
    ):
        with pytest.raises(ValidationError):
            ProgressUpdateRequest.model_validate(bad_payload)


def test_epub_delivery_uses_zero_copy_local_handle_and_range_backed_s3_handle(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify local EPUB delivery avoids full-file copy and S3 streams via ZipFile ranges."""
    epub_bytes = (FIXTURES_DIR / "reflow.epub").read_bytes()
    user_id = uuid.uuid4()
    book_id = uuid.uuid4()
    key = book_original_key(user_id, book_id, "EPUB")
    book = Book(
        id=book_id,
        user_id=user_id,
        folder_id=None,
        title="The Keeper",
        original_filename="reflow.epub",
        author=None,
        format="EPUB",
        file_size_bytes=len(epub_bytes),
        checksum="0" * 64,
        has_cover=False,
        search_available=True,
        processing_status="READY",
        metadata_overrides={},
    )

    local_root = tmp_path / "local"
    local_root.mkdir()
    local = LocalStorageBackend(local_root)
    local.put_bytes(key, epub_bytes)

    def _forbid_download(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("download_to_path must not be called for EPUB asset reads")

    monkeypatch.setattr(local, "download_to_path", _forbid_download)
    manifest = build_epub_manifest(book=book, storage=local)
    assert len(manifest.spine) == 1
    body, media_type = load_sanitized_epub_resource(
        book=book,
        resource_id=manifest.spine[0].resource_id,
        storage=local,
    )
    assert "application/xhtml+xml" in media_type
    assert b"lighthouse keeper" in body

    # Verify S3 seekable range stream parses the exact same EPUB manifest & resource.
    s3_client = _InMemoryS3Client("dogear-s3")
    s3 = S3StorageBackend(bucket="dogear-s3", client=s3_client)
    s3.put_bytes(key, epub_bytes)
    with s3.open_read_only_seekable(key) as stream, zipfile.ZipFile(stream, "r") as zf:
        assert "book.opf" in zf.namelist()
    s3_manifest = build_epub_manifest(book=book, storage=s3)
    assert s3_manifest.spine[0].resource_id == manifest.spine[0].resource_id
    s3_body, _ = load_sanitized_epub_resource(
        book=book,
        resource_id=s3_manifest.spine[0].resource_id,
        storage=s3,
    )
    assert s3_body == body
