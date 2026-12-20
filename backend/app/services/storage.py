"""Private storage abstraction supporting local filesystem and S3-compatible backends."""

from __future__ import annotations

import contextlib
import io
import os
import shutil
import tempfile
import uuid
from collections import OrderedDict
from collections.abc import Iterator
from contextlib import AbstractContextManager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO, Protocol, cast

import boto3
from botocore.config import Config as BotoConfig
from botocore.exceptions import BotoCoreError, ClientError

from app.core.config import Settings
from app.core.logging import get_logger
from app.core.metrics import METRICS

logger = get_logger(__name__)


def _warn_storage_failure(
    event: str,
    *,
    backend: str,
    operation: str,
    exc: BaseException,
) -> None:
    METRICS.observe_storage_error(backend=backend, operation=operation)
    logger.warning(event, backend=backend, operation=operation, error_type=type(exc).__name__)


class StorageError(Exception):
    """Base exception for storage backend failures."""


class StorageInvalidKeyError(StorageError):
    """Raised when a storage key attempts path traversal or invalid syntax."""


class StorageNotFoundError(StorageError):
    """Raised when a requested storage object does not exist."""


class StorageInvalidRangeError(StorageError):
    """Raised when a byte range cannot be satisfied for an object."""


class StorageUnavailableError(StorageError):
    """Raised when the configured storage backend cannot complete an operation."""


@dataclass(frozen=True, slots=True)
class StorageObjectInfo:
    """Metadata returned by StorageBackend.stat."""

    key: str
    size_bytes: int
    etag: str | None = None


@dataclass(frozen=True, slots=True)
class StorageHealthResult:
    """Health check status returned by StorageBackend.check_health."""

    ok: bool
    detail: str | None = None


def validate_storage_key(key: str) -> str:
    """Validate and normalize a relative object key, rejecting path escapes."""
    if not key or "\x00" in key or "\\" in key or key.startswith("/"):
        raise StorageInvalidKeyError("Invalid storage key")
    parts = key.split("/")
    if any(part in {"", ".", ".."} for part in parts):
        raise StorageInvalidKeyError("Invalid storage key segment")
    return "/".join(parts)


def _validate_prefix(prefix: str) -> str:
    stripped = prefix.rstrip("/")
    if not stripped:
        raise StorageInvalidKeyError("Storage prefix must not be empty")
    return validate_storage_key(stripped) + "/"


def user_prefix_key(user_id: uuid.UUID) -> str:
    """Return the storage key prefix for all objects belonging to a user."""
    return f"users/{user_id}/"


def book_dir_prefix(user_id: uuid.UUID, book_id: uuid.UUID) -> str:
    """Return the storage key prefix for a single book's assets."""
    return f"users/{user_id}/books/{book_id}/"


def book_original_key(user_id: uuid.UUID, book_id: uuid.UUID, book_format: str) -> str:
    """Return the canonical storage key for a book's original file."""
    fmt = book_format.strip().lower()
    if fmt not in {"pdf", "epub"}:
        raise StorageInvalidKeyError(f"Unsupported book format for storage key: {book_format}")
    return f"users/{user_id}/books/{book_id}/original.{fmt}"


def book_cover_key(user_id: uuid.UUID, book_id: uuid.UUID) -> str:
    """Return the canonical storage key for a book's full cover image."""
    return f"users/{user_id}/books/{book_id}/cover.webp"


def book_thumbnail_key(user_id: uuid.UUID, book_id: uuid.UUID) -> str:
    """Return the canonical storage key for a book's thumbnail image."""
    return f"users/{user_id}/books/{book_id}/thumbnail.webp"


def staging_root_prefix() -> str:
    """Return the global prefix for staged duplicate uploads."""
    return "staging/"


def staging_user_prefix(user_id: uuid.UUID) -> str:
    """Return the per-user prefix for staged duplicate uploads."""
    return f"staging/{user_id}/"


def staging_bin_key(user_id: uuid.UUID, upload_id: uuid.UUID) -> str:
    """Return the storage key for a staged duplicate upload's binary payload."""
    return f"staging/{user_id}/{upload_id}.bin"


