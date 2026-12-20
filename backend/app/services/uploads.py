"""Streaming multipart uploads, duplicate staging, extraction jobs, and startup recovery."""

from __future__ import annotations

import asyncio
import hashlib
import json
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Any

import anyio
import anyio.to_thread
from fastapi import Request, status
from python_multipart.multipart import MultipartParser, parse_options_header

if TYPE_CHECKING:
    from python_multipart.multipart import MultipartCallbacks
from sqlalchemy import delete, inspect, select, update
from sqlalchemy.engine import Engine
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Session, sessionmaker
from starlette.requests import ClientDisconnect

from app.core.config import Settings
from app.core.errors import AppError
from app.core.logging import get_logger
from app.core.metrics import METRICS
from app.models.document import DocumentText
from app.models.library import Book, Folder
from app.services.documents import (
    DocumentValidationError,
    extract_document,
    process_uploaded_cover_bytes,
    validate_document_file,
)
from app.services.storage import (
    StorageBackend,
    StorageError,
    StorageNotFoundError,
    StorageUnavailableError,
    book_cover_key,
    book_dir_prefix,
    book_original_key,
    book_thumbnail_key,
    staging_bin_key,
    staging_meta_key,
    staging_root_prefix,
)

logger = get_logger(__name__)

ALLOWED_EXTENSIONS: dict[str, str] = {
    ".pdf": "PDF",
    ".epub": "EPUB",
}


class ActiveUploadTracker:
    """In-process per-user upload slot tracker allowing concurrency across accounts."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._active_users: set[uuid.UUID] = set()

    def try_acquire(self, user_id: uuid.UUID) -> bool:
        """Reserve the user's single active upload slot."""
        with self._lock:
            if user_id in self._active_users:
                return False
            self._active_users.add(user_id)
            return True

    def release(self, user_id: uuid.UUID) -> None:
        """Release the user's active upload slot."""
        with self._lock:
            self._active_users.discard(user_id)


