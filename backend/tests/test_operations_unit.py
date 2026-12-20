"""Unit tests for M11 Prometheus metrics, log sanitization, and backup/restore helpers."""

from __future__ import annotations

import io
import os
import stat
import tarfile
import uuid
from collections.abc import Callable
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.core.logging import sanitize_value
from app.core.metrics import METRICS, normalize_route_label
from app.main import create_app
from app.services.operations import (
    BackupVerificationError,
    backup_storage,
    backup_storage_tar_stream,
    restore_storage,
    restore_storage_tar_stream,
    verify_storage_backup,
)
from app.services.storage import LocalStorageBackend, S3StorageBackend
from tests.test_storage import _InMemoryS3Client


def test_metrics_registry_prometheus_format_and_endpoint(
    make_settings: Callable[..., Settings],
    tmp_path: Path,
) -> None:
    """Emit Prometheus text exposition metrics without UUIDs or sensitive data."""
    METRICS.reset()
    uid = uuid.uuid4()
    assert (
        normalize_route_label(f"/api/v1/books/{uid}/highlights") == "/api/v1/books/{id}/highlights"
    )
    assert (
        normalize_route_label(f"/api/v1/books/{uid}/resources/deadbeefdeadbeefdeadbeefdeadbeef")
        == "/api/v1/books/{id}/resources/{resource_id}"
    )

    METRICS.observe_upload(outcome="accepted", size_bytes=12345)
    METRICS.observe_processing(status_label="READY", duration_seconds=0.18)
    METRICS.observe_search(outcome="ok", duration_seconds=0.04)
    METRICS.observe_storage_error(backend="local", operation="health_check")

    app = create_app(make_settings(storage_root=tmp_path / "metrics_store"))
    with TestClient(app) as client:
        client.get("/health/live")
        res = client.get("/metrics")

    assert res.status_code == 200
    assert "text/plain" in res.headers["content-type"]
    assert res.headers["cache-control"] == "private, no-store"
    body = res.text
    assert 'dogear_uploads_total{outcome="accepted"} 1' in body
    assert "dogear_upload_bytes_total 12345" in body
    assert 'dogear_processing_jobs_total{status="READY"} 1' in body
    assert 'dogear_search_requests_total{outcome="ok"} 1' in body
    assert 'dogear_storage_errors_total{backend="local",operation="health_check"} 1' in body
    assert str(uid) not in body

    disabled_app = create_app(
        make_settings(storage_root=tmp_path / "metrics_disabled", metrics_enabled=False)
    )
    with TestClient(disabled_app) as client:
        assert client.get("/metrics").status_code == 404


def test_extended_log_redaction_covers_annotations_activity_and_search() -> None:
    """Redact snippet, anchors, positions, and device descriptions alongside secrets."""
    raw = {
        "snippet": "private excerpt",
        "start_position": {"kind": "pdf", "page_index": 2, "offset_ratio": 0.4},
        "end_position": {"kind": "epub", "spine_ref": "c1", "anchor": "v1:c1:#p1:0:0"},
        "anchor": {"kind": "pdf"},
        "device": "Alice iPad",
        "request_id": "req-abc",
    }
    redacted = sanitize_value(raw)
    assert redacted["snippet"] == "[REDACTED]"
    assert redacted["start_position"] == "[REDACTED]"
    assert redacted["end_position"] == "[REDACTED]"
    assert redacted["anchor"] == "[REDACTED]"
    assert redacted["device"] == "[REDACTED]"
    assert redacted["request_id"] == "req-abc"


