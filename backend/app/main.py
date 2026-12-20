"""FastAPI application factory and entrypoint."""

from __future__ import annotations

import asyncio
import contextlib
import functools
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import anyio.to_thread
from fastapi import FastAPI

from app.api.health import router as health_router
from app.api.v1 import build_v1_router
from app.core.config import Settings, get_settings
from app.core.errors import register_exception_handlers
from app.core.logging import configure_logging, get_logger
from app.core.middleware import RequestLoggingMiddleware
from app.core.throttle import LoginThrottle
from app.db.session import (
    create_async_db_engine,
    create_async_session_factory,
    create_db_engine,
    create_session_factory,
)
from app.services.activity import recover_abandoned_reading_sessions
from app.services.auth import AuthComponents
from app.services.storage import create_storage_backend
from app.services.uploads import (
    ActiveUploadTracker,
    BookProcessor,
    cleanup_expired_staging,
    recover_interrupted_books,
)

logger = get_logger(__name__)


def create_app(settings: Settings | None = None) -> FastAPI:
    """Create and configure the FastAPI application instance."""
    resolved_settings = settings or get_settings()
    configure_logging(
        log_level=resolved_settings.log_level,
        log_json=resolved_settings.log_json,
    )

    auth_components = AuthComponents(resolved_settings)
    storage_backend = create_storage_backend(resolved_settings)
    upload_tracker = ActiveUploadTracker()
    book_processor = BookProcessor()
    login_throttle = LoginThrottle(
        max_attempts=resolved_settings.login_rate_limit_max_attempts,
        ip_max_attempts=resolved_settings.login_rate_limit_ip_max_attempts,
        window_seconds=resolved_settings.login_rate_limit_window_seconds,
        lockout_seconds=resolved_settings.login_lockout_seconds,
    )

    @asynccontextmanager
    async def lifespan(app_instance: FastAPI) -> AsyncIterator[None]:
        engine = create_db_engine(resolved_settings)
        async_engine = create_async_db_engine(resolved_settings)
        session_factory = create_session_factory(engine)
        staging_lock = asyncio.Lock()

        app_instance.state.settings = resolved_settings
        app_instance.state.engine = engine
        app_instance.state.session_factory = session_factory
        app_instance.state.async_engine = async_engine
        app_instance.state.async_session_factory = create_async_session_factory(async_engine)
        app_instance.state.auth = auth_components
        app_instance.state.storage = storage_backend
        app_instance.state.upload_tracker = upload_tracker
        app_instance.state.book_processor = book_processor
        app_instance.state.staging_lock = staging_lock
        app_instance.state.login_throttle = login_throttle

        if resolved_settings.secret_key_ephemeral:
            logger.warning("ephemeral_secret_key_generated")

        await anyio.to_thread.run_sync(
            functools.partial(
                cleanup_expired_staging,
                storage_backend,
                delete_orphan_bins=True,
            )
        )
        recovered_ids = await anyio.to_thread.run_sync(
            recover_interrupted_books,
            engine,
            session_factory,
        )
        recovered_sessions = await anyio.to_thread.run_sync(
            functools.partial(
                recover_abandoned_reading_sessions,
                session_factory,
                abandon_seconds=resolved_settings.activity_abandon_seconds,
                engine=engine,
            )
        )

        async def _process_recovered() -> None:
            for bid in recovered_ids:
                await anyio.to_thread.run_sync(
                    functools.partial(
                        book_processor.process_book,
                        book_id=bid,
                        session_factory=session_factory,
                        storage=storage_backend,
                    )
                )

        recovery_task: asyncio.Task[None] | None = None
        if recovered_ids:
            recovery_task = asyncio.create_task(_process_recovered())
        app_instance.state.recovery_task = recovery_task

        logger.info(
            "app_started",
            app_name=resolved_settings.app_name,
            environment=resolved_settings.environment,
            port=resolved_settings.port,
            storage_backend=resolved_settings.storage_backend,
            storage_root=str(resolved_settings.storage_root),
            cookie_secure=resolved_settings.cookie_secure,
            recovered_books=len(recovered_ids),
            recovered_sessions=recovered_sessions,
        )
        try:
            yield
        finally:
            if recovery_task is not None and not recovery_task.done():
                recovery_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await recovery_task
            await async_engine.dispose()
            engine.dispose()
            logger.info("app_stopped", app_name=resolved_settings.app_name)

    application = FastAPI(
        title="Dogear Backend",
        version="0.1.0",
        lifespan=lifespan,
    )
    register_exception_handlers(application)
    application.add_middleware(RequestLoggingMiddleware)
    application.include_router(health_router)
    application.include_router(build_v1_router(auth_components))
    return application


app = create_app()