class BookProcessor:
    """Serializes background processing jobs (one job at a time per process)."""

    def __init__(self) -> None:
        self._processing_lock = threading.Lock()

    def process_book(
        self,
        *,
        book_id: uuid.UUID,
        session_factory: sessionmaker[Session],
        storage: StorageBackend,
    ) -> None:
        """Run validation, extraction, cover generation, and text indexing for one book."""
        with self._processing_lock:
            start = time.perf_counter()
            with session_factory() as session:
                book = session.get(Book, book_id)
                if book is None:
                    return
                if book.processing_status not in {"PENDING", "PROCESSING"}:
                    return

                book_format = book.format
                user_id = book.user_id
                original_filename = book.original_filename
                metadata_overrides = dict(book.metadata_overrides or {})
                has_cover_override = bool(metadata_overrides.get("cover"))

                book.processing_status = "PROCESSING"
                book.processing_error = None
                book.updated_at = datetime.now(UTC)
                session.commit()

            logger.info(
                "book_processing_started",
                book_id=str(book_id),
                format=book_format,
            )

            try:
                with tempfile.TemporaryDirectory(prefix="dogear-proc-") as tmp_dir_str:
                    local_path = Path(tmp_dir_str) / f"original.{book_format.lower()}"
                    storage.download_to_path(
                        book_original_key(user_id, book_id, book_format),
                        local_path,
                    )
                    extracted = extract_document(local_path, book_format)

                has_cover = has_cover_override
                if not has_cover_override and extracted.cover_webp and extracted.thumbnail_webp:
                    try:
                        storage.put_bytes(
                            book_cover_key(user_id, book_id),
                            extracted.cover_webp,
                            content_type="image/webp",
                        )
                        storage.put_bytes(
                            book_thumbnail_key(user_id, book_id),
                            extracted.thumbnail_webp,
                            content_type="image/webp",
                        )
                        has_cover = True
                    except StorageError as exc:
                        logger.warning(
                            "book_cover_store_failed",
                            book_id=str(book_id),
                            error_type=type(exc).__name__,
                        )
                        extracted.warnings.append("Cover artwork could not be saved.")
                        has_cover = False

                with session_factory() as session:
                    book = session.get(Book, book_id)
                    if book is None:
                        return

                    overrides = dict(book.metadata_overrides or {})
                    if not overrides.get("title"):
                        book.title = extracted.title or _default_title_from_filename(
                            original_filename
                        )
                    if not overrides.get("author"):
                        book.author = extracted.author
                    if not overrides.get("description") and extracted.description is not None:
                        book.description = extracted.description

                    book.page_count = extracted.page_count
                    book.table_of_contents = extracted.table_of_contents
                    book.has_cover = has_cover or bool(overrides.get("cover"))
                    book.search_available = len(extracted.text_chunks) > 0
                    if extracted.warnings:
                        book.processing_status = "READY_WITH_WARNINGS"
                        book.processing_error = " ".join(extracted.warnings)
                    else:
                        book.processing_status = "READY"
                        book.processing_error = None
                    book.updated_at = datetime.now(UTC)

                    session.execute(delete(DocumentText).where(DocumentText.book_id == book_id))
                    if extracted.text_chunks:
                        session.add_all(
                            [
                                DocumentText(
                                    book_id=book_id,
                                    position=chunk.position,
                                    source_reference=chunk.source_reference,
                                    content=chunk.content,
                                )
                                for chunk in extracted.text_chunks
                            ]
                        )
                    session.commit()

                final_status = "READY_WITH_WARNINGS" if extracted.warnings else "READY"
                duration_seconds = time.perf_counter() - start
                duration_ms = round(duration_seconds * 1000, 2)
                METRICS.observe_processing(
                    status_label=final_status,
                    duration_seconds=duration_seconds,
                )
                logger.info(
                    "book_processing_completed",
                    book_id=str(book_id),
                    status=final_status,
                    text_chunks=len(extracted.text_chunks),
                    has_cover=has_cover,
                    duration_ms=duration_ms,
                )
            except (DocumentValidationError, StorageError, Exception) as exc:
                duration_seconds = time.perf_counter() - start
                METRICS.observe_processing(
                    status_label="FAILED",
                    duration_seconds=duration_seconds,
                )
                reason = (
                    str(exc)
                    if isinstance(exc, DocumentValidationError)
                    else "Document could not be processed due to an internal or storage error."
                )
                logger.warning(
                    "book_processing_failed",
                    book_id=str(book_id),
                    error_type=type(exc).__name__,
                    reason=reason,
                )
                with session_factory() as session:
                    book = session.get(Book, book_id)
                    if book is not None:
                        book.processing_status = "FAILED"
                        book.processing_error = reason
                        book.search_available = False
                        book.updated_at = datetime.now(UTC)
                        session.execute(delete(DocumentText).where(DocumentText.book_id == book_id))
                        session.commit()


def _default_title_from_filename(filename: str) -> str:
    stem = Path(filename).stem.strip()
    return stem or filename


def _detect_format_from_filename(filename: str) -> str:
    clean_name = Path(filename).name.strip()
    ext = Path(clean_name).suffix.lower()
    fmt = ALLOWED_EXTENSIONS.get(ext)
    if fmt is None:
        raise AppError(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            code="unsupported_media_type",
            message="Choose a PDF or EPUB file.",
        )
    return fmt


def _extract_disposition_filename(header_value: bytes) -> str:
    raw = header_value.decode("utf-8", errors="replace")
    _, params = parse_options_header(raw)
    raw_name = params.get(b"filename")
    if not raw_name:
        return ""
    decoded = raw_name.decode("utf-8", errors="replace").replace("\x00", "")
    return Path(decoded).name.strip()


def _extract_disposition_name(header_value: bytes) -> str:
    raw = header_value.decode("utf-8", errors="replace")
    _, params = parse_options_header(raw)
    raw_name = params.get(b"name")
    if not raw_name:
        return ""
    return raw_name.decode("utf-8", errors="replace").strip()


