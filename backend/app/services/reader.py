"""Authorized PDF range delivery, outline loading, and secure EPUB resource delivery."""

from __future__ import annotations

import hashlib
import posixpath
import re
import uuid
import zipfile
from dataclasses import dataclass
from typing import Any
from urllib.parse import unquote

from bs4 import BeautifulSoup, Tag
from fastapi import status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.core.logging import get_logger
from app.models.library import Book
from app.schemas.reader import (
    EpubManifestResource,
    EpubManifestResponse,
    EpubSpineItem,
    EpubTocNode,
    OutlineNode,
)
from app.services.documents import (
    MAX_EPUB_ENTRY_BYTES,
    MAX_EPUB_TEXT_DOC_BYTES,
    DocumentValidationError,
    _check_epub_archive_bounds,
    _check_epub_drm,
    _local_tag,
    _parse_opf_and_validate,
    _read_zip_member_bounded,
    _resolve_epub_href,
)
from app.services.storage import (
    StorageBackend,
    StorageError,
    StorageNotFoundError,
    book_original_key,
)

logger = get_logger(__name__)

READABLE_STATUSES = frozenset({"READY", "READY_WITH_WARNINGS"})

EPUB_CSP_HEADER = (
    "default-src 'none'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data:; "
    "font-src 'self' data:; "
    "media-src 'none'; "
    "script-src 'none'; "
    "object-src 'none'; "
    "frame-src 'none'; "
    "child-src 'none'; "
    "connect-src 'none'; "
    "base-uri 'none'; "
    "form-action 'none'"
)

DISALLOWED_RESOURCE_MEDIA_TYPES = frozenset(
    {
        "application/javascript",
        "text/javascript",
        "application/ecmascript",
        "text/ecmascript",
        "application/x-javascript",
        "application/x-shockwave-flash",
    }
)

HTML_MEDIA_TYPES = frozenset({"application/xhtml+xml", "text/html"})
SVG_MEDIA_TYPE = "image/svg+xml"
CSS_MEDIA_TYPE = "text/css"

DANGEROUS_HTML_TAGS = (
    "script",
    "iframe",
    "frame",
    "frameset",
    "object",
    "embed",
    "applet",
    "base",
    "portal",
    "audio",
    "video",
    "source",
    "track",
)

RESOURCE_URI_ATTRS = ("src", "poster", "data", "xlink:href")
SAFE_DATA_URI_RE = re.compile(
    r"^data:(image/(?:png|jpe?g|gif|webp|avif)|font/(?:woff2?|ttf|otf));base64,[A-Za-z0-9+/=\s]+$",
    re.IGNORECASE,
)
CSS_IMPORT_OR_URL_RE = re.compile(
    r"""(?P<import>@import\s+(?:url\(\s*(['"]?)([^)'"]+)\2\s*\)|(['"])([^'"]+)\4)([^;]*);)|(?P<url>url\(\s*(['"]?)([^)'"]+)\8\s*\))""",
    re.IGNORECASE,
)
CSS_UNSAFE_DECL_RE = re.compile(
    r"(?:expression\s*\(|-moz-binding\s*:|behavior\s*:)",
    re.IGNORECASE,
)
RESOURCE_ID_RE = re.compile(r"^[0-9a-f]{32}$")


class RangeNotSatisfiableError(Exception):
    """Raised when an HTTP Range header cannot be satisfied."""

    def __init__(self, total_size: int) -> None:
        super().__init__("Requested byte range is not satisfiable.")
        self.total_size = total_size


def derive_epub_resource_id(book_id: uuid.UUID, archive_path: str) -> str:
    """Derive a deterministic opaque resource ID from book UUID and normalized path."""
    digest = hashlib.sha256(f"dogear-epub-res:{book_id}:{archive_path}".encode()).hexdigest()
    return digest[:32]


async def get_readable_book(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
) -> Book:
    """Resolve an active owned book and ensure its processing status is readable."""
    book = (
        await db.execute(
            select(Book).where(
                Book.id == book_id,
                Book.user_id == user_id,
                Book.deleted_at.is_(None),
            )
        )
    ).scalar_one_or_none()
    if book is None:
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="book_not_found",
            message="Book not found.",
        )
    if book.processing_status not in READABLE_STATUSES:
        raise AppError(
            status_code=status.HTTP_409_CONFLICT,
            code="book_not_ready",
            message="Book is not ready for reading.",
        )
    return book