def staging_meta_key(user_id: uuid.UUID, upload_id: uuid.UUID) -> str:
    """Return the storage key for a staged duplicate upload's metadata."""
    return f"staging/{user_id}/{upload_id}.meta.json"


class StorageBackend(Protocol):
    """Unified private storage interface for local and S3-compatible providers."""

    def put_bytes(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
    ) -> None:
        """Persist bytes atomically under key."""

    def put_file(
        self,
        key: str,
        source_path: Path,
        *,
        content_type: str = "application/octet-stream",
    ) -> None:
        """Persist a local file under key."""

    def get_bytes(self, key: str) -> bytes:
        """Read full object bytes for key."""

    def download_to_path(self, key: str, dest_path: Path) -> None:
        """Download object bytes directly to a local file path."""

    def get_range(self, key: str, start: int, end_inclusive: int) -> bytes:
        """Read an inclusive byte range [start, end_inclusive] for key."""

    def iter_range(
        self,
        key: str,
        start: int,
        end_inclusive: int,
        *,
        chunk_size: int = 65536,
    ) -> Iterator[bytes]:
        """Stream an inclusive byte range [start, end_inclusive] in chunks."""

    def open_read_only_seekable(self, key: str) -> AbstractContextManager[BinaryIO]:
        """Open a read-only seekable binary handle without copying local files."""

    def stat(self, key: str) -> StorageObjectInfo | None:
        """Return size and optional ETag if object exists, else None."""

    def exists(self, key: str) -> bool:
        """Return True when object exists."""

    def list_prefix(self, prefix: str) -> list[str]:
        """List relative keys under prefix."""

    def delete(self, key: str) -> None:
        """Delete a single object idempotently."""

    def delete_prefix(self, prefix: str) -> int:
        """Delete all objects under prefix and return the number deleted."""

    def check_health(self) -> StorageHealthResult:
        """Verify backend connectivity and write/read/delete capability."""