@dataclass(slots=True)
class StreamedUpload:
    """Result of streaming a multipart upload request to a temporary file."""

    temp_path: Path
    original_filename: str
    file_size_bytes: int
    checksum: str
    folder_id_raw: str | None


class _MultipartTooLargeError(Exception):
    pass


class _MultipartMalformedError(Exception):
    pass


async def stream_multipart_book_upload(
    request: Request,
    *,
    max_file_bytes: int,
) -> StreamedUpload:
    """Stream multipart/form-data to a temp file, enforcing max_file_bytes on the fly."""
    content_type = request.headers.get("content-type", "")
    ctype, params = parse_options_header(content_type)
    boundary = params.get(b"boundary")
    if ctype != b"multipart/form-data" or not boundary:
        raise AppError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="invalid_multipart",
            message="Expected multipart/form-data upload.",
        )

    content_length_raw = request.headers.get("content-length")
    if content_length_raw:
        try:
            content_length = int(content_length_raw)
        except ValueError as exc:
            raise AppError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code="invalid_content_length",
                message="Invalid Content-Length header.",
            ) from exc
        if content_length > max_file_bytes + 1024 * 1024:
            raise AppError(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                code="payload_too_large",
                message="File exceeds the 125 MB upload limit.",
            )

    tmp_fd, tmp_name = tempfile.mkstemp(prefix="dogear-upload-", suffix=".tmp")
    tmp_path = Path(tmp_name)
    hasher = hashlib.sha256()

    state: dict[str, Any] = {
        "current_headers": {},
        "last_header_name": bytearray(),
        "last_header_val": bytearray(),
        "current_field": None,
        "file_seen": False,
        "original_filename": "",
        "file_bytes": 0,
        "folder_chunks": bytearray(),
        "finished": False,
    }

    def _flush_header() -> None:
        if state["last_header_name"]:
            name = bytes(state["last_header_name"]).decode("latin-1").lower().strip()
            val = bytes(state["last_header_val"]).strip()
            state["current_headers"][name] = val
            state["last_header_name"].clear()
            state["last_header_val"].clear()

    def on_part_begin() -> None:
        state["current_headers"] = {}
        state["last_header_name"].clear()
        state["last_header_val"].clear()
        state["current_field"] = None

    def on_header_field(data: bytes, start: int, end: int) -> None:
        state["last_header_name"].extend(data[start:end])

    def on_header_value(data: bytes, start: int, end: int) -> None:
        state["last_header_val"].extend(data[start:end])

    def on_header_end() -> None:
        _flush_header()

    def on_headers_finished() -> None:
        _flush_header()
        disp = state["current_headers"].get("content-disposition", b"")
        field_name = _extract_disposition_name(disp)
        state["current_field"] = field_name
        if field_name == "file":
            if state["file_seen"]:
                raise _MultipartMalformedError("Only one file per upload is allowed.")
            state["file_seen"] = True
            state["original_filename"] = _extract_disposition_filename(disp)

    def on_part_data(data: bytes, start: int, end: int) -> None:
        chunk = data[start:end]
        if not chunk:
            return
        field_name = state["current_field"]
        if field_name == "file":
            new_size = state["file_bytes"] + len(chunk)
            if new_size > max_file_bytes:
                raise _MultipartTooLargeError()
            written = 0
            view = memoryview(chunk)
            while written < len(view):
                written += os_write(tmp_fd, view[written:])
            hasher.update(chunk)
            state["file_bytes"] = new_size
        elif field_name == "folder_id":
            if len(state["folder_chunks"]) + len(chunk) > 256:
                raise _MultipartMalformedError("Invalid folder_id parameter.")
            state["folder_chunks"].extend(chunk)

    def on_part_end() -> None:
        state["current_field"] = None

    def on_end() -> None:
        state["finished"] = True

    callbacks: MultipartCallbacks = {
        "on_part_begin": on_part_begin,
        "on_header_field": on_header_field,
        "on_header_value": on_header_value,
        "on_header_end": on_header_end,
        "on_headers_finished": on_headers_finished,
        "on_part_data": on_part_data,
        "on_part_end": on_part_end,
        "on_end": on_end,
    }
    parser = MultipartParser(boundary, callbacks=callbacks)

    fd_closed = False
    try:
        async for body_chunk in request.stream():
            if body_chunk:
                parser.write(body_chunk)
        parser.finalize()
        if not state["finished"]:
            raise _MultipartMalformedError("Incomplete multipart upload stream.")
        os_close(tmp_fd)
        fd_closed = True
    except _MultipartTooLargeError as exc:
        if not fd_closed:
            os_close(tmp_fd)
        tmp_path.unlink(missing_ok=True)
        raise AppError(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            code="payload_too_large",
            message="File exceeds the 125 MB upload limit.",
        ) from exc
    except (ClientDisconnect, anyio.get_cancelled_exc_class()) as exc:
        if not fd_closed:
            os_close(tmp_fd)
        tmp_path.unlink(missing_ok=True)
        if isinstance(exc, ClientDisconnect):
            raise AppError(
                status_code=499, code="upload_cancelled", message="Upload cancelled."
            ) from exc
        raise
    except (_MultipartMalformedError, ValueError) as exc:
        if not fd_closed:
            os_close(tmp_fd)
        tmp_path.unlink(missing_ok=True)
        raise AppError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="invalid_multipart",
            message=str(exc) or "Malformed multipart upload.",
        ) from exc
    except Exception:
        if not fd_closed:
            os_close(tmp_fd)
        tmp_path.unlink(missing_ok=True)
        raise

    if not state["file_seen"] or state["file_bytes"] <= 0:
        tmp_path.unlink(missing_ok=True)
        raise AppError(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code="empty_upload",
            message="Choose a non-empty PDF or EPUB file.",
        )

    folder_raw = bytes(state["folder_chunks"]).decode("utf-8", errors="replace").strip() or None
    return StreamedUpload(
        temp_path=tmp_path,
        original_filename=state["original_filename"] or "book",
        file_size_bytes=int(state["file_bytes"]),
        checksum=hasher.hexdigest(),
        folder_id_raw=folder_raw,
    )


