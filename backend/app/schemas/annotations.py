"""Schemas and canonicalization rules for highlights and bookmarks."""

from __future__ import annotations

import math
import uuid
from datetime import datetime
from typing import Annotated, Literal
from urllib.parse import quote, unquote

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictInt,
    field_validator,
    model_validator,
)

HighlightColor = Literal["yellow", "pink", "mint", "lavender", "orange"]
RECT_ROUND_DIGITS = 6
RECT_EDGE_TOLERANCE = 1e-3


def _round_coord(value: float) -> float:
    return round(float(value), RECT_ROUND_DIGITS)


def _strip_required_text(value: str, *, field_name: str) -> str:
    trimmed = value.strip()
    if not trimmed:
        raise ValueError(f"{field_name} must not be blank")
    return trimmed


def _normalize_optional_text(value: str | None) -> str | None:
    if value is None:
        return None
    trimmed = value.strip()
    return trimmed if trimmed else None


def canonicalize_epub_anchor(raw: str) -> str:
    """Normalize structural EPUB anchor formatting while preserving compatibility."""
    trimmed = _strip_required_text(raw, field_name="anchor")
    if not trimmed.startswith("v1:"):
        return trimmed

    parts = trimmed.split(":")
    if len(parts) < 5:
        return trimmed

    resource_id = parts[1].strip()
    target_part = parts[2].strip()
    try:
        offset_num = float(parts[3])
        ratio_num = float(parts[4])
    except ValueError:
        return trimmed

    if not resource_id or not math.isfinite(offset_num) or not math.isfinite(ratio_num):
        return trimmed

    norm_offset = max(0, round(offset_num))
    norm_ratio = max(0.0, min(1.0, ratio_num))

    if target_part.startswith("#"):
        decoded_id = unquote(target_part[1:]).strip()
        encoded_id = quote(decoded_id, safe="-_.!~*'()")
        norm_target = f"#{encoded_id}" if decoded_id else "@0"
    elif target_part.startswith("@"):
        raw_path = target_part[1:].strip()
        segments = [seg.strip() for seg in raw_path.split(".") if seg.strip()]
        if segments and all(seg.isdigit() for seg in segments):
            norm_target = "@" + ".".join(str(int(seg)) for seg in segments)
        else:
            norm_target = f"@{raw_path or '0'}"
    else:
        norm_target = target_part or "@0"

    return f"v1:{resource_id}:{norm_target}:{norm_offset}:{norm_ratio:.6f}"


class PdfHighlightRect(BaseModel):
    """Normalized [0, 1] bounding rectangle on a PDF page."""

    model_config = ConfigDict(extra="forbid")

    page_index: StrictInt = Field(ge=0)
    x: float = Field(ge=0.0, le=1.0)
    y: float = Field(ge=0.0, le=1.0)
    width: float = Field(gt=0.0, le=1.0)
    height: float = Field(gt=0.0, le=1.0)

    @field_validator("x", "y", "width", "height")
    @classmethod
    def validate_finite(cls, value: float) -> float:
        """Reject NaN/Inf coordinates."""
        if not math.isfinite(value):
            raise ValueError("Rectangle coordinates must be finite")
        return float(value)

    @model_validator(mode="after")
    def validate_and_normalize_bounds(self) -> PdfHighlightRect:
        """Clamp tiny floating-point edge rounding and normalize precision."""
        x = _round_coord(self.x)
        y = _round_coord(self.y)
        if x + self.width > 1.0 + RECT_EDGE_TOLERANCE:
            raise ValueError("x + width must not exceed 1.0")
        if y + self.height > 1.0 + RECT_EDGE_TOLERANCE:
            raise ValueError("y + height must not exceed 1.0")
        width = _round_coord(min(self.width, max(0.0, 1.0 - x)))
        height = _round_coord(min(self.height, max(0.0, 1.0 - y)))
        if width <= 0.0 or height <= 0.0:
            raise ValueError("Rectangle width and height must be positive")
        self.x = x
        self.y = y
        self.width = width
        self.height = height
        return self


