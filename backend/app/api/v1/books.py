"""Library and reader book endpoints: list, metadata, retry, trash, content, outline, EPUB."""

from __future__ import annotations

import functools
import uuid
from typing import Literal

import anyio.to_thread
from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Query,
    Request,
    Response,
    UploadFile,
    status,
)
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import Settings
from app.core.csrf import get_app_settings
from app.core.errors import AppError
from app.db.session import get_async_db
from app.models.identity import User
from app.schemas.library import (
    BookDetail,
    PaginatedBooks,
    UpdateBookMetadataRequest,
)
from app.schemas.reader import EpubManifestResponse, OutlineResponse
from app.schemas.uploads import UploadAcceptedResponse
from app.services.auth import AuthComponents
from app.services.library import (
    _book_to_detail,
    _get_progress_for_book,
    get_book_detail,
    get_owned_book_for_cover,
    list_books,
    read_book_cover_bytes,
    restore_book,
    trash_book,
    update_book_metadata,
)
from app.services.reader import (
    EPUB_CSP_HEADER,
    RangeNotSatisfiableError,
    build_epub_manifest,
    get_pdf_size_bytes,
    get_readable_book,
    load_sanitized_epub_resource,
    normalize_book_outline,
    parse_byte_range,
)
from app.services.storage import StorageBackend, book_original_key
from app.services.uploads import (
    BookProcessor,
    queue_book_retry,
    replace_book_cover,
)


def _get_storage(request: Request) -> StorageBackend:
    return request.app.state.storage  # type: ignore[no-any-return]


def _get_book_processor(request: Request) -> BookProcessor:
    return request.app.state.book_processor  # type: ignore[no-any-return]


def _get_sync_session_factory(request: Request) -> sessionmaker[Session]:
    return request.app.state.session_factory  # type: ignore[no-any-return]


async def _run_processing_job(
    processor: BookProcessor,
    book_id: uuid.UUID,
    session_factory: sessionmaker[Session],
    storage: StorageBackend,
) -> None:
    await anyio.to_thread.run_sync(
        functools.partial(
            processor.process_book,
            book_id=book_id,
            session_factory=session_factory,
            storage=storage,
        )
    )