def os_write(fd: int, data: memoryview) -> int:
    import os

    return os.write(fd, data)


def os_close(fd: int) -> None:
    import os

    os.close(fd)


async def _validate_optional_folder(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    folder_id_raw: str | None,
) -> uuid.UUID | None:
    if folder_id_raw is None:
        return None
    try:
        folder_uuid = uuid.UUID(folder_id_raw)
    except ValueError as exc:
        raise AppError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="invalid_folder_id",
            message="Invalid folder identifier.",
        ) from exc

    exists = (
        await db.execute(
            select(Folder.id).where(Folder.id == folder_uuid, Folder.user_id == user_id)
        )
    ).scalar_one_or_none()
    if exists is None:
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="folder_not_found",
            message="Folder not found.",
        )
    return folder_uuid


async def handle_book_upload(
    request: Request,
    *,
    db: AsyncSession,
    storage: StorageBackend,
    settings: Settings,
    upload_tracker: ActiveUploadTracker,
    user_id: uuid.UUID,
) -> tuple[uuid.UUID, str]:
    """Stream, validate, deduplicate/stage, and persist an uploaded book."""
    if not upload_tracker.try_acquire(user_id):
        raise AppError(
            status_code=status.HTTP_409_CONFLICT,
            code="upload_in_progress",
            message="Another upload is already in progress for this account.",
        )

    streamed: StreamedUpload | None = None
    try:
        streamed = await stream_multipart_book_upload(
            request,
            max_file_bytes=settings.max_upload_bytes,
        )
        folder_uuid = await _validate_optional_folder(
            db,
            user_id=user_id,
            folder_id_raw=streamed.folder_id_raw,
        )
        book_format = _detect_format_from_filename(streamed.original_filename)

        try:
            await anyio.to_thread.run_sync(
                validate_document_file,
                streamed.temp_path,
                book_format,
            )
        except DocumentValidationError as exc:
            status_code = (
                status.HTTP_415_UNSUPPORTED_MEDIA_TYPE
                if any(
                    marker in str(exc).lower()
                    for marker in ("password-protected", "drm", "fixed-layout", "unsupported")
                )
                else status.HTTP_422_UNPROCESSABLE_CONTENT
            )
            raise AppError(
                status_code=status_code,
                code="invalid_document",
                message=str(exc),
            ) from exc

        existing_book_id = (
            await db.execute(
                select(Book.id)
                .where(
                    Book.user_id == user_id,
                    Book.checksum == streamed.checksum,
                    Book.deleted_at.is_(None),
                )
                .order_by(Book.created_at.desc(), Book.id.desc())
                .limit(1)
            )
        ).scalar_one_or_none()

        if existing_book_id is not None:
            upload_id = uuid.uuid4()
            expires_at = datetime.now(UTC) + timedelta(minutes=settings.upload_staging_ttl_minutes)
            bin_key = staging_bin_key(user_id, upload_id)
            meta_key = staging_meta_key(user_id, upload_id)
            meta_payload = json.dumps(
                {
                    "upload_id": str(upload_id),
                    "user_id": str(user_id),
                    "folder_id": str(folder_uuid) if folder_uuid else None,
                    "original_filename": streamed.original_filename,
                    "format": book_format,
                    "file_size_bytes": streamed.file_size_bytes,
                    "checksum": streamed.checksum,
                    "expires_at": expires_at.isoformat(),
                    "consumed": False,
                }
            ).encode("utf-8")

            try:
                await anyio.to_thread.run_sync(storage.put_file, bin_key, streamed.temp_path)
                await anyio.to_thread.run_sync(
                    lambda: storage.put_bytes(
                        meta_key, meta_payload, content_type="application/json"
                    )
                )
            except StorageError as exc:
                await anyio.to_thread.run_sync(storage.delete, bin_key)
                await anyio.to_thread.run_sync(storage.delete, meta_key)
                METRICS.observe_upload(outcome="error")
                raise AppError(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    code="storage_unavailable",
                    message="Storage backend is temporarily unavailable.",
                ) from exc

            METRICS.observe_upload(outcome="duplicate", size_bytes=streamed.file_size_bytes)
            raise AppError(
                status_code=status.HTTP_409_CONFLICT,
                code="duplicate",
                message="This file matches an existing book in your library.",
                extra={
                    "existing_book_id": str(existing_book_id),
                    "upload_id": str(upload_id),
                    "expires_at": expires_at.isoformat(),
                },
            )

        book_id = uuid.uuid4()
        orig_key = book_original_key(user_id, book_id, book_format)
        try:
            await anyio.to_thread.run_sync(storage.put_file, orig_key, streamed.temp_path)
        except StorageError as exc:
            METRICS.observe_upload(outcome="error")
            raise AppError(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                code="storage_unavailable",
                message="Storage backend is temporarily unavailable.",
            ) from exc

        now = datetime.now(UTC)
        book = Book(
            id=book_id,
            user_id=user_id,
            folder_id=folder_uuid,
            title=_default_title_from_filename(streamed.original_filename),
            original_filename=streamed.original_filename,
            format=book_format,
            file_size_bytes=streamed.file_size_bytes,
            checksum=streamed.checksum,
            has_cover=False,
            search_available=False,
            processing_status="PENDING",
            metadata_overrides={},
            created_at=now,
            updated_at=now,
        )
        db.add(book)
        try:
            await db.commit()
        except Exception:
            await db.rollback()
            await anyio.to_thread.run_sync(
                storage.delete_prefix,
                book_dir_prefix(user_id, book_id),
            )
            raise

        METRICS.observe_upload(outcome="accepted", size_bytes=streamed.file_size_bytes)
        logger.info(
            "book_upload_accepted",
            user_id=str(user_id),
            book_id=str(book_id),
            format=book_format,
            size_bytes=streamed.file_size_bytes,
        )
        return book_id, "PENDING"
    finally:
        if streamed is not None:
            streamed.temp_path.unlink(missing_ok=True)
        upload_tracker.release(user_id)