def test_storage_backup_restore_digest_verification_and_s3_portability(tmp_path: Path) -> None:
    """Verify backup/restore SHA-256 digests, staging exclusion, tamper detection, and S3 sync."""
    local_src = LocalStorageBackend(tmp_path / "src_local")
    key_pdf = f"users/{uuid.uuid4()}/books/{uuid.uuid4()}/original.pdf"
    key_cov = f"users/{uuid.uuid4()}/books/{uuid.uuid4()}/cover.webp"
    local_src.put_bytes(key_pdf, b"%PDF-sample-bytes")
    local_src.put_bytes(key_cov, b"RIFFWEBP")
    local_src.put_bytes(f"staging/{uuid.uuid4()}/temp.bin", b"transient-upload")

    backup_dir = tmp_path / "backup_bundle"
    backup_summary = backup_storage(local_src, dest_dir=backup_dir)
    assert backup_summary.object_count == 2
    assert backup_summary.manifest_path.is_file()

    # Restore cleanly to an S3 backend target (cross-provider)
    s3_target = S3StorageBackend(bucket="dogear-ops-s3", client=_InMemoryS3Client("dogear-ops-s3"))
    s3_target.put_bytes("users/stale-orphan/old.pdf", b"stale")
    restore_summary = restore_storage(s3_target, source_dir=backup_dir, clean_target=True)
    assert restore_summary.restored_objects == 2
    assert s3_target.get_bytes(key_pdf) == b"%PDF-sample-bytes"
    assert s3_target.get_bytes(key_cov) == b"RIFFWEBP"
    assert not s3_target.exists("users/stale-orphan/old.pdf")

    # Tampered backup file must abort BEFORE mutating destination storage
    tampered = backup_dir / "files" / key_pdf
    tampered.write_bytes(b"%PDF-corrupted")
    clean_local_dest = LocalStorageBackend(tmp_path / "dest_local")
    clean_local_dest.put_bytes("users/keep/existing.pdf", b"untouched")

    with pytest.raises(BackupVerificationError):
        verify_storage_backup(backup_dir)
    with pytest.raises(BackupVerificationError):
        restore_storage(clean_local_dest, source_dir=backup_dir, clean_target=True)
    assert clean_local_dest.get_bytes("users/keep/existing.pdf") == b"untouched"


def test_tar_stream_backup_restore_permissions_and_unsafe_member_rejection(
    tmp_path: Path,
) -> None:
    """Verify private permissions (0700/0600), tar streaming, and path-traversal rejection."""
    local_src = LocalStorageBackend(tmp_path / "tar_src")
    key_pdf = f"users/{uuid.uuid4()}/books/{uuid.uuid4()}/original.pdf"
    local_src.put_bytes(key_pdf, b"%PDF-stream-bytes")

    # Assert directory/file backup enforces 0700/0600
    bundle_dir = tmp_path / "perm_bundle"
    summary = backup_storage(local_src, dest_dir=bundle_dir)
    assert stat.S_IMODE(os.stat(bundle_dir).st_mode) == 0o700
    assert stat.S_IMODE(os.stat(summary.manifest_path).st_mode) == 0o600
    assert stat.S_IMODE(os.stat(bundle_dir / "files" / key_pdf).st_mode) == 0o600
    verified = verify_storage_backup(bundle_dir)
    assert verified.restored_objects == 1

    # Round-trip via tar stream
    tar_buf = io.BytesIO()
    tar_summary = backup_storage_tar_stream(local_src, output_stream=tar_buf)
    assert tar_summary.object_count == 1
    tar_buf.seek(0)

    local_dst = LocalStorageBackend(tmp_path / "tar_dst")
    rst_summary = restore_storage_tar_stream(local_dst, input_stream=tar_buf, clean_target=True)
    assert rst_summary.restored_objects == 1
    assert local_dst.get_bytes(key_pdf) == b"%PDF-stream-bytes"

    # Reject symlink / traversal tar members without touching target
    evil_buf = io.BytesIO()
    with tarfile.open(fileobj=evil_buf, mode="w") as tf:
        info = tarfile.TarInfo(name="../escape.txt")
        info.type = tarfile.SYMTYPE
        info.linkname = "/etc/passwd"
        tf.addfile(info)
    evil_buf.seek(0)
    with pytest.raises(BackupVerificationError):
        restore_storage_tar_stream(local_dst, input_stream=evil_buf, clean_target=True)
    assert local_dst.get_bytes(key_pdf) == b"%PDF-stream-bytes"