def build_books_router(auth: AuthComponents) -> APIRouter:
    """Create the /books router bound to the provided AuthComponents."""
    router = APIRouter(prefix="/books", tags=["books"])

    @router.get("", response_model=PaginatedBooks)
    async def get_books(
        folder_id: str | None = Query(default=None),
        q: str | None = Query(default=None, max_length=200),
        trashed: bool = Query(default=False),
        sort: Literal["created_at", "last_read"] | None = Query(default=None),
        cursor: str | None = Query(default=None),
        limit: int = Query(default=30, ge=1, le=100),
        settings: Settings = Depends(get_app_settings),
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> PaginatedBooks:
        """List owned books with optional folder, metadata search, trash, and sort filters."""
        return await list_books(
            db,
            user_id=user.id,
            folder_id_param=folder_id,
            q=q,
            trashed=trashed,
            sort=sort,
            retention_days=settings.trash_retention_days,
            cursor=cursor,
            limit=limit,
        )

    @router.get("/{book_id}", response_model=BookDetail)
    async def get_book(
        book_id: uuid.UUID,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> BookDetail:
        """Fetch detailed metadata for an active owned book."""
        return await get_book_detail(db, user_id=user.id, book_id=book_id)

    @router.patch("/{book_id}", response_model=BookDetail)
    async def patch_book(
        book_id: uuid.UUID,
        payload: UpdateBookMetadataRequest,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> BookDetail:
        """Update editable book metadata and record user overrides."""
        return await update_book_metadata(
            db,
            user_id=user.id,
            book_id=book_id,
            payload=payload,
        )

    @router.post(
        "/{book_id}/retry",
        response_model=UploadAcceptedResponse,
        status_code=status.HTTP_202_ACCEPTED,
    )
    async def post_retry_book(
        book_id: uuid.UUID,
        background_tasks: BackgroundTasks,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
        storage: StorageBackend = Depends(_get_storage),
        processor: BookProcessor = Depends(_get_book_processor),
        session_factory: sessionmaker[Session] = Depends(_get_sync_session_factory),
    ) -> UploadAcceptedResponse:
        """Clear prior processing error and re-queue extraction."""
        retried_id, proc_status = await queue_book_retry(
            db=db,
            storage=storage,
            user_id=user.id,
            book_id=book_id,
        )
        background_tasks.add_task(
            _run_processing_job,
            processor,
            retried_id,
            session_factory,
            storage,
        )
        return UploadAcceptedResponse(book_id=retried_id, processing_status=proc_status)

    @router.delete("/{book_id}", status_code=status.HTTP_204_NO_CONTENT)
    async def delete_book(
        book_id: uuid.UUID,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> Response:
        """Move an owned book to the 30-day trash."""
        await trash_book(db, user_id=user.id, book_id=book_id)
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    @router.post("/{book_id}/restore", response_model=BookDetail)
    async def post_restore_book(
        book_id: uuid.UUID,
        settings: Settings = Depends(get_app_settings),
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> BookDetail:
        """Restore a trashed owned book within the retention window."""
        return await restore_book(
            db,
            user_id=user.id,
            book_id=book_id,
            retention_days=settings.trash_retention_days,
        )

    @router.get("/{book_id}/cover")
    async def get_book_cover(
        book_id: uuid.UUID,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
        storage: StorageBackend = Depends(_get_storage),
    ) -> Response:
        """Stream authorized book cover artwork from private storage."""
        book = await get_owned_book_for_cover(db, user_id=user.id, book_id=book_id)
        data = await anyio.to_thread.run_sync(
            functools.partial(
                read_book_cover_bytes,
                storage=storage,
                user_id=user.id,
                book_id=book.id,
            )
        )
        return Response(content=data, media_type="image/webp")

    @router.put("/{book_id}/cover", response_model=BookDetail)
    async def put_book_cover(
        book_id: uuid.UUID,
        file: UploadFile = File(...),
        settings: Settings = Depends(get_app_settings),
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
        storage: StorageBackend = Depends(_get_storage),
    ) -> BookDetail:
        """Upload replacement multipart cover artwork (field 'file')."""
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = await file.read(65536)
            if not chunk:
                break
            total += len(chunk)
            if total > settings.max_cover_upload_bytes:
                raise AppError(
                    status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                    code="cover_too_large",
                    message="Cover image exceeds the 10 MB limit.",
                )
            chunks.append(chunk)
        book = await replace_book_cover(
            db=db,
            storage=storage,
            user_id=user.id,
            book_id=book_id,
            raw_bytes=b"".join(chunks),
        )
        progress = await _get_progress_for_book(db, book.id)
        return _book_to_detail(book, progress)

    @router.get("/{book_id}/content")
    async def get_book_content(
        book_id: uuid.UUID,
        request: Request,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
        storage: StorageBackend = Depends(_get_storage),
    ) -> Response:
        """Stream authorized ready-only PDF bytes supporting 200, 206, and 416."""
        book = await get_readable_book(db, user_id=user.id, book_id=book_id)
        if book.format != "PDF":
            raise AppError(
                status_code=status.HTTP_409_CONFLICT,
                code="unsupported_content_endpoint",
                message="EPUB books must be loaded via /manifest and /resources.",
            )

        total_size = await anyio.to_thread.run_sync(
            functools.partial(
                get_pdf_size_bytes,
                storage=storage,
                user_id=user.id,
                book_id=book.id,
            )
        )
        try:
            is_partial, start, end_inclusive = parse_byte_range(
                request.headers.get("range"),
                total_size,
            )
        except RangeNotSatisfiableError as exc:
            raise AppError(
                status_code=status.HTTP_416_RANGE_NOT_SATISFIABLE,
                code="range_not_satisfiable",
                message="Requested byte range is invalid or out of bounds.",
                headers={"Content-Range": f"bytes */{exc.total_size}"},
            ) from exc

        if total_size == 0:
            return Response(
                content=b"",
                status_code=status.HTTP_200_OK,
                media_type="application/pdf",
                headers={
                    "Accept-Ranges": "bytes",
                    "Content-Length": "0",
                    "Content-Disposition": "inline",
                    "X-Content-Type-Options": "nosniff",
                },
            )

        key = book_original_key(user.id, book.id, "PDF")
        iterator = await anyio.to_thread.run_sync(
            functools.partial(
                storage.iter_range,
                key,
                start,
                end_inclusive,
            )
        )
        length = end_inclusive - start + 1
        headers = {
            "Accept-Ranges": "bytes",
            "Content-Length": str(length),
            "Content-Disposition": "inline",
            "X-Content-Type-Options": "nosniff",
        }
        if is_partial:
            headers["Content-Range"] = f"bytes {start}-{end_inclusive}/{total_size}"
            return StreamingResponse(
                iterator,
                status_code=status.HTTP_206_PARTIAL_CONTENT,
                media_type="application/pdf",
                headers=headers,
            )

        return StreamingResponse(
            iterator,
            status_code=status.HTTP_200_OK,
            media_type="application/pdf",
            headers=headers,
        )

    @router.get("/{book_id}/outline", response_model=OutlineResponse)
    async def get_book_outline(
        book_id: uuid.UUID,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
        storage: StorageBackend = Depends(_get_storage),
    ) -> OutlineResponse:
        """Independently load nested table of contents for a readable book."""
        book = await get_readable_book(db, user_id=user.id, book_id=book_id)
        items = await anyio.to_thread.run_sync(
            functools.partial(normalize_book_outline, book=book, storage=storage)
        )
        return OutlineResponse(items=items)

    @router.get("/{book_id}/manifest", response_model=EpubManifestResponse)
    async def get_epub_manifest(
        book_id: uuid.UUID,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
        storage: StorageBackend = Depends(_get_storage),
    ) -> EpubManifestResponse:
        """Return authorized EPUB spine and resource manifest with opaque resource IDs."""
        book = await get_readable_book(db, user_id=user.id, book_id=book_id)
        if book.format != "EPUB":
            raise AppError(
                status_code=status.HTTP_409_CONFLICT,
                code="unsupported_manifest_endpoint",
                message="Manifest is only available for EPUB books.",
            )
        return await anyio.to_thread.run_sync(
            functools.partial(build_epub_manifest, book=book, storage=storage)
        )

    @router.get("/{book_id}/resources/{resource_id}")
    async def get_epub_resource(
        book_id: uuid.UUID,
        resource_id: str,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
        storage: StorageBackend = Depends(_get_storage),
    ) -> Response:
        """Serve a sanitized, authorized EPUB resource by opaque resource_id."""
        book = await get_readable_book(db, user_id=user.id, book_id=book_id)
        if book.format != "EPUB":
            raise AppError(
                status_code=status.HTTP_409_CONFLICT,
                code="unsupported_resource_endpoint",
                message="Resources are only available for EPUB books.",
            )
        content, media_type = await anyio.to_thread.run_sync(
            functools.partial(
                load_sanitized_epub_resource,
                book=book,
                resource_id=resource_id,
                storage=storage,
            )
        )
        return Response(
            content=content,
            media_type=media_type,
            headers={
                "Content-Security-Policy": EPUB_CSP_HEADER,
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "no-referrer",
            },
        )

    return router