async def confirm_staged_upload(
    *,
    db: AsyncSession,
    storage: StorageBackend,
    staging_lock: asyncio.Lock,
    user_id: uuid.UUID,
    upload_id: uuid.UUID,
) -> tuple[uuid.UUID, str]:
    """Consume a staged duplicate upload once and create an independent PENDING book."""
    async with staging_lock:
        meta_key = staging_meta_key(user_id, upload_id)
        bin_key = staging_bin_key(user_id, upload_id)
        try:
            raw_meta = await anyio.to_thread.run_sync(storage.get_bytes, meta_key)
        except StorageNotFoundError as exc:
            raise AppError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="upload_not_found",
                message="Staged upload not found.",
            ) from exc
        except StorageUnavailableError as exc:
            raise AppError(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                code="storage_unavailable",
                message="Storage backend is temporarily unavailable.",
            ) from exc

        try:
            meta: dict[str, Any] = json.loads(raw_meta.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise AppError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="upload_not_found",
                message="Staged upload metadata is invalid.",
            ) from exc

        if meta.get("user_id") != str(user_id):
            raise AppError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="upload_not_found",
                message="Staged upload not found.",
            )
        if meta.get("consumed"):
            raise AppError(
                status_code=status.HTTP_409_CONFLICT,
                code="upload_already_consumed",
                message="This staged upload has already been confirmed.",
            )

        expires_at = datetime.fromisoformat(str(meta["expires_at"]))
        if expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=UTC)
        if expires_at <= datetime.now(UTC):
            await anyio.to_thread.run_sync(storage.delete, bin_key)
            await anyio.to_thread.run_sync(storage.delete, meta_key)
            raise AppError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="upload_expired",
                message="Staged upload has expired.",
            )

        folder_uuid = await _validate_optional_folder(
            db,
            user_id=user_id,
            folder_id_raw=meta.get("folder_id"),
        )

        # Mark consumed before copying so replay is rejected deterministically.
        consumed_meta = dict(meta)
        consumed_meta["consumed"] = True
        consumed_meta["consumed_at"] = datetime.now(UTC).isoformat()
        await anyio.to_thread.run_sync(
            lambda: storage.put_bytes(
                meta_key,
                json.dumps(consumed_meta).encode("utf-8"),
                content_type="application/json",
            )
        )

        book_id = uuid.uuid4()
        book_format = str(meta["format"])
        orig_key = book_original_key(user_id, book_id, book_format)

        try:
            with tempfile.TemporaryDirectory(prefix="dogear-confirm-") as tmp_dir:
                tmp_file = Path(tmp_dir) / f"original.{book_format.lower()}"
                await anyio.to_thread.run_sync(storage.download_to_path, bin_key, tmp_file)
                await anyio.to_thread.run_sync(storage.put_file, orig_key, tmp_file)

            now = datetime.now(UTC)
            book = Book(
                id=book_id,
                user_id=user_id,
                folder_id=folder_uuid,
                title=_default_title_from_filename(str(meta["original_filename"])),
                original_filename=str(meta["original_filename"]),
                format=book_format,
                file_size_bytes=int(meta["file_size_bytes"]),
                checksum=str(meta["checksum"]),
                has_cover=False,
                search_available=False,
                processing_status="PENDING",
                metadata_overrides={},
                created_at=now,
                updated_at=now,
            )
            db.add(book)
            await db.commit()
        except StorageNotFoundError as exc:
            await db.rollback()
            raise AppError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="upload_not_found",
                message="Staged upload payload not found.",
            ) from exc
        except Exception as exc:
            await db.rollback()
            await anyio.to_thread.run_sync(
                storage.delete_prefix,
                book_dir_prefix(user_id, book_id),
            )
            # Revert consumed marker only if book creation failed before commit.
            await anyio.to_thread.run_sync(
                lambda: storage.put_bytes(
                    meta_key,
                    json.dumps(meta).encode("utf-8"),
                    content_type="application/json",
                )
            )
            if isinstance(exc, StorageError):
                raise AppError(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    code="storage_unavailable",
                    message="Storage backend is temporarily unavailable.",
                ) from exc
            raise

        await anyio.to_thread.run_sync(storage.delete, bin_key)
        logger.info(
            "book_duplicate_confirmed",
            user_id=str(user_id),
            book_id=str(book_id),
            upload_id=str(upload_id),
        )
        return book_id, "PENDING"