class LocalStorageBackend:
    """Private filesystem storage rooted at STORAGE_ROOT with atomic writes."""

    def __init__(self, root: Path) -> None:
        self._root = root

    @property
    def root(self) -> Path:
        """Return configured storage root directory."""
        return self._root

    def _resolve_key_path(self, key: str) -> Path:
        normalized = validate_storage_key(key)
        resolved_root = self._root.resolve()
        candidate = (resolved_root / normalized).resolve()
        if not candidate.is_relative_to(resolved_root) or candidate == resolved_root:
            raise StorageInvalidKeyError("Storage key escapes root")
        return candidate

    def _resolve_prefix_path(self, prefix: str) -> Path:
        normalized_prefix = _validate_prefix(prefix).rstrip("/")
        resolved_root = self._root.resolve()
        candidate = (resolved_root / normalized_prefix).resolve()
        if not candidate.is_relative_to(resolved_root) or candidate == resolved_root:
            raise StorageInvalidKeyError("Storage prefix escapes root")
        return candidate

    def put_bytes(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
    ) -> None:
        _ = content_type
        target = self._resolve_key_path(key)
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(
                prefix=".tmp-",
                suffix=".part",
                dir=str(target.parent),
            )
            tmp_path = Path(tmp_name)
            try:
                view = memoryview(data)
                written = 0
                while written < len(view):
                    written += os.write(fd, view[written:])
                os.fsync(fd)
                os.close(fd)
                fd = -1
                os.replace(tmp_path, target)
            finally:
                if fd != -1:
                    os.close(fd)
                tmp_path.unlink(missing_ok=True)
        except OSError as exc:
            _warn_storage_failure(
                "local_storage_put_failed",
                backend="local",
                operation="put",
                exc=exc,
            )
            raise StorageUnavailableError("Unable to write object to local storage") from exc

    def put_file(
        self,
        key: str,
        source_path: Path,
        *,
        content_type: str = "application/octet-stream",
    ) -> None:
        _ = content_type
        target = self._resolve_key_path(key)
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(
                prefix=".tmp-",
                suffix=".part",
                dir=str(target.parent),
            )
            tmp_path = Path(tmp_name)
            try:
                with source_path.open("rb") as src, os.fdopen(fd, "wb") as dst:
                    fd = -1
                    shutil.copyfileobj(src, dst, length=1024 * 1024)
                    dst.flush()
                    os.fsync(dst.fileno())
                os.replace(tmp_path, target)
            finally:
                if fd != -1:
                    os.close(fd)
                tmp_path.unlink(missing_ok=True)
        except OSError as exc:
            logger.warning("local_storage_put_file_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to copy file to local storage") from exc

    def get_bytes(self, key: str) -> bytes:
        target = self._resolve_key_path(key)
        try:
            return target.read_bytes()
        except FileNotFoundError as exc:
            raise StorageNotFoundError(f"Object not found: {key}") from exc
        except OSError as exc:
            _warn_storage_failure(
                "local_storage_get_failed",
                backend="local",
                operation="get",
                exc=exc,
            )
            raise StorageUnavailableError("Unable to read object from local storage") from exc

    def download_to_path(self, key: str, dest_path: Path) -> None:
        target = self._resolve_key_path(key)
        try:
            with target.open("rb") as src, dest_path.open("wb") as dst:
                shutil.copyfileobj(src, dst, length=1024 * 1024)
        except FileNotFoundError as exc:
            raise StorageNotFoundError(f"Object not found: {key}") from exc
        except OSError as exc:
            _warn_storage_failure(
                "local_storage_download_failed",
                backend="local",
                operation="download",
                exc=exc,
            )
            raise StorageUnavailableError("Unable to read object from local storage") from exc

    def get_range(self, key: str, start: int, end_inclusive: int) -> bytes:
        if start < 0 or end_inclusive < start:
            raise StorageInvalidRangeError("Invalid byte range")
        target = self._resolve_key_path(key)
        try:
            size = target.stat().st_size
            if start >= size:
                raise StorageInvalidRangeError("Byte range start past end of object")
            clamped_end = min(end_inclusive, size - 1)
            length = clamped_end - start + 1
            with target.open("rb") as fh:
                fh.seek(start)
                return fh.read(length)
        except FileNotFoundError as exc:
            raise StorageNotFoundError(f"Object not found: {key}") from exc
        except StorageInvalidRangeError:
            raise
        except OSError as exc:
            logger.warning("local_storage_range_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to read range from local storage") from exc

    def iter_range(
        self,
        key: str,
        start: int,
        end_inclusive: int,
        *,
        chunk_size: int = 65536,
    ) -> Iterator[bytes]:
        if start < 0 or end_inclusive < start:
            raise StorageInvalidRangeError("Invalid byte range")
        target = self._resolve_key_path(key)
        try:
            size = target.stat().st_size
            if start >= size:
                raise StorageInvalidRangeError("Byte range start past end of object")
            clamped_end = min(end_inclusive, size - 1)
            remaining = clamped_end - start + 1
            fh = target.open("rb")
        except FileNotFoundError as exc:
            raise StorageNotFoundError(f"Object not found: {key}") from exc
        except StorageInvalidRangeError:
            raise
        except OSError as exc:
            logger.warning("local_storage_range_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to read range from local storage") from exc

        def _stream() -> Iterator[bytes]:
            nonlocal remaining
            try:
                fh.seek(start)
                while remaining > 0:
                    data = fh.read(min(chunk_size, remaining))
                    if not data:
                        break
                    remaining -= len(data)
                    yield data
            finally:
                fh.close()

        return _stream()

    @contextlib.contextmanager
    def open_read_only_seekable(self, key: str) -> Iterator[BinaryIO]:
        target = self._resolve_key_path(key)
        try:
            fh = target.open("rb")
        except FileNotFoundError as exc:
            raise StorageNotFoundError(f"Object not found: {key}") from exc
        except OSError as exc:
            _warn_storage_failure(
                "local_storage_open_failed",
                backend="local",
                operation="open",
                exc=exc,
            )
            raise StorageUnavailableError("Unable to open local storage object") from exc
        try:
            yield fh
        finally:
            fh.close()

    def stat(self, key: str) -> StorageObjectInfo | None:
        target = self._resolve_key_path(key)
        try:
            st = target.stat()
            if not target.is_file():
                return None
            return StorageObjectInfo(key=validate_storage_key(key), size_bytes=st.st_size)
        except FileNotFoundError:
            return None
        except OSError as exc:
            _warn_storage_failure(
                "local_storage_stat_failed",
                backend="local",
                operation="stat",
                exc=exc,
            )
            raise StorageUnavailableError("Unable to stat local storage object") from exc

    def exists(self, key: str) -> bool:
        return self.stat(key) is not None

    def list_prefix(self, prefix: str) -> list[str]:
        prefix_path = self._resolve_prefix_path(prefix)
        resolved_root = self._root.resolve()
        try:
            if not prefix_path.exists():
                return []
            keys = [
                item.relative_to(resolved_root).as_posix()
                for item in prefix_path.rglob("*")
                if item.is_file()
            ]
            return sorted(keys)
        except OSError as exc:
            logger.warning("local_storage_list_prefix_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to list objects from local storage") from exc

    def delete(self, key: str) -> None:
        target = self._resolve_key_path(key)
        try:
            target.unlink(missing_ok=True)
            self._prune_empty_parents(target.parent)
        except OSError as exc:
            logger.warning("local_storage_delete_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to delete object from local storage") from exc

    def delete_prefix(self, prefix: str) -> int:
        prefix_path = self._resolve_prefix_path(prefix)
        try:
            if not prefix_path.exists():
                return 0
            count = sum(1 for item in prefix_path.rglob("*") if item.is_file())
            shutil.rmtree(prefix_path)
            self._prune_empty_parents(prefix_path.parent)
            return count
        except OSError as exc:
            logger.warning("local_storage_delete_prefix_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to delete prefix from local storage") from exc

    def _prune_empty_parents(self, directory: Path) -> None:
        resolved_root = self._root.resolve()
        current = directory.resolve()
        while current != resolved_root and current.is_relative_to(resolved_root):
            try:
                current.rmdir()
            except OSError:
                break
            current = current.parent

    def check_health(self) -> StorageHealthResult:
        try:
            if not self._root.exists():
                METRICS.observe_storage_error(backend="local", operation="health_check")
                return StorageHealthResult(ok=False, detail="storage_root_missing")
            if not self._root.is_dir():
                METRICS.observe_storage_error(backend="local", operation="health_check")
                return StorageHealthResult(ok=False, detail="storage_root_not_directory")

            fd, probe_path_str = tempfile.mkstemp(
                prefix=".healthcheck-",
                suffix=".tmp",
                dir=str(self._root),
            )
            probe_path = Path(probe_path_str)
            try:
                os.write(fd, b"ok")
                os.close(fd)
                fd = -1
                if probe_path.read_bytes() != b"ok":
                    return StorageHealthResult(ok=False, detail="storage_probe_mismatch")
            finally:
                if fd != -1:
                    os.close(fd)
                probe_path.unlink(missing_ok=True)
            return StorageHealthResult(ok=True)
        except OSError as exc:
            _warn_storage_failure(
                "storage_check_failed",
                backend="local",
                operation="health_check",
                exc=exc,
            )
            return StorageHealthResult(ok=False, detail="storage_unavailable")