def parse_byte_range(range_header: str | None, total_size: int) -> tuple[bool, int, int]:
    """Parse an HTTP Range header into (is_partial, start, end_inclusive)."""
    if range_header is None:
        if total_size <= 0:
            return False, 0, -1
        return False, 0, total_size - 1

    if total_size <= 0:
        raise RangeNotSatisfiableError(total_size=0)

    raw = range_header.strip()
    if not raw.lower().startswith("bytes="):
        raise RangeNotSatisfiableError(total_size=total_size)

    spec = raw[6:].strip()
    if not spec or "," in spec or "-" not in spec:
        raise RangeNotSatisfiableError(total_size=total_size)

    start_part, end_part = spec.split("-", 1)
    start_part = start_part.strip()
    end_part = end_part.strip()

    if not start_part and not end_part:
        raise RangeNotSatisfiableError(total_size=total_size)

    if not start_part:
        # Suffix range: bytes=-N
        if not end_part.isdigit():
            raise RangeNotSatisfiableError(total_size=total_size)
        suffix_len = int(end_part)
        if suffix_len <= 0:
            raise RangeNotSatisfiableError(total_size=total_size)
        start = max(0, total_size - suffix_len)
        return True, start, total_size - 1

    if not start_part.isdigit():
        raise RangeNotSatisfiableError(total_size=total_size)
    start = int(start_part)
    if start >= total_size:
        raise RangeNotSatisfiableError(total_size=total_size)

    if not end_part:
        return True, start, total_size - 1

    if not end_part.isdigit():
        raise RangeNotSatisfiableError(total_size=total_size)
    end = int(end_part)
    if end < start:
        raise RangeNotSatisfiableError(total_size=total_size)

    return True, start, min(end, total_size - 1)


def get_pdf_size_bytes(
    *,
    storage: StorageBackend,
    user_id: uuid.UUID,
    book_id: uuid.UUID,
) -> int:
    """Stat the stored original PDF size or raise 404/503."""
    key = book_original_key(user_id, book_id, "PDF")
    try:
        info = storage.stat(key)
    except StorageError as exc:
        raise AppError(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="storage_unavailable",
            message="Storage backend is temporarily unavailable.",
        ) from exc
    if info is None:
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="content_not_found",
            message="Book content file not found.",
        )
    return info.size_bytes


@dataclass(frozen=True, slots=True)
class ParsedManifestEntry:
    """Internal manifest item mapping opaque resource_id to EPUB archive path."""

    manifest_id: str
    resource_id: str
    archive_path: str
    media_type: str
    properties: list[str]


@dataclass(frozen=True, slots=True)
class ParsedEpubPackage:
    """Validated EPUB manifest, spine, reading direction, and resource lookup."""

    title: str
    author: str | None
    reading_direction: str
    spine: list[EpubSpineItem]
    resources: list[EpubManifestResource]
    by_resource_id: dict[str, ParsedManifestEntry]
    by_archive_path: dict[str, ParsedManifestEntry]


def _is_allowed_media_type(media_type: str, archive_path: str) -> bool:
    lowered = media_type.split(";", 1)[0].strip().lower()
    if lowered in DISALLOWED_RESOURCE_MEDIA_TYPES:
        return False
    ext = posixpath.splitext(archive_path)[1].lower()
    if ext in {".js", ".mjs", ".cjs"}:
        return False
    if lowered:
        return lowered not in DISALLOWED_RESOURCE_MEDIA_TYPES
    return True