async def cancel_staged_upload(
    *,
    storage: StorageBackend,
    staging_lock: asyncio.Lock,
    user_id: uuid.UUID,
    upload_id: uuid.UUID,
) -> None:
    """Cancel and delete a staged duplicate upload owned by user_id."""
    async with staging_lock:
        meta_key = staging_meta_key(user_id, upload_id)
        bin_key = staging_bin_key(user_id, upload_id)
        try:
            raw_meta = await anyio.to_thread.run_sync(storage.get_bytes, meta_key)
        except StorageNotFoundError as exc:
            raise AppError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="upload_not_found",
                message="Staged upload not found.",
            ) from exc
        except StorageUnavailableError as exc:
            raise AppError(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                code="storage_unavailable",
                message="Storage backend is temporarily unavailable.",
            ) from exc

        try:
            meta: dict[str, Any] = json.loads(raw_meta.decode("utf-8"))
        except UnicodeDecodeError, json.JSONDecodeError:
            meta = {}

        if meta.get("user_id") != str(user_id):
            raise AppError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="upload_not_found",
                message="Staged upload not found.",
            )

        await anyio.to_thread.run_sync(storage.delete, bin_key)
        await anyio.to_thread.run_sync(storage.delete, meta_key)


async def queue_book_retry(
    *,
    db: AsyncSession,
    storage: StorageBackend,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
) -> tuple[uuid.UUID, str]:
    """Reset an owned book back to PENDING for manual processing retry."""
    book = (
        await db.execute(
            select(Book).where(
                Book.id == book_id,
                Book.user_id == user_id,
                Book.deleted_at.is_(None),
            )
        )
    ).scalar_one_or_none()
    if book is None:
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="book_not_found",
            message="Book not found.",
        )

    if book.processing_status in {"PENDING", "PROCESSING"}:
        raise AppError(
            status_code=status.HTTP_409_CONFLICT,
            code="processing_in_progress",
            message="Book processing is already queued or running.",
        )

    orig_key = book_original_key(user_id, book_id, book.format)
    try:
        exists = await anyio.to_thread.run_sync(storage.exists, orig_key)
    except StorageError as exc:
        raise AppError(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="storage_unavailable",
            message="Storage backend is temporarily unavailable.",
        ) from exc
    if not exists:
        raise AppError(
            status_code=status.HTTP_409_CONFLICT,
            code="original_missing",
            message="Original book file is missing from storage.",
        )

    book.processing_status = "PENDING"
    book.processing_error = None
    book.updated_at = datetime.now(UTC)
    await db.commit()
    logger.info("book_retry_queued", user_id=str(user_id), book_id=str(book_id))
    return book.id, "PENDING"