def _is_not_found_client_error(exc: ClientError) -> bool:
    code = str(exc.response.get("Error", {}).get("Code", ""))
    status_code = exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
    return code in {"NoSuchKey", "404", "NotFound"} or status_code == 404


class S3StorageBackend:
    """Private S3-compatible object storage backend."""

    def __init__(
        self,
        *,
        bucket: str,
        region: str = "us-east-1",
        endpoint_url: str | None = None,
        access_key_id: str | None = None,
        secret_access_key: str | None = None,
        use_path_style: bool = True,
        prefix: str = "",
        client: Any | None = None,
    ) -> None:
        self._bucket = bucket
        clean_prefix = prefix.strip().strip("/")
        self._prefix = f"{clean_prefix}/" if clean_prefix else ""
        if client is not None:
            self._client = client
        else:
            boto_config = BotoConfig(
                s3={"addressing_style": "path" if use_path_style else "virtual"},
                connect_timeout=2,
                read_timeout=5,
                retries={"max_attempts": 2, "mode": "standard"},
            )
            self._client = boto3.client(
                "s3",
                endpoint_url=endpoint_url,
                region_name=region,
                aws_access_key_id=access_key_id,
                aws_secret_access_key=secret_access_key,
                config=boto_config,
            )

    def _object_key(self, key: str) -> str:
        return f"{self._prefix}{validate_storage_key(key)}"

    def _object_prefix(self, prefix: str) -> str:
        return f"{self._prefix}{_validate_prefix(prefix)}"

    def put_bytes(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
    ) -> None:
        object_key = self._object_key(key)
        try:
            self._client.put_object(
                Bucket=self._bucket,
                Key=object_key,
                Body=data,
                ContentType=content_type,
            )
        except (ClientError, BotoCoreError) as exc:
            logger.warning("s3_storage_put_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to write object to S3 storage") from exc

    def put_file(
        self,
        key: str,
        source_path: Path,
        *,
        content_type: str = "application/octet-stream",
    ) -> None:
        object_key = self._object_key(key)
        try:
            with source_path.open("rb") as fh:
                self._client.upload_fileobj(
                    fh,
                    self._bucket,
                    object_key,
                    ExtraArgs={"ContentType": content_type},
                )
        except (ClientError, BotoCoreError, OSError) as exc:
            logger.warning("s3_storage_put_file_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to upload file to S3 storage") from exc

    def get_bytes(self, key: str) -> bytes:
        object_key = self._object_key(key)
        try:
            resp = self._client.get_object(Bucket=self._bucket, Key=object_key)
            body = resp["Body"]
            try:
                return bytes(body.read())
            finally:
                body.close()
        except ClientError as exc:
            if _is_not_found_client_error(exc):
                raise StorageNotFoundError(f"Object not found: {key}") from exc
            logger.warning("s3_storage_get_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to read object from S3 storage") from exc
        except BotoCoreError as exc:
            logger.warning("s3_storage_get_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to read object from S3 storage") from exc

    def download_to_path(self, key: str, dest_path: Path) -> None:
        object_key = self._object_key(key)
        try:
            resp = self._client.get_object(Bucket=self._bucket, Key=object_key)
            body = resp["Body"]
            try:
                with dest_path.open("wb") as fh:
                    while True:
                        chunk = body.read(1024 * 1024)
                        if not chunk:
                            break
                        fh.write(chunk)
            finally:
                body.close()
        except ClientError as exc:
            if _is_not_found_client_error(exc):
                raise StorageNotFoundError(f"Object not found: {key}") from exc
            logger.warning("s3_storage_download_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to download object from S3 storage") from exc
        except (BotoCoreError, OSError) as exc:
            logger.warning("s3_storage_download_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to download object from S3 storage") from exc

    def get_range(self, key: str, start: int, end_inclusive: int) -> bytes:
        if start < 0 or end_inclusive < start:
            raise StorageInvalidRangeError("Invalid byte range")
        object_key = self._object_key(key)
        try:
            resp = self._client.get_object(
                Bucket=self._bucket,
                Key=object_key,
                Range=f"bytes={start}-{end_inclusive}",
            )
            body = resp["Body"]
            try:
                return bytes(body.read())
            finally:
                body.close()
        except ClientError as exc:
            code = str(exc.response.get("Error", {}).get("Code", ""))
            status_code = exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
            if code == "InvalidRange" or status_code == 416:
                raise StorageInvalidRangeError("Byte range not satisfiable") from exc
            if _is_not_found_client_error(exc):
                raise StorageNotFoundError(f"Object not found: {key}") from exc
            logger.warning("s3_storage_range_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to read range from S3 storage") from exc
        except BotoCoreError as exc:
            logger.warning("s3_storage_range_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to read range from S3 storage") from exc

    def iter_range(
        self,
        key: str,
        start: int,
        end_inclusive: int,
        *,
        chunk_size: int = 65536,
    ) -> Iterator[bytes]:
        if start < 0 or end_inclusive < start:
            raise StorageInvalidRangeError("Invalid byte range")
        object_key = self._object_key(key)
        try:
            resp = self._client.get_object(
                Bucket=self._bucket,
                Key=object_key,
                Range=f"bytes={start}-{end_inclusive}",
            )
            body = resp["Body"]
        except ClientError as exc:
            code = str(exc.response.get("Error", {}).get("Code", ""))
            status_code = exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
            if code == "InvalidRange" or status_code == 416:
                raise StorageInvalidRangeError("Byte range not satisfiable") from exc
            if _is_not_found_client_error(exc):
                raise StorageNotFoundError(f"Object not found: {key}") from exc
            logger.warning("s3_storage_range_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to read range from S3 storage") from exc
        except BotoCoreError as exc:
            logger.warning("s3_storage_range_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to read range from S3 storage") from exc

        def _stream() -> Iterator[bytes]:
            try:
                while True:
                    chunk = body.read(chunk_size)
                    if not chunk:
                        break
                    yield bytes(chunk)
            finally:
                body.close()

        return _stream()

    @contextlib.contextmanager
    def open_read_only_seekable(self, key: str) -> Iterator[BinaryIO]:
        info = self.stat(key)
        if info is None:
            raise StorageNotFoundError(f"Object not found: {key}")
        raw_stream = _S3RangeRawStream(self, key, info.size_bytes)
        buffered = io.BufferedReader(raw_stream, buffer_size=65536)
        try:
            yield cast(BinaryIO, buffered)
        finally:
            buffered.close()

    def stat(self, key: str) -> StorageObjectInfo | None:
        object_key = self._object_key(key)
        try:
            resp = self._client.head_object(Bucket=self._bucket, Key=object_key)
            etag_raw = resp.get("ETag")
            etag = str(etag_raw).strip('"') if etag_raw else None
            return StorageObjectInfo(
                key=validate_storage_key(key),
                size_bytes=int(resp["ContentLength"]),
                etag=etag,
            )
        except ClientError as exc:
            if _is_not_found_client_error(exc):
                return None
            logger.warning("s3_storage_stat_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to stat object in S3 storage") from exc
        except BotoCoreError as exc:
            logger.warning("s3_storage_stat_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to stat object in S3 storage") from exc

    def exists(self, key: str) -> bool:
        return self.stat(key) is not None

    def list_prefix(self, prefix: str) -> list[str]:
        full_prefix = self._object_prefix(prefix)
        keys: list[str] = []
        continuation: str | None = None
        try:
            while True:
                kwargs: dict[str, Any] = {
                    "Bucket": self._bucket,
                    "Prefix": full_prefix,
                    "MaxKeys": 1000,
                }
                if continuation is not None:
                    kwargs["ContinuationToken"] = continuation
                page = self._client.list_objects_v2(**kwargs)
                for item in page.get("Contents", []):
                    raw_key = str(item["Key"])
                    if self._prefix and raw_key.startswith(self._prefix):
                        raw_key = raw_key[len(self._prefix) :]
                    keys.append(raw_key)
                if not page.get("IsTruncated"):
                    break
                continuation = page.get("NextContinuationToken")
            return sorted(keys)
        except (ClientError, BotoCoreError) as exc:
            logger.warning("s3_storage_list_prefix_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to list prefix from S3 storage") from exc

    def delete(self, key: str) -> None:
        object_key = self._object_key(key)
        try:
            self._client.delete_object(Bucket=self._bucket, Key=object_key)
        except (ClientError, BotoCoreError) as exc:
            logger.warning("s3_storage_delete_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to delete object from S3 storage") from exc

    def delete_prefix(self, prefix: str) -> int:
        full_prefix = self._object_prefix(prefix)
        deleted_count = 0
        continuation: str | None = None
        try:
            while True:
                kwargs: dict[str, Any] = {
                    "Bucket": self._bucket,
                    "Prefix": full_prefix,
                    "MaxKeys": 1000,
                }
                if continuation is not None:
                    kwargs["ContinuationToken"] = continuation
                page = self._client.list_objects_v2(**kwargs)
                contents = page.get("Contents", [])
                if contents:
                    objects = [{"Key": item["Key"]} for item in contents]
                    self._client.delete_objects(
                        Bucket=self._bucket,
                        Delete={"Objects": objects, "Quiet": True},
                    )
                    deleted_count += len(objects)
                if not page.get("IsTruncated"):
                    break
                continuation = page.get("NextContinuationToken")
            return deleted_count
        except (ClientError, BotoCoreError) as exc:
            logger.warning("s3_storage_delete_prefix_failed", error_type=type(exc).__name__)
            raise StorageUnavailableError("Unable to delete prefix from S3 storage") from exc

    def check_health(self) -> StorageHealthResult:
        probe_key = f"{self._prefix}.healthcheck-{uuid.uuid4().hex}.tmp"
        try:
            self._client.head_bucket(Bucket=self._bucket)
            self._client.put_object(
                Bucket=self._bucket,
                Key=probe_key,
                Body=b"ok",
                ContentType="text/plain",
            )
            resp = self._client.get_object(Bucket=self._bucket, Key=probe_key)
            body = resp["Body"]
            try:
                data = body.read()
            finally:
                body.close()
            if data != b"ok":
                return StorageHealthResult(ok=False, detail="storage_probe_mismatch")
            return StorageHealthResult(ok=True)
        except (ClientError, BotoCoreError) as exc:
            _warn_storage_failure(
                "s3_storage_check_failed",
                backend="s3",
                operation="health_check",
                exc=exc,
            )
            return StorageHealthResult(ok=False, detail="storage_unavailable")
        finally:
            with contextlib.suppress(ClientError, BotoCoreError):
                self._client.delete_object(Bucket=self._bucket, Key=probe_key)


