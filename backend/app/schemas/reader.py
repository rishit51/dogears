"""Schemas for M5/M6 reader content, outline, and EPUB manifest delivery."""

from __future__ import annotations

import uuid

from pydantic import BaseModel, Field


class OutlineNode(BaseModel):
    """Nested outline node aligned with frontend readerApi.ts."""

    id: str | None = None
    title: str
    page_index: int | None = None
    href: str | None = None
    resource_id: str | None = None
    fragment: str | None = None
    children: list[OutlineNode] = Field(default_factory=list)


class OutlineResponse(BaseModel):
    """Response payload for GET /api/v1/books/{id}/outline."""

    items: list[OutlineNode]


class EpubManifestResource(BaseModel):
    """Authorized EPUB resource entry identified by an opaque resource_id."""

    resource_id: str
    href: str
    source_reference: str
    media_type: str
    properties: list[str] = Field(default_factory=list)


class EpubSpineItem(BaseModel):
    """Ordered EPUB spine document referencing an opaque resource_id."""

    position: int
    manifest_id: str
    resource_id: str
    href: str
    source_reference: str
    media_type: str
    linear: bool = True
    properties: list[str] = Field(default_factory=list)


class EpubTocNode(BaseModel):
    """EPUB table-of-contents entry resolved to opaque resource_id and fragment."""

    id: str
    title: str
    resource_id: str | None = None
    fragment: str | None = None
    href: str | None = None
    source_reference: str | None = None
    children: list[EpubTocNode] = Field(default_factory=list)


class EpubManifestResponse(BaseModel):
    """Response payload for GET /api/v1/books/{id}/manifest."""

    book_id: uuid.UUID
    title: str
    author: str | None = None
    reading_direction: str = "ltr"
    spine: list[EpubSpineItem]
    resources: list[EpubManifestResource]
    toc: list[EpubTocNode] = Field(default_factory=list)
