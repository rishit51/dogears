"""Untrusted PDF/EPUB validation, bounded extraction, and cover image processing."""

from __future__ import annotations

import io
import posixpath
import re
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import defusedxml.ElementTree as DefusedET
import pypdfium2 as pdfium
from bs4 import BeautifulSoup
from PIL import Image, ImageOps, UnidentifiedImageError
from pypdf import PdfReader
from pypdf.errors import PdfReadError

from app.core.logging import get_logger

logger = get_logger(__name__)

# Bounded archive and image decoding limits against zip/decompression bombs
MAX_EPUB_ENTRIES = 5000
MAX_EPUB_TOTAL_UNCOMPRESSED_BYTES = 512 * 1024 * 1024
MAX_EPUB_ENTRY_BYTES = 64 * 1024 * 1024
MAX_EPUB_XML_BYTES = 8 * 1024 * 1024
MAX_EPUB_TEXT_DOC_BYTES = 16 * 1024 * 1024
MAX_EPUB_COVER_BYTES = 20 * 1024 * 1024
MAX_IMAGE_PIXELS = 40_000_000

COVER_MAX_SIZE = (800, 1200)
THUMBNAIL_MAX_SIZE = (300, 450)

FONT_OBFUSCATION_ALGORITHMS = frozenset(
    {
        "http://www.idpf.org/2008/embedding",
        "http://ns.adobe.com/pdf/enc#RC",
    }
)


class DocumentValidationError(Exception):
    """Raised when an uploaded file is corrupt, encrypted, DRM-protected, or unsupported."""


class CoverValidationError(Exception):
    """Raised when replacement cover artwork is invalid or unsupported."""


@dataclass(frozen=True, slots=True)
class ExtractedTextChunk:
    """Plain text extracted for one PDF page or EPUB spine document."""

    position: int
    source_reference: str | None
    content: str


@dataclass(slots=True)
class ExtractedDocument:
    """Structured metadata, outline, cover artwork, text, and warnings."""

    title: str | None = None
    author: str | None = None
    description: str | None = None
    page_count: int | None = None
    table_of_contents: list[dict[str, Any]] | None = None
    cover_webp: bytes | None = None
    thumbnail_webp: bytes | None = None
    text_chunks: list[ExtractedTextChunk] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


_LINE_BREAK_HYPHEN_RE = re.compile(r"([A-Za-z0-9])-[ \t]*\r?\n[ \t]*([A-Za-z0-9])")


def _sanitize_pg_text(value: str | bytes) -> str:
    """Decode bytes if needed and strip NUL bytes and unpaired surrogates rejected by PostgreSQL."""
    text = value.decode("utf-8", errors="replace") if isinstance(value, bytes) else str(value)
    cleaned = text.replace("\x00", "")
    try:
        cleaned.encode("utf-8")
        return cleaned
    except UnicodeEncodeError:
        return cleaned.encode("utf-8", errors="ignore").decode("utf-8")


def _normalize_extracted_text(raw_text: str) -> str:
    sanitized = _sanitize_pg_text(raw_text)
    without_soft_hyphens = sanitized.replace("\u00ad", "")
    dehyphenated = _LINE_BREAK_HYPHEN_RE.sub(r"\1\2", without_soft_hyphens)
    return " ".join(dehyphenated.split()).strip()


def _clean_text(value: str | bytes | None) -> str | None:
    if value is None:
        return None
    sanitized = _sanitize_pg_text(value)
    cleaned = " ".join(sanitized.split()).strip()
    return cleaned or None


def _encode_cover_and_thumbnail(image: Image.Image) -> tuple[bytes, bytes]:
    normalized = ImageOps.exif_transpose(image)
    if normalized.mode not in {"RGB", "RGBA"}:
        normalized = normalized.convert("RGBA" if "A" in normalized.getbands() else "RGB")

    cover_img = normalized.copy()
    cover_img.thumbnail(COVER_MAX_SIZE, Image.Resampling.LANCZOS)
    cover_buf = io.BytesIO()
    cover_img.save(cover_buf, format="WEBP", quality=85, method=4)

    thumb_img = normalized.copy()
    thumb_img.thumbnail(THUMBNAIL_MAX_SIZE, Image.Resampling.LANCZOS)
    thumb_buf = io.BytesIO()
    thumb_img.save(thumb_buf, format="WEBP", quality=80, method=4)

    return cover_buf.getvalue(), thumb_buf.getvalue()