async def replace_book_cover(
    *,
    db: AsyncSession,
    storage: StorageBackend,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
    raw_bytes: bytes,
) -> Book:
    """Validate and save replacement cover artwork, preserving cover override on retries."""
    book = (
        await db.execute(
            select(Book).where(
                Book.id == book_id,
                Book.user_id == user_id,
                Book.deleted_at.is_(None),
            )
        )
    ).scalar_one_or_none()
    if book is None:
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="book_not_found",
            message="Book not found.",
        )

    try:
        cover_webp, thumb_webp = await anyio.to_thread.run_sync(
            process_uploaded_cover_bytes,
            raw_bytes,
        )
    except Exception as exc:
        raise AppError(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            code="invalid_cover_image",
            message=str(exc),
        ) from exc

    try:
        await anyio.to_thread.run_sync(
            lambda: storage.put_bytes(
                book_cover_key(user_id, book_id),
                cover_webp,
                content_type="image/webp",
            )
        )
        await anyio.to_thread.run_sync(
            lambda: storage.put_bytes(
                book_thumbnail_key(user_id, book_id),
                thumb_webp,
                content_type="image/webp",
            )
        )
    except StorageError as exc:
        raise AppError(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="storage_unavailable",
            message="Storage backend is temporarily unavailable.",
        ) from exc

    overrides = dict(book.metadata_overrides or {})
    overrides["cover"] = True
    book.metadata_overrides = overrides
    book.has_cover = True
    book.updated_at = datetime.now(UTC)
    await db.commit()
    await db.refresh(book)
    return book