class PdfHighlightAnchor(BaseModel):
    """Canonical PDF highlight anchor supporting cross-page selections and context."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["pdf"]
    start_page_index: StrictInt = Field(ge=0)
    end_page_index: StrictInt = Field(ge=0)
    rects: list[PdfHighlightRect] = Field(min_length=1, max_length=2000)
    start_offset: StrictInt | None = Field(default=None, ge=0)
    end_offset: StrictInt | None = Field(default=None, ge=0)
    prefix_context: str = Field(default="", max_length=256)
    suffix_context: str = Field(default="", max_length=256)

    @model_validator(mode="after")
    def validate_span(self) -> PdfHighlightAnchor:
        """Validate page bounds, optional offset pairs, and normalized rect pages."""
        if self.end_page_index < self.start_page_index:
            raise ValueError("end_page_index must be >= start_page_index")
        if (self.start_offset is None) != (self.end_offset is None):
            raise ValueError("start_offset and end_offset must be provided together")
        if (
            self.start_offset is not None
            and self.end_offset is not None
            and self.start_page_index == self.end_page_index
            and self.end_offset <= self.start_offset
        ):
            raise ValueError("end_offset must be > start_offset on the same page")

        rect_pages = {rect.page_index for rect in self.rects}
        for rect in self.rects:
            if not (self.start_page_index <= rect.page_index <= self.end_page_index):
                raise ValueError("All rect page_index values must fall within start..end pages")
        if self.start_page_index not in rect_pages or self.end_page_index not in rect_pages:
            raise ValueError("rects must include at least one rect on start and end pages")

        self.rects = sorted(
            self.rects,
            key=lambda r: (r.page_index, r.y, r.x, r.width, r.height),
        )
        return self


class EpubHighlightAnchor(BaseModel):
    """Canonical EPUB structural highlight anchor supporting cross-spine spans."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["epub"]
    start_spine_ref: str = Field(min_length=1, max_length=1024)
    end_spine_ref: str = Field(min_length=1, max_length=1024)
    start_anchor: str = Field(min_length=1, max_length=2048)
    end_anchor: str = Field(min_length=1, max_length=2048)
    start_offset: StrictInt = Field(ge=0)
    end_offset: StrictInt = Field(ge=0)
    prefix_context: str = Field(default="", max_length=256)
    suffix_context: str = Field(default="", max_length=256)

    @field_validator("start_spine_ref", "end_spine_ref")
    @classmethod
    def validate_spine_ref(cls, value: str) -> str:
        """Require non-blank spine references."""
        return _strip_required_text(value, field_name="spine_ref")

    @field_validator("start_anchor", "end_anchor")
    @classmethod
    def normalize_anchor(cls, value: str) -> str:
        """Canonicalize structural anchor formatting."""
        return canonicalize_epub_anchor(value)

    @model_validator(mode="after")
    def validate_span(self) -> EpubHighlightAnchor:
        """Ensure non-empty character span when within one spine document."""
        if self.start_spine_ref == self.end_spine_ref and self.end_offset <= self.start_offset:
            raise ValueError("end_offset must be > start_offset within the same spine item")
        return self


HighlightAnchor = Annotated[PdfHighlightAnchor | EpubHighlightAnchor, Field(discriminator="kind")]


class CreateHighlightRequest(BaseModel):
    """Body for POST /api/v1/books/{id}/highlights."""

    model_config = ConfigDict(extra="forbid")

    selected_text: str = Field(min_length=1, max_length=32768)
    anchor: HighlightAnchor
    color: HighlightColor
    comment: str | None = Field(default=None, max_length=10000)

    @field_validator("selected_text")
    @classmethod
    def validate_selected_text(cls, value: str) -> str:
        """Trim surrounding whitespace and forbid blank highlighted text."""
        return _strip_required_text(value, field_name="selected_text")

    @field_validator("comment")
    @classmethod
    def normalize_comment(cls, value: str | None) -> str | None:
        """Convert blank comments to null so comments remain concise."""
        return _normalize_optional_text(value)


class UpdateHighlightRequest(BaseModel):
    """Body for PATCH /api/v1/books/{id}/highlights/{highlight_id}."""

    model_config = ConfigDict(extra="forbid")

    selected_text: str | None = Field(default=None, min_length=1, max_length=32768)
    anchor: HighlightAnchor | None = None
    color: HighlightColor | None = None
    comment: str | None = Field(default=None, max_length=10000)

    @field_validator("selected_text")
    @classmethod
    def validate_selected_text(cls, value: str | None) -> str | None:
        """Trim non-null selected_text updates."""
        if value is None:
            return None
        return _strip_required_text(value, field_name="selected_text")

    @field_validator("comment")
    @classmethod
    def normalize_comment(cls, value: str | None) -> str | None:
        """Normalize empty comments to null (deletes existing comment)."""
        return _normalize_optional_text(value)

    @model_validator(mode="after")
    def forbid_explicit_null_required_fields(self) -> UpdateHighlightRequest:
        """Allow null only on comment; disallow explicit null on non-nullable fields."""
        for required_field in ("selected_text", "anchor", "color"):
            if required_field in self.model_fields_set and getattr(self, required_field) is None:
                raise ValueError(f"{required_field} cannot be null")
        return self