def process_uploaded_cover_bytes(raw_bytes: bytes) -> tuple[bytes, bytes]:
    """Validate uploaded cover image bytes and encode clean cover/thumbnail WebP assets."""
    if not raw_bytes:
        raise CoverValidationError("Cover image file is empty.")

    Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            fmt = (img.format or "").upper()
            if fmt not in {"JPEG", "PNG", "WEBP", "GIF"}:
                raise CoverValidationError("Cover image must be JPEG, PNG, WebP, or GIF.")
            img.verify()
        with Image.open(io.BytesIO(raw_bytes)) as img_reopened:
            img_reopened.load()
            return _encode_cover_and_thumbnail(img_reopened)
    except CoverValidationError:
        raise
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError) as exc:
        raise CoverValidationError("Invalid or corrupt cover image file.") from exc


def _validate_zip_entry_name(name: str) -> str:
    if not name or "\x00" in name or "\\" in name or name.startswith("/"):
        raise DocumentValidationError("EPUB archive contains an invalid path.")
    parts = name.split("/")
    if any(part in {".", ".."} for part in parts if part != ""):
        raise DocumentValidationError("EPUB archive contains an unsafe path escape.")
    return posixpath.normpath(name)


def _resolve_epub_href(base_dir: str, href: str) -> str:
    raw_path = href.split("#", 1)[0].split("?", 1)[0].strip()
    if not raw_path or "\\" in raw_path or raw_path.startswith("/"):
        raise DocumentValidationError("EPUB manifest contains an unsafe resource path.")
    joined = posixpath.normpath(posixpath.join(base_dir, raw_path) if base_dir else raw_path)
    if joined == ".." or joined.startswith("../") or joined.startswith("/"):
        raise DocumentValidationError("EPUB manifest reference escapes archive root.")
    return joined


def _read_zip_member_bounded(zf: zipfile.ZipFile, member_name: str, max_bytes: int) -> bytes:
    info = zf.getinfo(member_name)
    if info.file_size > max_bytes:
        raise DocumentValidationError("EPUB resource exceeds safe expansion limit.")
    chunks: list[bytes] = []
    total = 0
    with zf.open(info, "r") as stream:
        while True:
            chunk = stream.read(65536)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise DocumentValidationError("EPUB resource exceeds declared uncompressed size.")
            chunks.append(chunk)
    return b"".join(chunks)


def _check_epub_archive_bounds(zf: zipfile.ZipFile) -> dict[str, zipfile.ZipInfo]:
    infos = zf.infolist()
    if len(infos) == 0:
        raise DocumentValidationError("EPUB archive is empty.")
    if len(infos) > MAX_EPUB_ENTRIES:
        raise DocumentValidationError("EPUB archive exceeds maximum entry limit.")

    total_uncompressed = 0
    by_name: dict[str, zipfile.ZipInfo] = {}
    for info in infos:
        normalized = _validate_zip_entry_name(info.filename)
        if info.is_dir():
            continue
        if info.file_size > MAX_EPUB_ENTRY_BYTES:
            raise DocumentValidationError("EPUB entry exceeds maximum uncompressed size.")
        if (
            info.file_size > 1024 * 1024
            and info.compress_size > 0
            and (info.file_size / info.compress_size) > 100
        ):
            raise DocumentValidationError("EPUB entry failed compression ratio safety check.")
        total_uncompressed += info.file_size
        if total_uncompressed > MAX_EPUB_TOTAL_UNCOMPRESSED_BYTES:
            raise DocumentValidationError("EPUB archive exceeds total uncompressed size limit.")
        by_name[normalized] = info
    return by_name