def _parse_epub_package(
    zf: zipfile.ZipFile,
    *,
    book: Book,
) -> ParsedEpubPackage:
    entries = _check_epub_archive_bounds(zf)
    _check_epub_drm(zf, entries)
    opf_path, opf_root = _parse_opf_and_validate(zf, entries)
    opf_dir = posixpath.dirname(opf_path)

    reading_direction = "ltr"
    manifest_by_id: dict[str, ParsedManifestEntry] = {}
    by_resource_id: dict[str, ParsedManifestEntry] = {}
    by_archive_path: dict[str, ParsedManifestEntry] = {}
    spine: list[EpubSpineItem] = []

    for elem in opf_root.iter():
        tag = _local_tag(elem.tag)
        if tag == "spine":
            ppd = elem.attrib.get("page-progression-direction", "").strip().lower()
            if ppd in {"ltr", "rtl"}:
                reading_direction = ppd
        elif tag == "item":
            manifest_id = elem.attrib.get("id", "").strip()
            href = elem.attrib.get("href", "").strip()
            media_type = elem.attrib.get("media-type", "application/octet-stream").strip().lower()
            properties = elem.attrib.get("properties", "").split()
            if not manifest_id or not href:
                continue
            resolved_path = _resolve_epub_href(opf_dir, unquote(href))
            if resolved_path not in entries:
                continue
            if not _is_allowed_media_type(media_type, resolved_path):
                continue

            resource_id = derive_epub_resource_id(book.id, resolved_path)
            entry = ParsedManifestEntry(
                manifest_id=manifest_id,
                resource_id=resource_id,
                archive_path=resolved_path,
                media_type=media_type,
                properties=properties,
            )
            manifest_by_id[manifest_id] = entry
            by_resource_id[resource_id] = entry
            by_archive_path[resolved_path] = entry

    spine_pos = 0
    for elem in opf_root.iter():
        if _local_tag(elem.tag) != "itemref":
            continue
        idref = elem.attrib.get("idref", "").strip()
        if not idref:
            continue
        spine_entry = manifest_by_id.get(idref)
        if spine_entry is None:
            raise DocumentValidationError("EPUB spine references an unavailable resource.")
        linear = elem.attrib.get("linear", "yes").strip().lower() != "no"
        spine.append(
            EpubSpineItem(
                position=spine_pos,
                manifest_id=spine_entry.manifest_id,
                resource_id=spine_entry.resource_id,
                href=f"/api/v1/books/{book.id}/resources/{spine_entry.resource_id}",
                source_reference=spine_entry.archive_path,
                media_type=spine_entry.media_type,
                linear=linear,
                properties=spine_entry.properties,
            )
        )
        spine_pos += 1

    if not spine:
        raise DocumentValidationError("EPUB contains no readable spine documents.")

    resources = [
        EpubManifestResource(
            resource_id=entry.resource_id,
            href=f"/api/v1/books/{book.id}/resources/{entry.resource_id}",
            source_reference=entry.archive_path,
            media_type=entry.media_type,
            properties=entry.properties,
        )
        for entry in by_archive_path.values()
    ]
    return ParsedEpubPackage(
        title=book.title,
        author=book.author,
        reading_direction=reading_direction,
        spine=spine,
        resources=resources,
        by_resource_id=by_resource_id,
        by_archive_path=by_archive_path,
    )


def _resolve_internal_target(
    *,
    current_archive_path: str,
    raw_ref: str,
    by_archive_path: dict[str, ParsedManifestEntry],
) -> tuple[ParsedManifestEntry, str | None] | None:
    trimmed = raw_ref.strip()
    if not trimmed:
        return None
    path_part, _, fragment = trimmed.partition("#")
    path_part = path_part.split("?", 1)[0].strip()
    frag = fragment.strip() or None
    if not path_part:
        current = by_archive_path.get(current_archive_path)
        return (current, frag) if current is not None else None

    if ":" in path_part or path_part.startswith("//") or path_part.startswith("/"):
        return None

    base_dir = posixpath.dirname(current_archive_path)
    try:
        resolved = _resolve_epub_href(base_dir, unquote(path_part))
    except DocumentValidationError:
        return None
    entry = by_archive_path.get(resolved)
    if entry is None:
        return None
    return entry, frag


def _is_remote_or_script_uri(uri: str) -> bool:
    stripped = uri.strip()
    lowered = re.sub(r"[\x00-\x20]+", "", stripped).lower()
    if lowered.startswith(
        ("javascript:", "vbscript:", "http:", "https:", "//", "ftp:", "ws:", "wss:")
    ):
        return True
    return bool(lowered.startswith("data:") and not SAFE_DATA_URI_RE.match(stripped))


