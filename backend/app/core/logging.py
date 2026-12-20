"""Structured JSON logging configuration and sensitive-field redaction."""

from __future__ import annotations

import logging
import logging.config
import re
import sys
from collections.abc import Mapping, MutableMapping
from typing import Any, cast

import structlog

SENSITIVE_KEY_MARKERS = (
    "password",
    "hashed_password",
    "token",
    "authorization",
    "cookie",
    "secret",
    "api_key",
    "access_key",
    "database_url",
    "dsn",
    "selected_text",
    "search_term",
    "query",
    "comment",
    "content",
    "snippet",
    "start_position",
    "end_position",
    "anchor",
    "device",
)

URL_CREDENTIALS_RE = re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]*://)([^/@\s:]+):([^/@\s]+)@")


def _is_sensitive_key(key: str) -> bool:
    lowered = key.lower()
    return any(marker in lowered for marker in SENSITIVE_KEY_MARKERS)


def sanitize_value(value: Any) -> Any:
    """Recursively redact sensitive keys and embedded URL credentials."""
    if isinstance(value, str):
        return URL_CREDENTIALS_RE.sub(r"\1***:***@", value)
    if isinstance(value, Mapping):
        sanitized: dict[str, Any] = {}
        for key, item in value.items():
            key_str = str(key)
            if _is_sensitive_key(key_str):
                sanitized[key_str] = "[REDACTED]"
            else:
                sanitized[key_str] = sanitize_value(item)
        return sanitized
    if isinstance(value, list):
        return [sanitize_value(item) for item in value]
    if isinstance(value, tuple):
        return [sanitize_value(item) for item in value]
    return value


def redact_sensitive_processor(
    _logger: Any,
    _method_name: str,
    event_dict: MutableMapping[str, Any],
) -> MutableMapping[str, Any]:
    """Structlog processor that redacts sensitive fields and credentials."""
    for key in list(event_dict.keys()):
        if _is_sensitive_key(str(key)):
            event_dict[key] = "[REDACTED]"
        else:
            event_dict[key] = sanitize_value(event_dict[key])
    return event_dict


def configure_logging(log_level: str = "INFO", *, log_json: bool = True) -> None:
    """Configure structlog and standard-library logging to emit to stdout."""
    shared_processors: list[structlog.types.Processor] = [
        structlog.contextvars.merge_contextvars,
        structlog.stdlib.add_logger_name,
        structlog.stdlib.add_log_level,
        structlog.stdlib.PositionalArgumentsFormatter(),
        structlog.processors.TimeStamper(fmt="iso", utc=True),
        structlog.processors.StackInfoRenderer(),
        redact_sensitive_processor,
    ]

    renderer: structlog.types.Processor = (
        structlog.processors.JSONRenderer()
        if log_json
        else structlog.dev.ConsoleRenderer(colors=False)
    )

    structlog.configure(
        processors=[
            *shared_processors,
            structlog.stdlib.ProcessorFormatter.wrap_for_formatter,
        ],
        logger_factory=structlog.stdlib.LoggerFactory(),
        wrapper_class=structlog.stdlib.BoundLogger,
        cache_logger_on_first_use=True,
    )

    logging.config.dictConfig(
        {
            "version": 1,
            "disable_existing_loggers": False,
            "formatters": {
                "structured": {
                    "()": structlog.stdlib.ProcessorFormatter,
                    "processors": [
                        structlog.stdlib.ProcessorFormatter.remove_processors_meta,
                        structlog.processors.format_exc_info,
                        renderer,
                    ],
                    "foreign_pre_chain": shared_processors,
                },
            },
            "handlers": {
                "stdout": {
                    "class": "logging.StreamHandler",
                    "stream": sys.stdout,
                    "formatter": "structured",
                },
            },
            "root": {
                "handlers": ["stdout"],
                "level": log_level,
            },
            "loggers": {
                "httpx": {"level": "WARNING"},
                "httpcore": {"level": "WARNING"},
                "uvicorn": {
                    "handlers": ["stdout"],
                    "level": log_level,
                    "propagate": False,
                },
                "uvicorn.error": {
                    "handlers": ["stdout"],
                    "level": log_level,
                    "propagate": False,
                },
                "uvicorn.access": {
                    # RequestLoggingMiddleware emits access logs with request_id.
                    "handlers": [],
                    "level": "WARNING",
                    "propagate": False,
                },
                "sqlalchemy.engine": {
                    "handlers": ["stdout"],
                    "level": "WARNING",
                    "propagate": False,
                },
                "alembic": {
                    "handlers": ["stdout"],
                    "level": log_level,
                    "propagate": False,
                },
            },
        }
    )


def get_logger(name: str | None = None) -> structlog.stdlib.BoundLogger:
    """Return a structlog logger bound with the given module name."""
    return cast(structlog.stdlib.BoundLogger, structlog.get_logger(name))
