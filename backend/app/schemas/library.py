"""Library schemas aligned with frontend/src/features/library/libraryApi.ts."""

from __future__ import annotations

import uuid
from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field, field_validator


def _normalize_folder_name(value: str) -> str:
    trimmed = value.strip()
    if not trimmed:
        raise ValueError("Folder name must not be blank")
    if len(trimmed) > 255:
        raise ValueError("Folder name must be at most 255 characters")
    return trimmed


class FolderItem(BaseModel):
    """Folder record returned by library folder endpoints."""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    parent_id: uuid.UUID | None
    name: str
    created_at: datetime
    updated_at: datetime


class PaginatedFolders(BaseModel):
    """Cursor-paginated list of folders."""

    items: list[FolderItem]
    next_cursor: str | None = None


class CreateFolderRequest(BaseModel):
    """Body for POST /api/v1/folders."""

    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=255)
    parent_id: uuid.UUID | None = None

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        """Trim and require non-blank folder names."""
        return _normalize_folder_name(value)


class RenameFolderRequest(BaseModel):
    """Body for PATCH /api/v1/folders/{id}."""

    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=255)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        """Trim and require non-blank folder names."""
        return _normalize_folder_name(value)


class BookSummary(BaseModel):
    """Book card payload returned in GET /api/v1/books."""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    folder_id: uuid.UUID | None
    title: str
    original_filename: str
    author: str | None
    format: str
    page_count: int | None = None
    file_size_bytes: int
    has_cover: bool
    search_available: bool = False
    processing_status: str
    processing_error: str | None = None
    current_progress: float | None = None
    furthest_progress: float | None = None
    is_completed: bool = False
    last_read_at: datetime | None = None
    created_at: datetime
    updated_at: datetime
    deleted_at: datetime | None = None


class BookDetail(BookSummary):
    """Detailed book metadata returned by GET/PATCH /api/v1/books/{id}."""

    description: str | None = None
    available_tools: dict[str, bool] = Field(default_factory=dict)


class PaginatedBooks(BaseModel):
    """Cursor-paginated list of books."""

    items: list[BookSummary]
    next_cursor: str | None = None


class UpdateBookMetadataRequest(BaseModel):
    """Body for PATCH /api/v1/books/{id}."""

    model_config = ConfigDict(extra="forbid")

    title: str | None = None
    author: str | None = None
    description: str | None = None

    @field_validator("title")
    @classmethod
    def validate_title(cls, value: str | None) -> str | None:
        """Ensure provided title is non-blank."""
        if value is None:
            return None
        trimmed = value.strip()
        if not trimmed:
            raise ValueError("Title must not be blank")
        return trimmed


class MoveItemsRequest(BaseModel):
    """Body for POST /api/v1/moves."""

    model_config = ConfigDict(extra="forbid")

    book_ids: list[uuid.UUID] = Field(default_factory=list)
    folder_ids: list[uuid.UUID] = Field(default_factory=list)
    destination_id: uuid.UUID | None = None


class MoveItemsResponse(BaseModel):
    """Response confirming atomic move results."""

    moved_book_ids: list[uuid.UUID]
    moved_folder_ids: list[uuid.UUID]
    destination_id: uuid.UUID | None