def sanitize_epub_css(
    css_text: str,
    *,
    book_id: uuid.UUID,
    current_archive_path: str,
    by_archive_path: dict[str, ParsedManifestEntry],
) -> str:
    """Strip external loads/scripts from CSS and rewrite internal url()/@import to opaque IDs."""
    cleaned = CSS_UNSAFE_DECL_RE.sub("invalid(", css_text)

    def _replace_match(match: re.Match[str]) -> str:
        if match.group("import") is not None:
            raw_ref = (match.group(3) or match.group(5) or "").strip()
            trailing = match.group(6) or ""
            if _is_remote_or_script_uri(raw_ref):
                return ""
            resolved = _resolve_internal_target(
                current_archive_path=current_archive_path,
                raw_ref=raw_ref,
                by_archive_path=by_archive_path,
            )
            if resolved is None:
                return ""
            entry, _ = resolved
            if entry.media_type != CSS_MEDIA_TYPE:
                return ""
            return (
                f'@import url("/api/v1/books/{book_id}/resources/{entry.resource_id}"){trailing};'
            )

        raw_ref = match.group(9).strip()
        if not raw_ref or raw_ref.startswith("#"):
            return match.group(0)
        if SAFE_DATA_URI_RE.match(raw_ref):
            return match.group(0)
        if _is_remote_or_script_uri(raw_ref):
            return "none"
        resolved = _resolve_internal_target(
            current_archive_path=current_archive_path,
            raw_ref=raw_ref,
            by_archive_path=by_archive_path,
        )
        if resolved is None:
            return "none"
        entry, frag = resolved
        suffix = f"#{frag}" if frag else ""
        return f'url("/api/v1/books/{book_id}/resources/{entry.resource_id}{suffix}")'

    return CSS_IMPORT_OR_URL_RE.sub(_replace_match, cleaned)


def _rewrite_resource_ref(
    raw_ref: str,
    *,
    book_id: uuid.UUID,
    current_archive_path: str,
    by_archive_path: dict[str, ParsedManifestEntry],
) -> str | None:
    trimmed = raw_ref.strip()
    if not trimmed:
        return None
    if SAFE_DATA_URI_RE.match(trimmed):
        return trimmed
    if _is_remote_or_script_uri(trimmed):
        return None
    resolved = _resolve_internal_target(
        current_archive_path=current_archive_path,
        raw_ref=trimmed,
        by_archive_path=by_archive_path,
    )
    if resolved is None:
        return None
    entry, frag = resolved
    suffix = f"#{frag}" if frag else ""
    return f"/api/v1/books/{book_id}/resources/{entry.resource_id}{suffix}"


