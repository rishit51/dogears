"""API v1 routers."""

from __future__ import annotations

from fastapi import APIRouter, Depends

from app.api.v1.activity import build_activity_router
from app.api.v1.annotations import build_annotations_router
from app.api.v1.auth import build_auth_router
from app.api.v1.books import build_books_router
from app.api.v1.folders import build_folders_router
from app.api.v1.me import build_me_router
from app.api.v1.moves import build_moves_router
from app.api.v1.progress import build_progress_router
from app.api.v1.search import build_search_router
from app.api.v1.sessions import build_sessions_router
from app.api.v1.uploads import build_uploads_router
from app.core.csrf import verify_csrf_for_unsafe_methods
from app.services.auth import AuthComponents


def build_v1_router(auth: AuthComponents) -> APIRouter:
    """Assemble the /api/v1 router with global unsafe-method CSRF enforcement."""
    router = APIRouter(
        prefix="/api/v1",
        dependencies=[Depends(verify_csrf_for_unsafe_methods)],
    )
    router.include_router(build_auth_router(auth))
    router.include_router(build_me_router(auth))
    router.include_router(build_sessions_router(auth))
    router.include_router(build_books_router(auth))
    router.include_router(build_folders_router(auth))
    router.include_router(build_moves_router(auth))
    router.include_router(build_uploads_router(auth))
    router.include_router(build_progress_router(auth))
    router.include_router(build_annotations_router(auth))
    router.include_router(build_search_router(auth))
    router.include_router(build_activity_router(auth))
    return router