class HighlightItem(BaseModel):
    """Serialized highlight entry."""

    id: uuid.UUID
    book_id: uuid.UUID
    selected_text: str
    anchor: HighlightAnchor
    color: HighlightColor
    comment: str | None
    created_at: datetime
    updated_at: datetime


class PaginatedHighlights(BaseModel):
    """Cursor-paginated list of highlights."""

    items: list[HighlightItem]
    next_cursor: str | None = None


class PdfBookmarkPositionInput(BaseModel):
    """Input PDF bookmark location; scroll offset is ignored on canonicalization."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["pdf"]
    page_index: StrictInt = Field(ge=0)
    offset_ratio: float | None = Field(default=None, ge=0.0, le=1.0, exclude=True)

    @field_validator("offset_ratio")
    @classmethod
    def validate_finite_offset(cls, value: float | None) -> float | None:
        """Reject NaN/Inf offset_ratio if supplied."""
        if value is not None and not math.isfinite(value):
            raise ValueError("offset_ratio must be finite")
        return value


class EpubBookmarkPositionInput(BaseModel):
    """Input EPUB bookmark location; transient layout details are ignored on canonicalization."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["epub"]
    spine_ref: str = Field(min_length=1, max_length=1024)
    anchor: str = Field(min_length=1, max_length=2048)
    page_index: StrictInt | None = Field(default=None, ge=0, exclude=True)
    page_count: StrictInt | None = Field(default=None, ge=1, exclude=True)
    spine_index: StrictInt | None = Field(default=None, ge=0, exclude=True)

    @field_validator("spine_ref")
    @classmethod
    def validate_spine_ref(cls, value: str) -> str:
        """Require non-blank spine reference."""
        return _strip_required_text(value, field_name="spine_ref")

    @field_validator("anchor")
    @classmethod
    def normalize_anchor(cls, value: str) -> str:
        """Canonicalize structural anchor string."""
        return canonicalize_epub_anchor(value)


BookmarkPositionInput = Annotated[
    PdfBookmarkPositionInput | EpubBookmarkPositionInput,
    Field(discriminator="kind"),
]


class PdfBookmarkPosition(BaseModel):
    """Canonical stored PDF bookmark location (page only)."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["pdf"]
    page_index: StrictInt = Field(ge=0)


class EpubBookmarkPosition(BaseModel):
    """Canonical stored EPUB bookmark location."""

    model_config = ConfigDict(extra="forbid")

    kind: Literal["epub"]
    spine_ref: str
    anchor: str


BookmarkPosition = Annotated[
    PdfBookmarkPosition | EpubBookmarkPosition,
    Field(discriminator="kind"),
]


def canonicalize_bookmark_position(position: BookmarkPositionInput) -> BookmarkPosition:
    """Strip layout-only properties and return the canonical bookmark location."""
    if isinstance(position, PdfBookmarkPositionInput):
        return PdfBookmarkPosition(kind="pdf", page_index=position.page_index)
    return EpubBookmarkPosition(
        kind="epub",
        spine_ref=position.spine_ref,
        anchor=position.anchor,
    )


class CreateBookmarkRequest(BaseModel):
    """Body for POST /api/v1/books/{id}/bookmarks."""

    model_config = ConfigDict(extra="forbid")

    position: BookmarkPositionInput
    name: str | None = Field(default=None, max_length=255)

    @field_validator("name")
    @classmethod
    def normalize_name(cls, value: str | None) -> str | None:
        """Trim optional bookmark label and convert blanks to null."""
        return _normalize_optional_text(value)


class UpdateBookmarkRequest(BaseModel):
    """Body for PATCH /api/v1/books/{id}/bookmarks/{bookmark_id}."""

    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, max_length=255)

    @field_validator("name")
    @classmethod
    def normalize_name(cls, value: str | None) -> str | None:
        """Trim bookmark label update and allow clearing via null/blank."""
        return _normalize_optional_text(value)


class BookmarkItem(BaseModel):
    """Serialized bookmark entry."""

    id: uuid.UUID
    book_id: uuid.UUID
    name: str | None
    position: BookmarkPosition
    created_at: datetime
    updated_at: datetime


class PaginatedBookmarks(BaseModel):
    """Cursor-paginated list of bookmarks."""

    items: list[BookmarkItem]
    next_cursor: str | None = None
