"""Liveness and readiness endpoints."""

from __future__ import annotations

import anyio.to_thread
from fastapi import APIRouter, HTTPException, Request, status
from fastapi.responses import JSONResponse, PlainTextResponse
from pydantic import BaseModel
from sqlalchemy import Engine

from app.core.config import Settings
from app.core.metrics import METRICS
from app.services.health import ReadinessReport, evaluate_readiness
from app.services.storage import StorageBackend

router = APIRouter(tags=["health"])


class LivenessResponse(BaseModel):
    """Response payload for process liveness."""

    status: str = "ok"


@router.get("/health/live", response_model=LivenessResponse)
async def liveness() -> LivenessResponse:
    """Return 200 OK while the application process is serving requests."""
    return LivenessResponse(status="ok")


@router.get(
    "/health/ready",
    response_model=ReadinessReport,
    responses={
        status.HTTP_503_SERVICE_UNAVAILABLE: {"model": ReadinessReport},
    },
)
async def readiness(request: Request) -> JSONResponse:
    """Check database, ParadeDB, and storage readiness."""
    engine: Engine = request.app.state.engine
    storage_backend: StorageBackend | None = getattr(request.app.state, "storage", None)
    settings: Settings = request.app.state.settings
    target = storage_backend if storage_backend is not None else settings.storage_root

    report = await anyio.to_thread.run_sync(evaluate_readiness, engine, target)
    http_status = status.HTTP_200_OK if report.is_ready else status.HTTP_503_SERVICE_UNAVAILABLE
    return JSONResponse(
        status_code=http_status,
        content=report.model_dump(exclude_none=True),
    )


@router.get("/metrics")
async def prometheus_metrics(request: Request) -> PlainTextResponse:
    """Expose internal Prometheus-compatible metrics without user/book PII."""
    settings: Settings = request.app.state.settings
    if not settings.metrics_enabled:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")
    return PlainTextResponse(
        content=METRICS.render_prometheus(),
        media_type="text/plain; version=0.0.4; charset=utf-8",
        headers={"Cache-Control": "private, no-store"},
    )
