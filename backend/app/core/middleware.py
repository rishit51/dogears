"""HTTP request correlation, cache headers, and structured access logging middleware."""

from __future__ import annotations

import re
import time
import uuid

import structlog
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.logging import get_logger
from app.core.metrics import METRICS

REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
logger = get_logger(__name__)


def _extract_request_id(headers: list[tuple[bytes, bytes]]) -> str:
    for name, value in headers:
        if name.lower() == b"x-request-id":
            candidate = value.decode("latin-1").strip()
            if REQUEST_ID_RE.match(candidate):
                return candidate
    return uuid.uuid4().hex


class RequestLoggingMiddleware:
    """Pure ASGI middleware adding request_id context, private cache headers, and timing logs."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers: list[tuple[bytes, bytes]] = scope.get("headers", [])
        request_id = _extract_request_id(headers)
        method = str(scope.get("method", ""))
        # Log only the route path so raw query parameters (e.g. search terms) are never logged.
        path = str(scope.get("path", ""))

        state = scope.setdefault("state", {})
        if isinstance(state, dict):
            state["request_id"] = request_id

        structlog.contextvars.clear_contextvars()
        structlog.contextvars.bind_contextvars(request_id=request_id)

        start = time.perf_counter()
        status_code = 500

        async def send_with_headers(message: Message) -> None:
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = int(message["status"])
                raw_headers = list(message.get("headers", []))
                has_cache_control = any(k.lower() == b"cache-control" for k, _ in raw_headers)
                response_headers = [(k, v) for k, v in raw_headers if k.lower() != b"x-request-id"]
                response_headers.append((b"x-request-id", request_id.encode("ascii")))
                if path.startswith("/api/") and not has_cache_control:
                    response_headers.append((b"cache-control", b"private, no-store"))
                message["headers"] = response_headers
            await send(message)

        try:
            await self.app(scope, receive, send_with_headers)
        except Exception:
            elapsed_seconds = time.perf_counter() - start
            duration_ms = round(elapsed_seconds * 1000, 2)
            matched_route = scope.get("route")
            route_label = str(getattr(matched_route, "path", None) or "/unmatched")
            METRICS.observe_http(
                method=method,
                route=route_label,
                status_code=500,
                duration_seconds=elapsed_seconds,
            )
            logger.exception(
                "http_request_failed",
                method=method,
                path=route_label,
                status_code=500,
                duration_ms=duration_ms,
            )
            raise
        else:
            elapsed_seconds = time.perf_counter() - start
            duration_ms = round(elapsed_seconds * 1000, 2)
            matched_route = scope.get("route")
            route_label = str(getattr(matched_route, "path", None) or "/unmatched")
            METRICS.observe_http(
                method=method,
                route=route_label,
                status_code=status_code,
                duration_seconds=elapsed_seconds,
            )
            logger.info(
                "http_request",
                method=method,
                path=route_label,
                status_code=status_code,
                duration_ms=duration_ms,
            )
        finally:
            structlog.contextvars.clear_contextvars()
