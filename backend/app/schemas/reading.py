"""Schemas for M7 reading progress, location contracts, and version conflicts."""

from __future__ import annotations

import math
import uuid
from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictInt, field_validator


class PdfPosition(BaseModel):
    """Canonical PDF reading location."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["pdf"]
    page_index: StrictInt = Field(ge=0)
    offset_ratio: float = Field(ge=0.0, le=1.0)

    @field_validator("offset_ratio")
    @classmethod
    def validate_finite_ratio(cls, value: float) -> float:
        """Reject NaN/Inf offset ratios."""
        if not math.isfinite(value):
            raise ValueError("offset_ratio must be finite")
        return float(value)


class EpubPosition(BaseModel):
    """Canonical EPUB reading location."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["epub"]
    spine_ref: str = Field(min_length=1, max_length=1024)
    anchor: str = Field(min_length=1, max_length=2048)

    @field_validator("spine_ref", "anchor")
    @classmethod
    def validate_nonblank(cls, value: str) -> str:
        """Require non-whitespace spine reference and structural anchor."""
        trimmed = value.strip()
        if not trimmed:
            raise ValueError("Value must not be blank")
        return trimmed


ReadingPosition = Annotated[PdfPosition | EpubPosition, Field(discriminator="kind")]


class ProgressUpdateRequest(BaseModel):
    """Body for PUT /api/v1/books/{id}/progress."""

    model_config = ConfigDict(extra="forbid")

    expected_version: StrictInt = Field(ge=0)
    current_position: ReadingPosition
    current_progress: float = Field(ge=0.0, le=100.0)
    furthest_progress: float | None = Field(default=None, ge=0, le=100, allow_inf_nan=False)

    @field_validator("current_progress")
    @classmethod
    def validate_finite_progress(cls, value: float) -> float:
        """Reject NaN/Inf percentages."""
        if not math.isfinite(value):
            raise ValueError("current_progress must be finite")
        return float(value)


class ProgressVersionRequest(BaseModel):
    """Body for POST /progress/complete, /progress/unread, and /progress/reset."""

    model_config = ConfigDict(extra="forbid")

    expected_version: StrictInt = Field(ge=0)


class ProgressState(BaseModel):
    """Canonical reading progress state returned on success and error.current."""

    book_id: uuid.UUID
    current_position: ReadingPosition | None = None
    current_progress: float
    furthest_progress: float
    is_completed: bool
    completed_at: datetime | None = None
    version: int
    last_read_at: datetime | None = None
    updated_at: datetime | None = None
