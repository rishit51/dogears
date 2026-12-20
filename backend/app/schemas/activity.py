"""Schemas for M10 optional reading activity sessions."""

from __future__ import annotations

import uuid
from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field, StrictInt, field_validator

from app.schemas.reading import ReadingPosition


class StartActivityRequest(BaseModel):
    """Body for POST /api/v1/books/{id}/activity."""

    model_config = ConfigDict(extra="forbid")

    start_position: ReadingPosition
    device: str | None = Field(default=None, max_length=255)

    @field_validator("device")
    @classmethod
    def normalize_device(cls, value: str | None) -> str | None:
        """Trim optional device label and convert blank strings to null."""
        if value is None:
            return None
        trimmed = value.strip()
        return trimmed if trimmed else None


class UpdateActivityRequest(BaseModel):
    """Body for PUT /api/v1/books/{id}/activity/{session_id}."""

    model_config = ConfigDict(extra="forbid")

    active_duration_seconds: StrictInt = Field(ge=0)
    end_position: ReadingPosition | None = None
    closed: bool = False


class ActivitySessionItem(BaseModel):
    """Canonical reading session state returned by start and heartbeat/close endpoints."""

    id: uuid.UUID
    book_id: uuid.UUID
    device: str | None = None
    started_at: datetime
    ended_at: datetime | None = None
    last_heartbeat_at: datetime
    start_position: ReadingPosition
    end_position: ReadingPosition | None = None
    active_duration_seconds: int
    closed: bool
