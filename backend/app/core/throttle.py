"""In-process login throttling and trusted-proxy client IP extraction."""

from __future__ import annotations

import math
import threading
import time
from collections import deque
from collections.abc import Callable

from fastapi import Request

from app.core.config import Settings
from app.core.csrf import is_trusted_proxy_ip


def extract_client_ip(request: Request, settings: Settings) -> str:
    """Determine client IP, honoring proxy headers only from trusted proxies."""
    peer_host = request.client.host if request.client else None
    if settings.trust_proxy_headers and is_trusted_proxy_ip(peer_host):
        real_ip = request.headers.get("x-real-ip", "").strip()
        if real_ip:
            return real_ip
        forwarded_for = request.headers.get("x-forwarded-for", "").strip()
        if forwarded_for:
            first_ip = forwarded_for.split(",")[0].strip()
            if first_ip:
                return first_ip
    return peer_host or "unknown"


class LoginThrottle:
    """Sliding-window failure tracker with temporary lockouts per account/IP."""

    def __init__(
        self,
        *,
        max_attempts: int = 5,
        ip_max_attempts: int = 20,
        window_seconds: int = 60,
        lockout_seconds: int = 60,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self._max_attempts = max_attempts
        self._ip_max_attempts = ip_max_attempts
        self._window_seconds = float(window_seconds)
        self._lockout_seconds = float(lockout_seconds)
        self._clock = clock or time.monotonic
        self._lock = threading.Lock()
        self._account_attempts: dict[tuple[str, str], deque[float]] = {}
        self._account_lockouts: dict[tuple[str, str], float] = {}
        self._ip_attempts: dict[str, deque[float]] = {}
        self._ip_lockouts: dict[str, float] = {}

    def _prune(self, timestamps: deque[float], now: float) -> None:
        cutoff = now - self._window_seconds
        while timestamps and timestamps[0] <= cutoff:
            timestamps.popleft()

    def check(self, client_ip: str, email: str) -> int | None:
        """Return Retry-After seconds if login is currently throttled, else None."""
        now = self._clock()
        account_key = (client_ip, email)
        with self._lock:
            remaining = 0.0
            account_until = self._account_lockouts.get(account_key)
            if account_until is not None:
                if account_until > now:
                    remaining = max(remaining, account_until - now)
                else:
                    self._account_lockouts.pop(account_key, None)

            ip_until = self._ip_lockouts.get(client_ip)
            if ip_until is not None:
                if ip_until > now:
                    remaining = max(remaining, ip_until - now)
                else:
                    self._ip_lockouts.pop(client_ip, None)

            if remaining > 0:
                return max(1, math.ceil(remaining))
            return None

    def record_failure(self, client_ip: str, email: str) -> int | None:
        """Record a failed login attempt and return Retry-After if now locked out."""
        now = self._clock()
        account_key = (client_ip, email)
        with self._lock:
            acct_q = self._account_attempts.setdefault(account_key, deque())
            self._prune(acct_q, now)
            acct_q.append(now)

            ip_q = self._ip_attempts.setdefault(client_ip, deque())
            self._prune(ip_q, now)
            ip_q.append(now)

            locked_until = 0.0
            if len(acct_q) >= self._max_attempts:
                until = now + self._lockout_seconds
                self._account_lockouts[account_key] = until
                acct_q.clear()
                locked_until = max(locked_until, until)

            if len(ip_q) >= self._ip_max_attempts:
                until = now + self._lockout_seconds
                self._ip_lockouts[client_ip] = until
                ip_q.clear()
                locked_until = max(locked_until, until)

            if locked_until > now:
                return max(1, math.ceil(locked_until - now))
            return None

    def reset(self, client_ip: str, email: str) -> None:
        """Clear per-account failure counters after a successful login."""
        account_key = (client_ip, email)
        with self._lock:
            self._account_attempts.pop(account_key, None)
            self._account_lockouts.pop(account_key, None)
