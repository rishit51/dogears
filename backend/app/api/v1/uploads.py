"""Upload, duplicate confirmation, and staging cancellation endpoints."""

from __future__ import annotations

import asyncio
import functools
import uuid

import anyio.to_thread
from fastapi import APIRouter, BackgroundTasks, Depends, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import Settings
from app.core.csrf import get_app_settings
from app.db.session import get_async_db
from app.models.identity import User
from app.schemas.uploads import UploadAcceptedResponse
from app.services.auth import AuthComponents
from app.services.storage import StorageBackend
from app.services.uploads import (
    ActiveUploadTracker,
    BookProcessor,
    cancel_staged_upload,
    confirm_staged_upload,
    handle_book_upload,
)


def _get_storage(request: Request) -> StorageBackend:
    return request.app.state.storage  # type: ignore[no-any-return]


def _get_upload_tracker(request: Request) -> ActiveUploadTracker:
    return request.app.state.upload_tracker  # type: ignore[no-any-return]


def _get_book_processor(request: Request) -> BookProcessor:
    return request.app.state.book_processor  # type: ignore[no-any-return]


def _get_staging_lock(request: Request) -> asyncio.Lock:
    return request.app.state.staging_lock  # type: ignore[no-any-return]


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


def build_uploads_router(auth: AuthComponents) -> APIRouter:
    """Create the /uploads router bound to the provided AuthComponents."""
    router = APIRouter(prefix="/uploads", tags=["uploads"])

    @router.post(
        "",
        response_model=UploadAcceptedResponse,
        status_code=status.HTTP_202_ACCEPTED,
    )
    async def post_upload(
        request: Request,
        background_tasks: BackgroundTasks,
        settings: Settings = Depends(get_app_settings),
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
        storage: StorageBackend = Depends(_get_storage),
        upload_tracker: ActiveUploadTracker = Depends(_get_upload_tracker),
        processor: BookProcessor = Depends(_get_book_processor),
        session_factory: sessionmaker[Session] = Depends(_get_sync_session_factory),
    ) -> UploadAcceptedResponse:
        """Accept a streaming multipart book upload up to 125 MB."""
        book_id, proc_status = await handle_book_upload(
            request,
            db=db,
            storage=storage,
            settings=settings,
            upload_tracker=upload_tracker,
            user_id=user.id,
        )
        background_tasks.add_task(
            _run_processing_job,
            processor,
            book_id,
            session_factory,
            storage,
        )
        return UploadAcceptedResponse(book_id=book_id, processing_status=proc_status)

    @router.post(
        "/{upload_id}/confirm",
        response_model=UploadAcceptedResponse,
        status_code=status.HTTP_202_ACCEPTED,
    )
    async def post_confirm_upload(
        upload_id: uuid.UUID,
        background_tasks: BackgroundTasks,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
        storage: StorageBackend = Depends(_get_storage),
        staging_lock: asyncio.Lock = Depends(_get_staging_lock),
        processor: BookProcessor = Depends(_get_book_processor),
        session_factory: sessionmaker[Session] = Depends(_get_sync_session_factory),
    ) -> UploadAcceptedResponse:
        """Consume a staged duplicate upload once and create an independent book copy."""
        book_id, proc_status = await confirm_staged_upload(
            db=db,
            storage=storage,
            staging_lock=staging_lock,
            user_id=user.id,
            upload_id=upload_id,
        )
        background_tasks.add_task(
            _run_processing_job,
            processor,
            book_id,
            session_factory,
            storage,
        )
        return UploadAcceptedResponse(book_id=book_id, processing_status=proc_status)

    @router.delete("/{upload_id}", status_code=status.HTTP_204_NO_CONTENT)
    async def delete_staged_upload(
        upload_id: uuid.UUID,
        user: User = Depends(auth.current_active_user),
        storage: StorageBackend = Depends(_get_storage),
        staging_lock: asyncio.Lock = Depends(_get_staging_lock),
    ) -> Response:
        """Cancel and remove a staged duplicate upload."""
        await cancel_staged_upload(
            storage=storage,
            staging_lock=staging_lock,
            user_id=user.id,
            upload_id=upload_id,
        )
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    return router
