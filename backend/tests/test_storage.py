"""Tests for private storage interface across local and S3-compatible backends."""

from __future__ import annotations

import io
import uuid
from pathlib import Path
from typing import Any

import pytest
from botocore.exceptions import ClientError
from pydantic import ValidationError

from app.core.config import Settings
from app.services.storage import (
    LocalStorageBackend,
    S3StorageBackend,
    StorageBackend,
    StorageInvalidKeyError,
    StorageInvalidRangeError,
    StorageNotFoundError,
    StorageUnavailableError,
    book_cover_key,
    book_dir_prefix,
    book_original_key,
    book_thumbnail_key,
    create_storage_backend,
)


class _FakeBody:
    def __init__(self, data: bytes) -> None:
        self._buf = io.BytesIO(data)
        self.closed = False

    def read(self, amt: int | None = None) -> bytes:
        return self._buf.read(amt)

    def close(self) -> None:
        self.closed = True


class _InMemoryS3Client:
    """Minimal S3-compatible boto3 client double for parity testing."""

    def __init__(self, bucket: str) -> None:
        self.bucket = bucket
        self.objects: dict[str, tuple[bytes, str]] = {}
        self.fail_next_put = False
        self.fail_health = False

    def _check_bucket(self, bucket: str) -> None:
        if bucket != self.bucket:
            raise ClientError(
                {"Error": {"Code": "NoSuchBucket"}, "ResponseMetadata": {"HTTPStatusCode": 404}},
                "HeadBucket",
            )

    def head_bucket(self, Bucket: str) -> dict[str, Any]:
        if self.fail_health:
            raise ClientError(
                {"Error": {"Code": "InternalError"}, "ResponseMetadata": {"HTTPStatusCode": 500}},
                "HeadBucket",
            )
        self._check_bucket(Bucket)
        return {}

    def put_object(
        self,
        *,
        Bucket: str,
        Key: str,
        Body: bytes,
        ContentType: str = "application/octet-stream",
    ) -> dict[str, Any]:
        self._check_bucket(Bucket)
        if self.fail_next_put:
            self.fail_next_put = False
            raise ClientError(
                {"Error": {"Code": "InternalError"}, "ResponseMetadata": {"HTTPStatusCode": 500}},
                "PutObject",
            )
        self.objects[Key] = (bytes(Body), ContentType)
        return {"ETag": '"fake-etag"'}

    def upload_fileobj(
        self,
        Fileobj: io.BufferedReader,
        Bucket: str,
        Key: str,
        ExtraArgs: dict[str, Any] | None = None,
    ) -> None:
        content_type = (ExtraArgs or {}).get("ContentType", "application/octet-stream")
        self.put_object(Bucket=Bucket, Key=Key, Body=Fileobj.read(), ContentType=content_type)

    def get_object(
        self,
        *,
        Bucket: str,
        Key: str,
        Range: str | None = None,
    ) -> dict[str, Any]:
        self._check_bucket(Bucket)
        if Key not in self.objects:
            raise ClientError(
                {"Error": {"Code": "NoSuchKey"}, "ResponseMetadata": {"HTTPStatusCode": 404}},
                "GetObject",
            )
        data, content_type = self.objects[Key]
        if Range is not None:
            assert Range.startswith("bytes=")
            start_s, end_s = Range[len("bytes=") :].split("-", 1)
            start = int(start_s)
            end = int(end_s)
            if start >= len(data):
                raise ClientError(
                    {
                        "Error": {"Code": "InvalidRange"},
                        "ResponseMetadata": {"HTTPStatusCode": 416},
                    },
                    "GetObject",
                )
            data = data[start : end + 1]
        return {"Body": _FakeBody(data), "ContentType": content_type}

    def head_object(self, *, Bucket: str, Key: str) -> dict[str, Any]:
        self._check_bucket(Bucket)
        if Key not in self.objects:
            raise ClientError(
                {"Error": {"Code": "404"}, "ResponseMetadata": {"HTTPStatusCode": 404}},
                "HeadObject",
            )
        data, _ = self.objects[Key]
        return {"ContentLength": len(data), "ETag": '"fake-etag"'}

    def delete_object(self, *, Bucket: str, Key: str) -> dict[str, Any]:
        self._check_bucket(Bucket)
        self.objects.pop(Key, None)
        return {}

    def list_objects_v2(
        self,
        *,
        Bucket: str,
        Prefix: str,
        MaxKeys: int = 1000,
        ContinuationToken: str | None = None,
    ) -> dict[str, Any]:
        _ = ContinuationToken
        self._check_bucket(Bucket)
        matching = sorted(k for k in self.objects if k.startswith(Prefix))
        batch = matching[:MaxKeys]
        return {
            "Contents": [{"Key": k} for k in batch],
            "IsTruncated": len(matching) > MaxKeys,
        }

    def delete_objects(self, *, Bucket: str, Delete: dict[str, Any]) -> dict[str, Any]:
        self._check_bucket(Bucket)
        for obj in Delete.get("Objects", []):
            self.objects.pop(obj["Key"], None)
        return {}


