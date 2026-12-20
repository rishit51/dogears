"""In-book search endpoint under /api/v1/books/{book_id}/search."""

from __future__ import annotations

import time
import uuid

from fastapi import APIRouter, Depends, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.metrics import METRICS
from app.db.session import get_async_db
from app.models.identity import User
from app.schemas.search import SearchBookRequest, SearchBookResponse
from app.services.auth import AuthComponents
from app.services.search import search_book


def build_search_router(auth: AuthComponents) -> APIRouter:
    """Create the /books/{book_id}/search router."""
    router = APIRouter(prefix="/books/{book_id}/search", tags=["search"])

    @router.post("", response_model=SearchBookResponse)
    async def post_book_search(
        request: Request,
        book_id: uuid.UUID,
        payload: SearchBookRequest,
        user: User = Depends(auth.current_active_user),
        db: AsyncSession = Depends(get_async_db),
    ) -> SearchBookResponse:
        """Search extracted text within an owned readable book."""
        start = time.perf_counter()
        try:
            response = await search_book(
                db,
                user_id=user.id,
                book_id=book_id,
                payload=payload,
                secret_key=request.app.state.settings.secret_key,
            )
        except Exception:
            METRICS.observe_search(outcome="error", duration_seconds=time.perf_counter() - start)
            raise
        METRICS.observe_search(outcome="ok", duration_seconds=time.perf_counter() - start)
        return response

    return router