def cleanup_expired_staging(
    storage: StorageBackend,
    *,
    now: datetime | None = None,
    delete_orphan_bins: bool = False,
) -> int:
    """Delete expired staged upload artifacts (and orphan .bin files on startup)."""
    current = now or datetime.now(UTC)
    try:
        keys = storage.list_prefix(staging_root_prefix())
    except StorageError as exc:
        logger.warning("staging_cleanup_list_failed", error_type=type(exc).__name__)
        return 0

    meta_keys = {k for k in keys if k.endswith(".meta.json")}
    bin_keys = {k for k in keys if k.endswith(".bin")}
    deleted = 0

    for meta_key in meta_keys:
        stem = meta_key[: -len(".meta.json")]
        bin_key = f"{stem}.bin"
        should_delete = False
        try:
            data = json.loads(storage.get_bytes(meta_key).decode("utf-8"))
            expires_at = datetime.fromisoformat(str(data["expires_at"]))
            if expires_at.tzinfo is None:
                expires_at = expires_at.replace(tzinfo=UTC)
            if expires_at <= current:
                should_delete = True
        except (StorageError, ValueError, TypeError, KeyError, OverflowError) as exc:
            # A transient read error or malformed metadata is not proof of expiry.
            logger.warning("staging_expiry_unknown", error_type=type(exc).__name__)
            continue

        if should_delete:
            try:
                if bin_key in bin_keys:
                    storage.delete(bin_key)
                    deleted += 1
                storage.delete(meta_key)
                deleted += 1
            except StorageError as exc:
                logger.warning("staging_cleanup_delete_failed", error_type=type(exc).__name__)

    if delete_orphan_bins:
        for bin_key in bin_keys:
            stem = bin_key[: -len(".bin")]
            if f"{stem}.meta.json" not in meta_keys:
                try:
                    storage.delete(bin_key)
                    deleted += 1
                except StorageError as exc:
                    logger.warning("staging_orphan_delete_failed", error_type=type(exc).__name__)

    return deleted


def recover_interrupted_books(
    engine: Engine,
    session_factory: sessionmaker[Session],
) -> list[uuid.UUID]:
    """Reset interrupted PROCESSING books to PENDING and return queued book IDs."""
    try:
        with engine.connect() as conn:
            if not inspect(conn).has_table("books"):
                return []
    except Exception as exc:
        logger.warning("startup_recovery_db_unavailable", error_type=type(exc).__name__)
        return []

    with session_factory() as session:
        now = datetime.now(UTC)
        reset_ids = list(
            session.execute(
                update(Book)
                .where(Book.processing_status == "PROCESSING")
                .values(processing_status="PENDING", updated_at=now)
                .returning(Book.id)
            )
            .scalars()
            .all()
        )
        for bid in reset_ids:
            logger.warning(
                "book_processing_recovered",
                book_id=str(bid),
                previous_status="PROCESSING",
            )
        session.commit()

        pending_ids = list(
            session.execute(
                select(Book.id)
                .where(Book.processing_status == "PENDING")
                .order_by(Book.created_at.asc(), Book.id.asc())
            )
            .scalars()
            .all()
        )
        return pending_ids