def sanitize_epub_markup(
    raw_bytes: bytes,
    *,
    book_id: uuid.UUID,
    current_archive_path: str,
    by_archive_path: dict[str, ParsedManifestEntry],
    is_svg: bool = False,
) -> bytes:
    """Sanitize EPUB XHTML/HTML/SVG by stripping scripts, remote loads, and rewriting links."""
    parser_name = "xml" if is_svg else "html.parser"
    soup = BeautifulSoup(raw_bytes, parser_name)

    for dangerous in soup.find_all(list(DANGEROUS_HTML_TAGS)):
        dangerous.decompose()

    for meta in list(soup.find_all("meta")):
        if not isinstance(meta, Tag):
            continue
        http_equiv = str(meta.get("http-equiv", "")).strip().lower()
        if http_equiv in {"refresh", "content-security-policy", "set-cookie"}:
            meta.decompose()

    for style_tag in list(soup.find_all("style")):
        if isinstance(style_tag, Tag) and style_tag.string:
            style_tag.string = sanitize_epub_css(
                style_tag.string,
                book_id=book_id,
                current_archive_path=current_archive_path,
                by_archive_path=by_archive_path,
            )

    for tag in list(soup.find_all(True)):
        if not isinstance(tag, Tag):
            continue

        for attr_name in list(tag.attrs.keys()):
            lowered_attr = attr_name.lower()
            if lowered_attr.startswith("on") or lowered_attr in {
                "srcdoc",
                "formaction",
                "ping",
            }:
                del tag.attrs[attr_name]

        if "style" in tag.attrs:
            style_val = tag.attrs["style"]
            if isinstance(style_val, str):
                tag.attrs["style"] = sanitize_epub_css(
                    style_val,
                    book_id=book_id,
                    current_archive_path=current_archive_path,
                    by_archive_path=by_archive_path,
                )

        tag_name = tag.name.lower()
        if tag_name == "link":
            rel_raw = tag.get("rel")
            rel_tokens = (
                {r.lower() for r in rel_raw}
                if isinstance(rel_raw, list)
                else {str(rel_raw).lower()}
                if rel_raw
                else set()
            )
            href_val = tag.get("href")
            if "stylesheet" in rel_tokens and isinstance(href_val, str):
                rewritten = _rewrite_resource_ref(
                    href_val,
                    book_id=book_id,
                    current_archive_path=current_archive_path,
                    by_archive_path=by_archive_path,
                )
                if rewritten is not None:
                    tag.attrs["href"] = rewritten
                    continue
            tag.decompose()
            continue

        if tag_name in {"a", "area"}:
            href_val = tag.get("href")
            if isinstance(href_val, str):
                trimmed = href_val.strip()
                lowered_no_ws = re.sub(r"[\x00-\x20]+", "", trimmed).lower()
                if not trimmed or trimmed.startswith("#"):
                    pass
                elif lowered_no_ws.startswith(("javascript:", "vbscript:", "data:")):
                    del tag.attrs["href"]
                elif lowered_no_ws.startswith(("http://", "https://", "mailto:")):
                    tag.attrs["href"] = trimmed
                    tag.attrs["target"] = "_blank"
                    tag.attrs["rel"] = "noopener noreferrer nofollow"
                    tag.attrs["data-dogear-external"] = "true"
                elif lowered_no_ws.startswith("//"):
                    del tag.attrs["href"]
                else:
                    resolved = _resolve_internal_target(
                        current_archive_path=current_archive_path,
                        raw_ref=trimmed,
                        by_archive_path=by_archive_path,
                    )
                    if resolved is None:
                        del tag.attrs["href"]
                    else:
                        entry, frag = resolved
                        suffix = f"#{frag}" if frag else ""
                        tag.attrs["href"] = (
                            f"/api/v1/books/{book_id}/resources/{entry.resource_id}{suffix}"
                        )
                        tag.attrs["data-dogear-resource-id"] = entry.resource_id
                        if frag:
                            tag.attrs["data-dogear-fragment"] = frag
            continue

        for attr_name in RESOURCE_URI_ATTRS:
            val = tag.get(attr_name)
            if isinstance(val, str):
                rewritten = _rewrite_resource_ref(
                    val,
                    book_id=book_id,
                    current_archive_path=current_archive_path,
                    by_archive_path=by_archive_path,
                )
                if rewritten is None:
                    del tag.attrs[attr_name]
                else:
                    tag.attrs[attr_name] = rewritten

        # Strip non-trivial srcset references or rewrite each candidate safely
        if "srcset" in tag.attrs:
            raw_srcset = tag.attrs["srcset"]
            if isinstance(raw_srcset, str):
                safe_candidates: list[str] = []
                for candidate in raw_srcset.split(","):
                    parts = candidate.strip().split()
                    if not parts:
                        continue
                    rewritten = _rewrite_resource_ref(
                        parts[0],
                        book_id=book_id,
                        current_archive_path=current_archive_path,
                        by_archive_path=by_archive_path,
                    )
                    if rewritten is not None:
                        descriptor = f" {' '.join(parts[1:])}" if len(parts) > 1 else ""
                        safe_candidates.append(f"{rewritten}{descriptor}")
                if safe_candidates:
                    tag.attrs["srcset"] = ", ".join(safe_candidates)
                else:
                    del tag.attrs["srcset"]

        # Strip SVG <use href="..."> / non-a href attributes unless internal/safe
        if tag_name not in {"a", "area"} and "href" in tag.attrs:
            href_val = tag.attrs["href"]
            if isinstance(href_val, str):
                if href_val.strip().startswith("#"):
                    pass
                else:
                    rewritten = _rewrite_resource_ref(
                        href_val,
                        book_id=book_id,
                        current_archive_path=current_archive_path,
                        by_archive_path=by_archive_path,
                    )
                    if rewritten is None:
                        del tag.attrs["href"]
                    else:
                        tag.attrs["href"] = rewritten

    return str(soup).encode("utf-8")


