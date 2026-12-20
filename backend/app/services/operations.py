"""Coordinated storage backup/restore, checksum verification, and host recovery helpers."""

from __future__ import annotations

import hashlib
import json
import os
import posixpath
import shutil
import tarfile
import tempfile
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, BinaryIO

from sqlalchemy import select
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

from app.core.logging import get_logger
from app.models.library import Book
from app.services.activity import recover_abandoned_reading_sessions
from app.services.storage import (
    StorageBackend,
    StorageError,
    StorageNotFoundError,
    book_original_key,
    validate_storage_key,
)
from app.services.uploads import cleanup_expired_staging, recover_interrupted_books

logger = get_logger(__name__)

STORAGE_MANIFEST_FILENAME = "storage-manifest.json"
BACKUP_CHUNK_SIZE = 256 * 1024


class BackupVerificationError(Exception):
    """Raised when a backup bundle fails integrity or checksum validation."""


def _sha256_file(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as fh:
        while chunk := fh.read(BACKUP_CHUNK_SIZE):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def _content_type_for_key(key: str) -> str:
    lowered = key.lower()
    if lowered.endswith(".pdf"):
        return "application/pdf"
    if lowered.endswith(".epub"):
        return "application/epub+zip"
    if lowered.endswith(".webp"):
        return "image/webp"
    if lowered.endswith(".json"):
        return "application/json"
    return "application/octet-stream"


@dataclass(frozen=True, slots=True)
class StorageBackupSummary:
    """Result returned after exporting storage objects to a backup directory."""

    object_count: int
    total_bytes: int
    manifest_path: Path


@dataclass(frozen=True, slots=True)
class StorageRestoreSummary:
    """Result returned after verifying and restoring objects into target storage."""

    restored_objects: int
    total_bytes: int


@dataclass(frozen=True, slots=True)
class ChecksumVerificationSummary:
    """Result of validating every book record's original storage object checksum."""

    checked_books: int
    verified_books: int
    missing_books: list[str]
    mismatched_books: list[str]


def backup_storage(
    storage: StorageBackend,
    *,
    dest_dir: Path,
    prefix: str = "users/",
) -> StorageBackupSummary:
    """Export persistent storage objects under prefix to dest_dir with SHA-256 manifest."""
    dest_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(dest_dir, 0o700)
    files_root = dest_dir / "files"
    files_root.mkdir(parents=True, exist_ok=True)
    os.chmod(files_root, 0o700)
    resolved_files_root = files_root.resolve()

    keys = sorted(storage.list_prefix(prefix))
    entries: list[dict[str, Any]] = []
    total_bytes = 0

    for raw_key in keys:
        key = validate_storage_key(raw_key)
        target_path = (resolved_files_root / key).resolve()
        if not target_path.is_relative_to(resolved_files_root):
            raise BackupVerificationError(f"Backup object key escapes directory: {key}")
        target_path.parent.mkdir(parents=True, exist_ok=True)

        fd, tmp_name = tempfile.mkstemp(prefix=".bak-", dir=str(target_path.parent))
        tmp_path = Path(tmp_name)
        try:
            os.close(fd)
            storage.download_to_path(key, tmp_path)
            os.chmod(tmp_path, 0o600)
            sha256_hex, size_bytes = _sha256_file(tmp_path)
            shutil.move(str(tmp_path), str(target_path))
        finally:
            tmp_path.unlink(missing_ok=True)

        total_bytes += size_bytes
        entries.append(
            {
                "key": key,
                "sha256": sha256_hex,
                "size_bytes": size_bytes,
            }
        )

    manifest_payload = {
        "format": "dogear-storage-manifest-v1",
        "created_at": datetime.now(UTC).isoformat(),
        "prefix": prefix,
        "object_count": len(entries),
        "total_bytes": total_bytes,
        "objects": entries,
    }
    manifest_path = dest_dir / STORAGE_MANIFEST_FILENAME
    manifest_tmp = dest_dir / f".{STORAGE_MANIFEST_FILENAME}.tmp"
    manifest_tmp.write_text(json.dumps(manifest_payload, indent=2) + "\n", encoding="utf-8")
    os.chmod(manifest_tmp, 0o600)
    manifest_tmp.replace(manifest_path)

    logger.info(
        "storage_backup_completed",
        object_count=len(entries),
        total_bytes=total_bytes,
    )
    return StorageBackupSummary(
        object_count=len(entries),
        total_bytes=total_bytes,
        manifest_path=manifest_path,
    )


def _collect_storage_backup_items(
    source_dir: Path,
    *,
    verify_checksums: bool = True,
) -> tuple[list[tuple[str, Path, int]], int]:
    manifest_path = source_dir / STORAGE_MANIFEST_FILENAME
    if not manifest_path.is_file():
        raise BackupVerificationError(f"Missing storage manifest: {manifest_path}")

    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        raw_objects = manifest["objects"]
        if not isinstance(raw_objects, list):
            raise ValueError("objects must be a list")
    except (OSError, json.JSONDecodeError, KeyError, TypeError, ValueError) as exc:
        raise BackupVerificationError("Invalid storage manifest format.") from exc

    files_root = (source_dir / "files").resolve()
    verified_items: list[tuple[str, Path, int]] = []
    total_bytes = 0

    for entry in raw_objects:
        if not isinstance(entry, dict):
            raise BackupVerificationError("Invalid object entry in storage manifest.")
        key = validate_storage_key(str(entry["key"]))
        expected_sha = str(entry["sha256"])
        expected_size = int(entry["size_bytes"])

        src_file = (files_root / key).resolve()
        if not src_file.is_relative_to(files_root) or not src_file.is_file():
            raise BackupVerificationError(f"Missing backup file for key: {key}")

        if verify_checksums:
            actual_sha, actual_size = _sha256_file(src_file)
            if actual_sha != expected_sha or actual_size != expected_size:
                raise BackupVerificationError(
                    f"Backup checksum/size mismatch for {key}: "
                    f"expected {expected_sha} ({expected_size}B), "
                    f"got {actual_sha} ({actual_size}B)"
                )
        verified_items.append((key, src_file, expected_size))
        total_bytes += expected_size

    return verified_items, total_bytes


def verify_storage_backup(source_dir: Path) -> StorageRestoreSummary:
    """Validate storage-manifest.json and every backed-up file SHA-256 without mutating state."""
    verified_items, total_bytes = _collect_storage_backup_items(
        source_dir,
        verify_checksums=True,
    )
    return StorageRestoreSummary(
        restored_objects=len(verified_items),
        total_bytes=total_bytes,
    )


def restore_storage(
    storage: StorageBackend,
    *,
    source_dir: Path,
    verify_checksums: bool = True,
    clean_target: bool = False,
    prefix: str = "users/",
) -> StorageRestoreSummary:
    """Verify backup manifest digests and restore objects to local or S3 storage."""
    verified_items, total_bytes = _collect_storage_backup_items(
        source_dir,
        verify_checksums=verify_checksums,
    )

    if clean_target:
        storage.delete_prefix(prefix)

    for key, src_file, _ in verified_items:
        storage.put_file(key, src_file, content_type=_content_type_for_key(key))

    logger.info(
        "storage_restore_completed",
        restored_objects=len(verified_items),
        total_bytes=total_bytes,
        clean_target=clean_target,
    )
    return StorageRestoreSummary(
        restored_objects=len(verified_items),
        total_bytes=total_bytes,
    )


def backup_storage_tar_stream(
    storage: StorageBackend,
    *,
    output_stream: BinaryIO,
    prefix: str = "users/",
) -> StorageBackupSummary:
    """Export persistent storage objects with manifest as an uncompressed tar stream."""
    with tempfile.TemporaryDirectory(prefix="dogear-bak-tar-") as tmp_str:
        tmp_dir = Path(tmp_str)
        os.chmod(tmp_dir, 0o700)
        summary = backup_storage(storage, dest_dir=tmp_dir, prefix=prefix)
        with tarfile.open(fileobj=output_stream, mode="w|") as tar:
            tar.add(summary.manifest_path, arcname=STORAGE_MANIFEST_FILENAME)
            files_root = tmp_dir / "files"
            if files_root.exists():
                for item in sorted(files_root.rglob("*")):
                    if item.is_file():
                        rel = item.relative_to(tmp_dir).as_posix()
                        tar.add(item, arcname=rel)
        return StorageBackupSummary(
            object_count=summary.object_count,
            total_bytes=summary.total_bytes,
            manifest_path=Path(STORAGE_MANIFEST_FILENAME),
        )


def _safe_tar_extract(input_stream: BinaryIO, dest_dir: Path) -> None:
    resolved_dest = dest_dir.resolve()
    with tarfile.open(fileobj=input_stream, mode="r|*") as tar:
        for member in tar:
            raw_name = member.name.lstrip("./")
            if not raw_name or raw_name == ".":
                continue
            if member.issym() or member.islnk() or not (member.isreg() or member.isdir()):
                raise BackupVerificationError(f"Unsupported tar member type: {member.name}")
            normalized = posixpath.normpath(raw_name)
            if normalized.startswith("/") or normalized == ".." or normalized.startswith("../"):
                raise BackupVerificationError(f"Unsafe tar member path: {member.name}")
            target = (resolved_dest / normalized).resolve()
            if not target.is_relative_to(resolved_dest):
                raise BackupVerificationError(f"Tar member escapes destination: {member.name}")
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
                os.chmod(target, 0o700)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            extracted = tar.extractfile(member)
            if extracted is None:
                raise BackupVerificationError(f"Unable to extract tar member: {member.name}")
            with extracted, target.open("wb") as out:
                shutil.copyfileobj(extracted, out, length=BACKUP_CHUNK_SIZE)
            os.chmod(target, 0o600)


def restore_storage_tar_stream(
    storage: StorageBackend,
    *,
    input_stream: BinaryIO,
    verify_checksums: bool = True,
    clean_target: bool = False,
    prefix: str = "users/",
) -> StorageRestoreSummary:
    """Safely extract tar stream to private temp dir, verify digests, and restore storage."""
    with tempfile.TemporaryDirectory(prefix="dogear-rst-tar-") as tmp_str:
        tmp_dir = Path(tmp_str)
        os.chmod(tmp_dir, 0o700)
        _safe_tar_extract(input_stream, tmp_dir)
        return restore_storage(
            storage,
            source_dir=tmp_dir,
            verify_checksums=verify_checksums,
            clean_target=clean_target,
            prefix=prefix,
        )


def verify_book_storage_checksums(
    session: Session,
    storage: StorageBackend,
    *,
    user_id: uuid.UUID | None = None,
) -> ChecksumVerificationSummary:
    """Verify book records' original storage objects exist and match Book.checksum."""
    stmt = select(Book).order_by(Book.created_at.asc())
    if user_id is not None:
        stmt = stmt.where(Book.user_id == user_id)
    books = list(session.execute(stmt).scalars().all())
    verified = 0
    missing: list[str] = []
    mismatched: list[str] = []

    for book in books:
        orig_key = book_original_key(book.user_id, book.id, book.format)
        try:
            with storage.open_read_only_seekable(orig_key) as stream:
                digest = hashlib.sha256()
                size = 0
                while chunk := stream.read(BACKUP_CHUNK_SIZE):
                    digest.update(chunk)
                    size += len(chunk)
        except StorageNotFoundError:
            missing.append(str(book.id))
            continue
        except StorageError as exc:
            logger.warning(
                "book_checksum_verification_error",
                book_id=str(book.id),
                error_type=type(exc).__name__,
            )
            missing.append(str(book.id))
            continue

        if digest.hexdigest() != book.checksum or size != book.file_size_bytes:
            mismatched.append(str(book.id))
        else:
            verified += 1

    return ChecksumVerificationSummary(
        checked_books=len(books),
        verified_books=verified,
        missing_books=missing,
        mismatched_books=mismatched,
    )


def run_host_recovery(
    engine: Engine,
    session_factory: sessionmaker[Session],
    storage: StorageBackend,
    *,
    abandon_seconds: int,
) -> dict[str, int]:
    """Run startup-equivalent staging cleanup, processing recovery, and session recovery."""
    cleaned_staging = cleanup_expired_staging(storage, delete_orphan_bins=True)
    recovered_books = recover_interrupted_books(engine, session_factory)
    recovered_sessions = recover_abandoned_reading_sessions(
        session_factory,
        abandon_seconds=abandon_seconds,
        engine=engine,
    )
    return {
        "cleaned_staging_objects": cleaned_staging,
        "recovered_books": len(recovered_books),
        "recovered_sessions": recovered_sessions,
    }