class _S3RangeRawStream(io.RawIOBase):
    """Read-only seekable stream backed by S3 byte ranges with a small LRU block cache."""

    BLOCK_SIZE = 65536
    MAX_CACHED_BLOCKS = 16

    def __init__(self, backend: S3StorageBackend, key: str, size_bytes: int) -> None:
        super().__init__()
        self._backend = backend
        self._key = key
        self._size = size_bytes
        self._pos = 0
        self._blocks: OrderedDict[int, bytes] = OrderedDict()

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return True

    def writable(self) -> bool:
        return False

    def tell(self) -> int:
        return self._pos

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        if whence == io.SEEK_SET:
            target = offset
        elif whence == io.SEEK_CUR:
            target = self._pos + offset
        elif whence == io.SEEK_END:
            target = self._size + offset
        else:
            raise ValueError(f"Invalid whence: {whence}")
        if target < 0:
            raise ValueError("Negative seek position")
        self._pos = target
        return self._pos

    def _get_block(self, block_idx: int) -> bytes:
        cached = self._blocks.get(block_idx)
        if cached is not None:
            self._blocks.move_to_end(block_idx)
            return cached
        start = block_idx * self.BLOCK_SIZE
        end_inclusive = min(self._size - 1, start + self.BLOCK_SIZE - 1)
        data = self._backend.get_range(self._key, start, end_inclusive)
        self._blocks[block_idx] = data
        if len(self._blocks) > self.MAX_CACHED_BLOCKS:
            self._blocks.popitem(last=False)
        return data

    def readinto(self, buffer: Any) -> int:
        if self._pos >= self._size or self._size == 0:
            return 0
        view = memoryview(buffer)
        requested = len(view)
        if requested == 0:
            return 0
        total_read = 0
        while total_read < requested and self._pos < self._size:
            block_idx = self._pos // self.BLOCK_SIZE
            block_offset = self._pos % self.BLOCK_SIZE
            block = self._get_block(block_idx)
            available = len(block) - block_offset
            if available <= 0:
                break
            to_copy = min(requested - total_read, available)
            view[total_read : total_read + to_copy] = block[block_offset : block_offset + to_copy]
            self._pos += to_copy
            total_read += to_copy
        return total_read


def create_storage_backend(settings: Settings) -> LocalStorageBackend | S3StorageBackend:
    """Instantiate the configured private storage backend."""
    if settings.storage_backend == "s3":
        assert settings.s3_bucket is not None
        return S3StorageBackend(
            bucket=settings.s3_bucket,
            region=settings.s3_region,
            endpoint_url=settings.s3_endpoint_url,
            access_key_id=settings.s3_access_key_id,
            secret_access_key=settings.s3_secret_access_key,
            use_path_style=settings.s3_use_path_style,
            prefix=settings.s3_prefix,
        )
    return LocalStorageBackend(settings.storage_root)