def _build_epub_toc(
    raw_toc: list[dict[str, Any]] | None,
    *,
    book_id: uuid.UUID,
    by_archive_path: dict[str, ParsedManifestEntry],
    prefix: str = "toc-",
) -> list[EpubTocNode]:
    if not raw_toc:
        return []
    nodes: list[EpubTocNode] = []
    for idx, item in enumerate(raw_toc):
        title = str(item.get("title", "")).strip()
        if not title:
            continue
        node_id = str(item.get("id") or f"{prefix}{idx}")
        raw_href = item.get("href")
        resource_id: str | None = None
        fragment: str | None = None
        resolved_href: str | None = None
        source_reference: str | None = None
        if isinstance(raw_href, str) and raw_href.strip():
            path_part, _, frag_part = raw_href.strip().partition("#")
            path_part = path_part.split("?", 1)[0].strip()
            frag = frag_part.strip() or None
            entry = by_archive_path.get(path_part)
            if entry is not None:
                resource_id = entry.resource_id
                fragment = frag
                source_reference = f"{entry.archive_path}#{frag}" if frag else entry.archive_path
                resolved_href = f"/api/v1/books/{book_id}/resources/{entry.resource_id}" + (
                    f"#{frag}" if frag else ""
                )

        children_raw = item.get("children")
        children = (
            _build_epub_toc(
                children_raw,
                book_id=book_id,
                by_archive_path=by_archive_path,
                prefix=f"{node_id}-",
            )
            if isinstance(children_raw, list)
            else []
        )
        nodes.append(
            EpubTocNode(
                id=node_id,
                title=title,
                resource_id=resource_id,
                fragment=fragment,
                href=resolved_href,
                source_reference=source_reference,
                children=children,
            )
        )
    return nodes


def build_epub_manifest(
    *,
    book: Book,
    storage: StorageBackend,
) -> EpubManifestResponse:
    """Load an authorized EPUB via read-only seekable handle and construct its opaque manifest."""
    orig_key = book_original_key(book.user_id, book.id, "EPUB")
    try:
        with (
            storage.open_read_only_seekable(orig_key) as epub_stream,
            zipfile.ZipFile(epub_stream, "r") as zf,
        ):
            pkg = _parse_epub_package(zf, book=book)
    except StorageNotFoundError as exc:
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="content_not_found",
            message="Book content file not found.",
        ) from exc
    except StorageError as exc:
        raise AppError(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="storage_unavailable",
            message="Storage backend is temporarily unavailable.",
        ) from exc
    except (DocumentValidationError, zipfile.BadZipFile, OSError) as exc:
        raise AppError(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code="invalid_document",
            message=str(exc),
        ) from exc

    raw_toc = book.table_of_contents if isinstance(book.table_of_contents, list) else None
    toc = _build_epub_toc(raw_toc, book_id=book.id, by_archive_path=pkg.by_archive_path)
    return EpubManifestResponse(
        book_id=book.id,
        title=pkg.title,
        author=pkg.author,
        reading_direction=pkg.reading_direction,
        spine=pkg.spine,
        resources=pkg.resources,
        toc=toc,
    )


