"""Database, ParadeDB, and storage readiness checks."""

from __future__ import annotations

from pathlib import Path
from typing import Literal

from pydantic import BaseModel
from sqlalchemy import Engine, text
from sqlalchemy.exc import SQLAlchemyError

from app.core.logging import get_logger, sanitize_value
from app.services.storage import LocalStorageBackend, StorageBackend

logger = get_logger(__name__)


class CheckResult(BaseModel):
    """Outcome of a single subsystem readiness check."""

    status: Literal["ok", "error"]
    detail: str | None = None
    version: str | None = None


class ReadinessReport(BaseModel):
    """Aggregated readiness report across database, ParadeDB, and storage."""

    status: Literal["ready", "not_ready"]
    checks: dict[str, CheckResult]

    @property
    def is_ready(self) -> bool:
        """Return True when every subsystem check passed."""
        return self.status == "ready"


def check_database_and_paradedb(engine: Engine) -> tuple[CheckResult, CheckResult]:
    """Verify PostgreSQL connectivity and that ParadeDB pg_search is installed."""
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
            ext_version = conn.execute(
                text("SELECT extversion FROM pg_extension WHERE extname = 'pg_search'")
            ).scalar_one_or_none()
            if ext_version is not None:
                return (
                    CheckResult(status="ok"),
                    CheckResult(status="ok", version=str(ext_version)),
                )

            available_version = conn.execute(
                text("SELECT default_version FROM pg_available_extensions WHERE name = 'pg_search'")
            ).scalar_one_or_none()
            detail = (
                "paradedb_extension_not_installed"
                if available_version is not None
                else "paradedb_extension_unavailable"
            )
            logger.warning("paradedb_check_failed", detail=detail)
            return (
                CheckResult(status="ok"),
                CheckResult(status="error", detail=detail),
            )
    except SQLAlchemyError as exc:
        logger.warning(
            "database_check_failed",
            error_type=type(exc).__name__,
            error=sanitize_value(str(exc)),
        )
        return (
            CheckResult(status="error", detail="database_unreachable"),
            CheckResult(status="error", detail="database_unreachable"),
        )


def check_storage(storage: Path | StorageBackend) -> CheckResult:
    """Verify configured storage backend accessibility and write/read/delete capability."""
    backend: StorageBackend = LocalStorageBackend(storage) if isinstance(storage, Path) else storage
    probe = backend.check_health()
    if probe.ok:
        return CheckResult(status="ok")
    return CheckResult(status="error", detail=probe.detail or "storage_unavailable")


def evaluate_readiness(
    engine: Engine,
    storage: Path | StorageBackend,
) -> ReadinessReport:
    """Run all subsystem readiness checks and build a ReadinessReport."""
    database_result, paradedb_result = check_database_and_paradedb(engine)
    storage_result = check_storage(storage)

    checks = {
        "database": database_result,
        "paradedb": paradedb_result,
        "storage": storage_result,
    }
    all_ok = all(result.status == "ok" for result in checks.values())
    if not all_ok:
        logger.warning(
            "readiness_check_failed",
            failed_checks=[name for name, res in checks.items() if res.status != "ok"],
        )
    return ReadinessReport(
        status="ready" if all_ok else "not_ready",
        checks=checks,
    )