def _exercise_storage_contract(backend: StorageBackend, tmp_path: Path) -> None:
    user_id = uuid.uuid4()
    book_id = uuid.uuid4()
    orig_key = book_original_key(user_id, book_id, "PDF")
    cover_key = book_cover_key(user_id, book_id)
    thumb_key = book_thumbnail_key(user_id, book_id)

    assert backend.check_health().ok is True
    assert backend.exists(orig_key) is False
    assert backend.stat(orig_key) is None

    payload = b"0123456789ABCDEF"
    backend.put_bytes(orig_key, payload, content_type="application/pdf")
    assert backend.exists(orig_key) is True
    info = backend.stat(orig_key)
    assert info is not None
    assert info.size_bytes == len(payload)
    assert backend.get_bytes(orig_key) == payload
    assert backend.get_range(orig_key, 2, 5) == b"2345"
    assert backend.get_range(orig_key, 12, 99) == b"CDEF"

    with pytest.raises(StorageInvalidRangeError):
        backend.get_range(orig_key, len(payload), len(payload) + 5)

    # put_file + prefix cleanup
    src_file = tmp_path / "cover-src.webp"
    src_file.write_bytes(b"RIFFWEBP")
    backend.put_file(cover_key, src_file, content_type="image/webp")
    backend.put_bytes(thumb_key, b"THUMB", content_type="image/webp")

    assert backend.get_bytes(cover_key) == b"RIFFWEBP"
    backend.delete(thumb_key)
    assert backend.exists(thumb_key) is False

    deleted = backend.delete_prefix(book_dir_prefix(user_id, book_id))
    assert deleted == 2
    assert backend.exists(orig_key) is False
    assert backend.exists(cover_key) is False
    with pytest.raises(StorageNotFoundError):
        backend.get_bytes(orig_key)

    # Path traversal keys rejected on both providers
    for bad_key in ("../escape", "/abs/path", "a\\b", "users//books", "users/./x"):
        with pytest.raises(StorageInvalidKeyError):
            backend.put_bytes(bad_key, b"bad")


def test_local_and_s3_storage_backends_parity(tmp_path: Path) -> None:
    """Exercise identical storage operations across LocalStorageBackend and S3StorageBackend."""
    local_root = tmp_path / "local-store"
    local_root.mkdir()
    local_backend = LocalStorageBackend(local_root)
    _exercise_storage_contract(local_backend, tmp_path)

    s3_client = _InMemoryS3Client("dogear-private")
    s3_backend = S3StorageBackend(
        bucket="dogear-private",
        prefix="tenant-a",
        client=s3_client,
    )
    _exercise_storage_contract(s3_backend, tmp_path)

    # Health failure on S3 returns ok=False without raising.
    s3_client.fail_health = True
    health = s3_backend.check_health()
    assert health.ok is False
    assert health.detail == "storage_unavailable"


def test_local_storage_atomic_write_leaves_no_partial_file_on_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Interrupted local storage writes clean up temp files and keep prior bytes intact."""
    root = tmp_path / "store"
    root.mkdir()
    backend = LocalStorageBackend(root)
    key = book_original_key(uuid.uuid4(), uuid.uuid4(), "EPUB")
    backend.put_bytes(key, b"original-bytes")

    def _fail_replace(_src: Path, _dst: Path) -> None:
        raise OSError("disk full")

    monkeypatch.setattr("app.services.storage.os.replace", _fail_replace)
    with pytest.raises(StorageUnavailableError):
        backend.put_bytes(key, b"corrupt-new-bytes")

    assert backend.get_bytes(key) == b"original-bytes"
    target = root / key
    leftover_tmp = [p for p in target.parent.iterdir() if p.name.startswith(".tmp-")]
    assert leftover_tmp == []


def test_s3_settings_validation_and_factory(tmp_path: Path) -> None:
    """Settings validate S3 configuration and create_storage_backend instantiates S3."""
    with pytest.raises(ValidationError, match="S3_BUCKET"):
        Settings(_env_file=None, storage_backend="s3")  # type: ignore[call-arg]

    with pytest.raises(ValidationError, match="S3_ACCESS_KEY_ID"):
        Settings(
            _env_file=None,  # type: ignore[call-arg]
            storage_backend="s3",
            s3_bucket="dogear-bucket",
            s3_access_key_id="only-key",
        )

    s3_settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        storage_backend="s3",
        s3_bucket="dogear-bucket",
        s3_endpoint_url="http://127.0.0.1:9000",
        s3_access_key_id="minioadmin",
        s3_secret_access_key="minioadmin",
    )
    backend = create_storage_backend(s3_settings)
    assert isinstance(backend, S3StorageBackend)

    local_settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        storage_backend="local",
        storage_root=tmp_path,
    )
    assert isinstance(create_storage_backend(local_settings), LocalStorageBackend)