def _local_tag(tag: str) -> str:
    if "}" in tag:
        return tag.split("}", 1)[1]
    return tag


def _check_epub_drm(zf: zipfile.ZipFile, entries: dict[str, zipfile.ZipInfo]) -> None:
    if "META-INF/rights.xml" in entries:
        raise DocumentValidationError("DRM-protected EPUBs are not supported.")
    if "META-INF/encryption.xml" not in entries:
        return

    raw_enc = _read_zip_member_bounded(zf, "META-INF/encryption.xml", MAX_EPUB_XML_BYTES)
    try:
        enc_root = DefusedET.fromstring(raw_enc)
    except Exception as exc:
        raise DocumentValidationError("Invalid EPUB encryption metadata.") from exc

    for elem in enc_root.iter():
        if _local_tag(elem.tag) == "EncryptionMethod":
            alg = elem.attrib.get("Algorithm", "")
            if alg not in FONT_OBFUSCATION_ALGORITHMS:
                raise DocumentValidationError("DRM-protected EPUBs are not supported.")


def _parse_opf_and_validate(
    zf: zipfile.ZipFile,
    entries: dict[str, zipfile.ZipInfo],
) -> tuple[str, Any]:
    if "META-INF/container.xml" not in entries:
        raise DocumentValidationError("EPUB archive is missing META-INF/container.xml.")

    container_bytes = _read_zip_member_bounded(zf, "META-INF/container.xml", MAX_EPUB_XML_BYTES)
    try:
        container_root = DefusedET.fromstring(container_bytes)
    except Exception as exc:
        raise DocumentValidationError("Invalid EPUB container.xml.") from exc

    opf_path: str | None = None
    for elem in container_root.iter():
        if _local_tag(elem.tag) == "rootfile":
            full_path = elem.attrib.get("full-path", "").strip()
            if full_path:
                opf_path = _resolve_epub_href("", full_path)
                break

    if opf_path is None or opf_path not in entries:
        raise DocumentValidationError("EPUB package OPF document is missing.")

    opf_bytes = _read_zip_member_bounded(zf, opf_path, MAX_EPUB_XML_BYTES)
    try:
        opf_root = DefusedET.fromstring(opf_bytes)
    except Exception as exc:
        raise DocumentValidationError("Invalid EPUB OPF package document.") from exc

    # Reject fixed-layout EPUBs
    for elem in opf_root.iter():
        tag = _local_tag(elem.tag)
        if tag == "meta":
            prop = elem.attrib.get("property", "").strip().lower()
            name_attr = elem.attrib.get("name", "").strip().lower()
            content_attr = elem.attrib.get("content", "").strip().lower()
            text_val = (elem.text or "").strip().lower()
            if prop == "rendition:layout" and text_val == "pre-paginated":
                raise DocumentValidationError("Fixed-layout EPUBs are not supported.")
            if name_attr == "fixed-layout" and content_attr == "true":
                raise DocumentValidationError("Fixed-layout EPUBs are not supported.")
        elif tag == "itemref":
            props = elem.attrib.get("properties", "").split()
            if "rendition:layout-pre-paginated" in props:
                raise DocumentValidationError("Fixed-layout EPUBs are not supported.")

    return opf_path, opf_root