def load_sanitized_epub_resource(
    *,
    book: Book,
    resource_id: str,
    storage: StorageBackend,
) -> tuple[bytes, str]:
    """Resolve an authorized opaque EPUB resource_id and return (sanitized_bytes, media_type)."""
    if not RESOURCE_ID_RE.match(resource_id):
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="resource_not_found",
            message="EPUB resource not found.",
        )

    orig_key = book_original_key(book.user_id, book.id, "EPUB")
    try:
        with (
            storage.open_read_only_seekable(orig_key) as epub_stream,
            zipfile.ZipFile(epub_stream, "r") as zf,
        ):
            pkg = _parse_epub_package(zf, book=book)
            entry = pkg.by_resource_id.get(resource_id)
            if entry is None:
                raise AppError(
                    status_code=status.HTTP_404_NOT_FOUND,
                    code="resource_not_found",
                    message="EPUB resource not found.",
                )

            max_bytes = (
                MAX_EPUB_TEXT_DOC_BYTES
                if entry.media_type in HTML_MEDIA_TYPES
                or entry.media_type in {CSS_MEDIA_TYPE, SVG_MEDIA_TYPE}
                else MAX_EPUB_ENTRY_BYTES
            )
            raw_bytes = _read_zip_member_bounded(zf, entry.archive_path, max_bytes)
    except AppError:
        raise
    except StorageNotFoundError as exc:
        raise AppError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="content_not_found",
            message="Book content file not found.",
        ) from exc
    except StorageError as exc:
        raise AppError(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="storage_unavailable",
            message="Storage backend is temporarily unavailable.",
        ) from exc
    except (DocumentValidationError, zipfile.BadZipFile, OSError) as exc:
        raise AppError(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code="invalid_document",
            message=str(exc),
        ) from exc

    if entry.media_type in HTML_MEDIA_TYPES:
        sanitized = sanitize_epub_markup(
            raw_bytes,
            book_id=book.id,
            current_archive_path=entry.archive_path,
            by_archive_path=pkg.by_archive_path,
            is_svg=False,
        )
        return sanitized, f"{entry.media_type}; charset=utf-8"

    if entry.media_type == SVG_MEDIA_TYPE:
        sanitized = sanitize_epub_markup(
            raw_bytes,
            book_id=book.id,
            current_archive_path=entry.archive_path,
            by_archive_path=pkg.by_archive_path,
            is_svg=True,
        )
        return sanitized, f"{SVG_MEDIA_TYPE}; charset=utf-8"

    if entry.media_type == CSS_MEDIA_TYPE:
        css_text = raw_bytes.decode("utf-8", errors="replace")
        sanitized_css = sanitize_epub_css(
            css_text,
            book_id=book.id,
            current_archive_path=entry.archive_path,
            by_archive_path=pkg.by_archive_path,
        ).encode("utf-8")
        return sanitized_css, f"{CSS_MEDIA_TYPE}; charset=utf-8"

    return raw_bytes, entry.media_type


def normalize_book_outline(
    *,
    book: Book,
    storage: StorageBackend,
) -> list[OutlineNode]:
    """Return nested OutlineNode list aligned with readerApi.ts."""
    raw_toc = book.table_of_contents if isinstance(book.table_of_contents, list) else None
    if not raw_toc:
        return []

    if book.format == "EPUB":
        manifest = build_epub_manifest(book=book, storage=storage)

        def _convert_epub(nodes: list[EpubTocNode]) -> list[OutlineNode]:
            return [
                OutlineNode(
                    id=n.id,
                    title=n.title,
                    page_index=None,
                    href=n.href,
                    resource_id=n.resource_id,
                    fragment=n.fragment,
                    children=_convert_epub(n.children),
                )
                for n in nodes
            ]

        return _convert_epub(manifest.toc)

    def _convert_pdf(items: list[Any], prefix: str = "toc-") -> list[OutlineNode]:
        out: list[OutlineNode] = []
        for idx, item in enumerate(items):
            if not isinstance(item, dict):
                continue
            title = str(item.get("title", "")).strip()
            if not title:
                continue
            node_id = str(item.get("id") or f"{prefix}{idx}")
            raw_page = item.get("page_index")
            if raw_page is None:
                raw_page = item.get("page")
            if raw_page is None:
                raw_page = item.get("position")
            page_index = raw_page if isinstance(raw_page, int) and raw_page >= 0 else None
            children_raw = item.get("children")
            children = (
                _convert_pdf(children_raw, prefix=f"{node_id}-")
                if isinstance(children_raw, list)
                else []
            )
            out.append(
                OutlineNode(
                    id=node_id,
                    title=title,
                    page_index=page_index,
                    href=None,
                    children=children,
                )
            )
        return out

    return _convert_pdf(raw_toc)
