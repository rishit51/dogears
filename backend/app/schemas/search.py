"""Schemas for M9 in-book ParadeDB search requests and candidate results."""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field, StrictInt, field_validator


def normalize_search_query(raw: str) -> str:
    """Strip soft hyphens and normalize whitespace without modifying search words."""
    without_soft_hyphens = raw.replace("\u00ad", "")
    collapsed = " ".join(without_soft_hyphens.split()).strip()
    if not collapsed:
        raise ValueError("Search query must not be blank")
    return collapsed


class SearchBookRequest(BaseModel):
    """Body for POST /api/v1/books/{id}/search."""

    model_config = ConfigDict(extra="forbid")

    q: str = Field(min_length=1, max_length=512)
    cursor: str | None = None
    limit: StrictInt = Field(default=30, ge=1, le=100)

    @field_validator("q")
    @classmethod
    def validate_and_normalize_q(cls, value: str) -> str:
        """Trim and collapse whitespace in search queries; reject blank input."""
        return normalize_search_query(value)


class SearchBookHit(BaseModel):
    """Source-ordered search candidate inside one authorized book."""

    position: int
    source_reference: str | None = None
    resource_id: str | None = None
    snippet: str


class SearchBookResponse(BaseModel):
    """Paginated source-ordered candidate results for POST /api/v1/books/{id}/search."""

    items: list[SearchBookHit]
    next_cursor: str | None = None