def validate_document_file(file_path: Path, book_format: str) -> None:
    """Validate format integrity, encryption/DRM, and Phase 1 support rules."""
    fmt = book_format.upper()
    if fmt == "PDF":
        try:
            reader = PdfReader(str(file_path), strict=False)
            if reader.is_encrypted:
                raise DocumentValidationError("Password-protected PDFs are not supported.")
            if len(reader.pages) < 1:
                raise DocumentValidationError("PDF contains no readable pages.")
            doc = pdfium.PdfDocument(str(file_path))
            try:
                if len(doc) < 1:
                    raise DocumentValidationError("PDF contains no readable pages.")
            finally:
                doc.close()
        except DocumentValidationError:
            raise
        except (PdfReadError, pdfium.PdfiumError, OSError, ValueError) as exc:
            raise DocumentValidationError("Invalid or corrupt PDF file.") from exc
        return

    if fmt == "EPUB":
        try:
            with zipfile.ZipFile(file_path, "r") as zf:
                entries = _check_epub_archive_bounds(zf)
                _check_epub_drm(zf, entries)
                opf_path, opf_root = _parse_opf_and_validate(zf, entries)
                opf_dir = posixpath.dirname(opf_path)

                manifest: dict[str, str] = {}
                spine_refs: list[str] = []
                for elem in opf_root.iter():
                    tag = _local_tag(elem.tag)
                    if tag == "item":
                        item_id = elem.attrib.get("id", "").strip()
                        href = elem.attrib.get("href", "").strip()
                        if item_id and href:
                            manifest[item_id] = _resolve_epub_href(opf_dir, href)
                    elif tag == "itemref":
                        idref = elem.attrib.get("idref", "").strip()
                        if idref:
                            spine_refs.append(idref)

                if not spine_refs:
                    raise DocumentValidationError("EPUB has no readable spine documents.")
                for idref in spine_refs:
                    resolved = manifest.get(idref)
                    if resolved is None or resolved not in entries:
                        raise DocumentValidationError("EPUB spine references a missing document.")
        except DocumentValidationError:
            raise
        except (zipfile.BadZipFile, OSError, ValueError) as exc:
            raise DocumentValidationError("Invalid or corrupt EPUB archive.") from exc
        return

    raise DocumentValidationError(f"Unsupported format: {book_format}")


def _extract_pdf_outline(reader: PdfReader) -> list[dict[str, Any]] | None:
    def _walk(items: list[Any], prefix: str) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        idx = 0
        for entry in items:
            if isinstance(entry, list):
                if result:
                    result[-1]["children"] = _walk(entry, f"{result[-1]['id']}-")
                continue
            title = _clean_text(getattr(entry, "title", None))
            if not title:
                continue
            page_num: int | None = None
            try:
                page_num = reader.get_destination_page_number(entry)
            except Exception:
                page_num = None
            result.append(
                {
                    "id": f"{prefix}{idx}",
                    "title": title,
                    "page_index": page_num,
                    "children": [],
                }
            )
            idx += 1
        return result

    raw_outline = getattr(reader, "outline", None)
    if not raw_outline:
        return None
    parsed = _walk(list(raw_outline), "toc-")
    return parsed or None


def _extract_pdf_document(file_path: Path) -> ExtractedDocument:
    extracted = ExtractedDocument()
    reader = PdfReader(str(file_path), strict=False)
    if reader.is_encrypted:
        raise DocumentValidationError("Password-protected PDFs are not supported.")

    page_count = len(reader.pages)
    if page_count < 1:
        raise DocumentValidationError("PDF contains no readable pages.")
    extracted.page_count = page_count

    meta = reader.metadata
    if meta is not None:
        raw_title = _clean_text(meta.get("/Title"))
        if raw_title and raw_title.lower() != "untitled":
            extracted.title = raw_title
        raw_author = _clean_text(meta.get("/Author"))
        if raw_author and raw_author.lower() != "anonymous":
            extracted.author = raw_author
        raw_subject = _clean_text(meta.get("/Subject"))
        if raw_subject and raw_subject.lower() != "unspecified":
            extracted.description = raw_subject

    try:
        extracted.table_of_contents = _extract_pdf_outline(reader)
    except Exception as exc:
        logger.warning("pdf_outline_extraction_failed", error_type=type(exc).__name__)
        extracted.warnings.append("Table of contents could not be extracted.")

    try:
        doc = pdfium.PdfDocument(str(file_path))
        try:
            page0 = doc[0]
            try:
                bitmap = page0.render(scale=1.5)
                pil_img = bitmap.to_pil()
                cover_webp, thumb_webp = _encode_cover_and_thumbnail(pil_img)
                extracted.cover_webp = cover_webp
                extracted.thumbnail_webp = thumb_webp
            finally:
                page0.close()
        finally:
            doc.close()
    except Exception as exc:
        logger.warning("pdf_cover_render_failed", error_type=type(exc).__name__)
        extracted.warnings.append("Cover thumbnail could not be rendered.")

    for idx, page in enumerate(reader.pages):
        try:
            raw_text = page.extract_text() or ""
        except Exception as exc:
            logger.warning("pdf_page_text_failed", page=idx, error_type=type(exc).__name__)
            continue
        cleaned = _normalize_extracted_text(raw_text)
        if cleaned:
            extracted.text_chunks.append(
                ExtractedTextChunk(position=idx, source_reference=None, content=cleaned)
            )

    if not extracted.text_chunks:
        extracted.warnings.append(
            "No searchable text found in document; text search is unavailable."
        )

    return extracted


