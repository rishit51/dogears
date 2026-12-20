"""Cookie-bound CSRF token generation, rotation, and same-origin verification."""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import secrets
from urllib.parse import urlparse

from fastapi import Depends, Request, Response, status

from app.core.config import Settings, get_settings
from app.core.errors import AppError
from app.core.logging import get_logger

logger = get_logger(__name__)

SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS", "TRACE"})


def _secret_bytes(settings: Settings) -> bytes:
    assert settings.secret_key is not None
    return settings.secret_key.encode("utf-8")


def _sign(secret: bytes, payload: str) -> str:
    return hmac.new(secret, payload.encode("utf-8"), hashlib.sha256).hexdigest()


def is_trusted_proxy_ip(host: str | None) -> bool:
    """Return True if the immediate peer IP is a loopback or private proxy address."""
    if not host:
        return False
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return host in {"localhost", "testclient"}
    return addr.is_loopback or addr.is_private


def _normalize_origin(raw_origin: str) -> str | None:
    parsed = urlparse(raw_origin.strip())
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        return None
    scheme = parsed.scheme.lower()
    hostname = (parsed.hostname or "").lower()
    if not hostname:
        return None
    port = parsed.port
    if ":" in hostname and not hostname.startswith("["):
        hostname = f"[{hostname}]"
    if port is None or (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        return f"{scheme}://{hostname}"
    return f"{scheme}://{hostname}:{port}"


def _expected_request_origin(request: Request, settings: Settings) -> str | None:
    client_host = request.client.host if request.client else None
    trust_forwarded = settings.trust_proxy_headers and is_trusted_proxy_ip(client_host)

    scheme = request.url.scheme
    if trust_forwarded:
        forwarded_proto = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
        if forwarded_proto in {"http", "https"}:
            scheme = forwarded_proto

    host = request.headers.get("host", "").strip()
    if trust_forwarded:
        forwarded_host = request.headers.get("x-forwarded-host", "").split(",")[0].strip()
        if forwarded_host:
            host = forwarded_host

    if not host:
        return None
    return _normalize_origin(f"{scheme}://{host}")


def _verify_same_origin(request: Request, settings: Settings) -> None:
    expected = _expected_request_origin(request, settings)
    allowed = {
        norm
        for origin in settings.allowed_origins
        if (norm := _normalize_origin(origin)) is not None
    }
    if expected is not None:
        allowed.add(expected)

    origin_header = request.headers.get("origin")
    if origin_header is not None:
        if origin_header.strip().lower() == "null":
            raise AppError(
                status_code=status.HTTP_403_FORBIDDEN,
                code="csrf_origin_invalid",
                message="Cross-origin request rejected.",
            )
        normalized = _normalize_origin(origin_header)
        if normalized is None or normalized not in allowed:
            logger.warning("csrf_origin_mismatch", header="origin")
            raise AppError(
                status_code=status.HTTP_403_FORBIDDEN,
                code="csrf_origin_mismatch",
                message="Cross-origin request rejected.",
            )
        return

    referer_header = request.headers.get("referer")
    if referer_header is not None:
        normalized = _normalize_origin(referer_header)
        if normalized is None or normalized not in allowed:
            logger.warning("csrf_origin_mismatch", header="referer")
            raise AppError(
                status_code=status.HTTP_403_FORBIDDEN,
                code="csrf_origin_mismatch",
                message="Cross-origin request rejected.",
            )
        return

    logger.warning("csrf_origin_missing")
    raise AppError(
        status_code=status.HTTP_403_FORBIDDEN,
        code="csrf_origin_missing",
        message="Origin or Referer header is required.",
    )


def _extract_valid_cookie_id(cookie_value: str | None, secret: bytes) -> str | None:
    if not cookie_value or "." not in cookie_value:
        return None
    cid, sig = cookie_value.split(".", 1)
    if not cid or not sig:
        return None
    expected = _sign(secret, f"cookie:{cid}")
    if not hmac.compare_digest(sig, expected):
        return None
    return cid


def _set_csrf_cookie(response: Response, settings: Settings, cid: str) -> None:
    secret = _secret_bytes(settings)
    cookie_val = f"{cid}.{_sign(secret, f'cookie:{cid}')}"
    response.set_cookie(
        key=settings.csrf_cookie_name,
        value=cookie_val,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
        path="/",
    )


def issue_csrf_token(request: Request, response: Response, settings: Settings) -> str:
    """Issue a CSRF token bound to the browser's CSRF cookie."""
    secret = _secret_bytes(settings)
    existing = _extract_valid_cookie_id(
        request.cookies.get(settings.csrf_cookie_name),
        secret,
    )
    cid = existing or secrets.token_urlsafe(24)
    if existing is None:
        _set_csrf_cookie(response, settings, cid)
    nonce = secrets.token_urlsafe(16)
    sig = _sign(secret, f"token:{cid}:{nonce}")
    return f"{nonce}.{sig}"


def rotate_csrf_cookie(response: Response, settings: Settings) -> None:
    """Rotate the CSRF cookie so prior tokens are invalidated after auth changes."""
    cid = secrets.token_urlsafe(24)
    _set_csrf_cookie(response, settings, cid)


def clear_csrf_cookie(response: Response, settings: Settings) -> None:
    """Delete the CSRF cookie on sign-out."""
    response.delete_cookie(
        key=settings.csrf_cookie_name,
        path="/",
        secure=settings.cookie_secure,
        httponly=True,
        samesite="lax",
    )


def verify_csrf_token(request: Request, settings: Settings) -> None:
    """Validate same-origin headers and cookie-bound X-CSRF-Token."""
    _verify_same_origin(request, settings)

    secret = _secret_bytes(settings)
    cid = _extract_valid_cookie_id(
        request.cookies.get(settings.csrf_cookie_name),
        secret,
    )
    header_token = request.headers.get("x-csrf-token")
    if cid is None or not header_token or "." not in header_token:
        logger.warning("csrf_token_invalid")
        raise AppError(
            status_code=status.HTTP_403_FORBIDDEN,
            code="csrf_invalid",
            message="Invalid or missing CSRF token.",
        )

    nonce, sig = header_token.split(".", 1)
    if not nonce or not sig:
        logger.warning("csrf_token_invalid")
        raise AppError(
            status_code=status.HTTP_403_FORBIDDEN,
            code="csrf_invalid",
            message="Invalid or missing CSRF token.",
        )
    expected = _sign(secret, f"token:{cid}:{nonce}")
    if not hmac.compare_digest(sig, expected):
        logger.warning("csrf_token_mismatch")
        raise AppError(
            status_code=status.HTTP_403_FORBIDDEN,
            code="csrf_invalid",
            message="Invalid or missing CSRF token.",
        )


def get_app_settings(request: Request) -> Settings:
    """Resolve Settings from app.state if present, falling back to get_settings()."""
    state_settings = getattr(request.app.state, "settings", None)
    if isinstance(state_settings, Settings):
        return state_settings
    return get_settings()


async def verify_csrf_for_unsafe_methods(
    request: Request,
    settings: Settings = Depends(get_app_settings),
) -> None:
    """Enforce CSRF and same-origin checks on all unsafe API methods."""
    if request.method.upper() in SAFE_METHODS:
        return
    verify_csrf_token(request, settings)