def _parse_nav_list(ol_elem: Any, base_dir: str, nav_path: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for child in ol_elem:
        if _local_tag(child.tag) != "li":
            continue
        title: str | None = None
        href: str | None = None
        children: list[dict[str, Any]] = []
        for sub in child:
            sub_tag = _local_tag(sub.tag)
            if sub_tag in {"a", "span"} and title is None:
                title = _clean_text("".join(sub.itertext()))
                raw_href = _sanitize_pg_text(sub.attrib.get("href", "")).strip()
                if raw_href:
                    _, _, raw_frag = raw_href.partition("#")
                    frag = raw_frag.strip()
                    if raw_href.startswith("#"):
                        href = f"{nav_path}#{frag}" if frag else nav_path
                    else:
                        try:
                            resolved_path = _resolve_epub_href(base_dir, raw_href)
                            href = f"{resolved_path}#{frag}" if frag else resolved_path
                        except DocumentValidationError:
                            href = None
            elif sub_tag == "ol":
                children = _parse_nav_list(sub, base_dir, nav_path)
        if title:
            items.append({"title": title, "href": href, "children": children})
    return items


def _extract_epub_nav_outline(
    zf: zipfile.ZipFile,
    entries: dict[str, zipfile.ZipInfo],
    nav_path: str,
) -> list[dict[str, Any]] | None:
    if nav_path not in entries:
        return None
    nav_bytes = _read_zip_member_bounded(zf, nav_path, MAX_EPUB_XML_BYTES)
    nav_root = DefusedET.fromstring(nav_bytes)
    nav_dir = posixpath.dirname(nav_path)

    for elem in nav_root.iter():
        if _local_tag(elem.tag) == "nav":
            nav_type = ""
            for attr_name, attr_val in elem.attrib.items():
                if attr_name == "type" or attr_name.endswith("}type"):
                    nav_type = attr_val
                    break
            if "toc" in nav_type.split():
                for child in elem:
                    if _local_tag(child.tag) == "ol":
                        parsed = _parse_nav_list(child, nav_dir, nav_path)
                        return parsed or None
    return None


def _extract_epub_text(xhtml_bytes: bytes) -> str:
    soup = BeautifulSoup(xhtml_bytes, "html.parser")
    for tag in soup(["script", "style", "noscript", "iframe", "object", "embed"]):
        tag.decompose()
    text = soup.get_text(separator=" ")
    return _normalize_extracted_text(text)


def _extract_epub_document(file_path: Path) -> ExtractedDocument:
    extracted = ExtractedDocument(page_count=None)
    with zipfile.ZipFile(file_path, "r") as zf:
        entries = _check_epub_archive_bounds(zf)
        _check_epub_drm(zf, entries)
        opf_path, opf_root = _parse_opf_and_validate(zf, entries)
        opf_dir = posixpath.dirname(opf_path)

        manifest_href: dict[str, str] = {}
        manifest_media: dict[str, str] = {}
        nav_path: str | None = None
        cover_item_id: str | None = None
        cover_href_from_props: str | None = None
        spine_refs: list[str] = []

        for elem in opf_root.iter():
            tag = _local_tag(elem.tag)
            if tag == "title" and extracted.title is None:
                extracted.title = _clean_text(elem.text)
            elif tag == "creator" and extracted.author is None:
                extracted.author = _clean_text(elem.text)
            elif tag == "description" and extracted.description is None:
                extracted.description = _clean_text(elem.text)
            elif tag == "meta":
                if elem.attrib.get("name", "").strip().lower() == "cover":
                    cover_item_id = elem.attrib.get("content", "").strip() or cover_item_id
            elif tag == "item":
                item_id = elem.attrib.get("id", "").strip()
                href = elem.attrib.get("href", "").strip()
                media_type = elem.attrib.get("media-type", "").strip().lower()
                props = set(elem.attrib.get("properties", "").split())
                if item_id and href:
                    resolved = _resolve_epub_href(opf_dir, href)
                    manifest_href[item_id] = resolved
                    manifest_media[item_id] = media_type
                    if "nav" in props and nav_path is None:
                        nav_path = resolved
                    if "cover-image" in props and cover_href_from_props is None:
                        cover_href_from_props = resolved
            elif tag == "itemref":
                idref = elem.attrib.get("idref", "").strip()
                if idref:
                    spine_refs.append(idref)

        if not spine_refs:
            raise DocumentValidationError("EPUB has no readable spine documents.")

        if nav_path is not None:
            try:
                extracted.table_of_contents = _extract_epub_nav_outline(zf, entries, nav_path)
            except Exception as exc:
                logger.warning("epub_outline_extraction_failed", error_type=type(exc).__name__)
                extracted.warnings.append("Table of contents could not be extracted.")

        cover_path = cover_href_from_props or (
            manifest_href.get(cover_item_id) if cover_item_id else None
        )
        if cover_path and cover_path in entries:
            try:
                cover_bytes = _read_zip_member_bounded(zf, cover_path, MAX_EPUB_COVER_BYTES)
                extracted.cover_webp, extracted.thumbnail_webp = process_uploaded_cover_bytes(
                    cover_bytes
                )
            except Exception as exc:
                logger.warning("epub_cover_extraction_failed", error_type=type(exc).__name__)
                extracted.warnings.append("Embedded cover image could not be processed.")

        for pos, idref in enumerate(spine_refs):
            doc_path = manifest_href.get(idref)
            if doc_path is None or doc_path not in entries:
                raise DocumentValidationError("EPUB spine references a missing document.")
            media_type = manifest_media.get(idref, "")
            if media_type and "html" not in media_type and "xml" not in media_type:
                continue
            doc_bytes = _read_zip_member_bounded(zf, doc_path, MAX_EPUB_TEXT_DOC_BYTES)
            cleaned = _extract_epub_text(doc_bytes)
            if cleaned:
                extracted.text_chunks.append(
                    ExtractedTextChunk(
                        position=pos,
                        source_reference=doc_path,
                        content=cleaned,
                    )
                )

    if not extracted.text_chunks:
        extracted.warnings.append(
            "No searchable text found in document; text search is unavailable."
        )
    return extracted


def extract_document(file_path: Path, book_format: str) -> ExtractedDocument:
    """Validate and extract metadata, outline, cover, and text from a PDF or EPUB."""
    fmt = book_format.upper()
    if fmt == "PDF":
        try:
            return _extract_pdf_document(file_path)
        except DocumentValidationError:
            raise
        except (PdfReadError, pdfium.PdfiumError, OSError, ValueError) as exc:
            raise DocumentValidationError("Invalid or corrupt PDF file.") from exc
    if fmt == "EPUB":
        try:
            return _extract_epub_document(file_path)
        except DocumentValidationError:
            raise
        except (zipfile.BadZipFile, OSError, ValueError) as exc:
            raise DocumentValidationError("Invalid or corrupt EPUB archive.") from exc
    raise DocumentValidationError(f"Unsupported format: {book_format}")
