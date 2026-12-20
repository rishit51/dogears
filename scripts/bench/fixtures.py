"""Deterministic synthetic large PDF (~124 MiB) and long EPUB (40-chapter) fixture builders."""

from __future__ import annotations

import io
import zipfile
from pathlib import Path

from pypdf import PdfReader, PdfWriter
from pypdf.generic import DecodedStreamObject, NameObject


def build_large_pdf(
    output_path: Path,
    *,
    template_pdf: Path,
    target_bytes: int = 124 * 1024 * 1024,
) -> int:
    """Create a valid searchable multi-page PDF sized just below the 125 MiB cap."""
    reader = PdfReader(str(template_pdf))
    writer = PdfWriter()
    for _ in range(4):
        for page in reader.pages:
            writer.add_page(page)

    buf = io.BytesIO()
    writer.write(buf)
    base_size = buf.tell()

    pad_needed = max(1024, target_bytes - base_size - 4096)
    padding_stream = DecodedStreamObject()
    padding_stream.set_data(b"%" + b" " * (pad_needed - 1))
    writer._root_object[NameObject("/DogearBenchPad")] = writer._add_object(padding_stream)

    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("wb") as fh:
        writer.write(fh)
    return output_path.stat().st_size


def build_long_epub(
    output_path: Path,
    *,
    chapters: int = 40,
    paragraphs_per_chapter: int = 35,
) -> int:
    """Create a valid 40-chapter reflowable EPUB (~1,400 paragraphs) with TOC and CSS."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_items = [
        '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
        '<item id="css" href="styles.css" media-type="text/css"/>',
    ]
    spine_refs: list[str] = []
    toc_links: list[str] = []

    for ch in range(1, chapters + 1):
        cid = f"ch{ch:02d}"
        manifest_items.append(
            f'<item id="{cid}" href="{cid}.xhtml" media-type="application/xhtml+xml"/>'
        )
        spine_refs.append(f'<itemref idref="{cid}"/>')
        toc_links.append(f'<li><a href="{cid}.xhtml">Chapter {ch}: Beacon Watch</a></li>')

    opf = (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">'
        '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
        '<dc:identifier id="uid">dogear-bench-long-epub</dc:identifier>'
        "<dc:title>Chronicles of the Meridian Light (Bench Edition)</dc:title>"
        "<dc:creator>Dogear Synthetic Generator</dc:creator>"
        "<dc:language>en</dc:language>"
        "</metadata>"
        "<manifest>"
        + "".join(manifest_items)
        + "</manifest>"
        "<spine>"
        + "".join(spine_refs)
        + "</spine></package>"
    )
    nav = (
        "<html xmlns='http://www.w3.org/1999/xhtml' xmlns:epub='http://www.idpf.org/2007/ops'>"
        "<body><nav epub:type='toc'><ol>"
        + "".join(toc_links)
        + "</ol></nav></body></html>"
    )

    with zipfile.ZipFile(output_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("mimetype", "application/epub+zip")
        zf.writestr(
            "META-INF/container.xml",
            '<?xml version="1.0" encoding="utf-8"?>'
            '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
            '<rootfiles><rootfile full-path="OEBPS/content.opf" '
            'media-type="application/oebps-package+xml"/></rootfiles></container>',
        )
        zf.writestr("OEBPS/content.opf", opf)
        zf.writestr("OEBPS/nav.xhtml", nav)
        zf.writestr(
            "OEBPS/styles.css",
            "body { font-family: serif; line-height: 1.6; } h1 { font-size: 1.4em; }",
        )
        for ch in range(1, chapters + 1):
            cid = f"ch{ch:02d}"
            paragraphs = []
            for p_idx in range(1, paragraphs_per_chapter + 1):
                paragraphs.append(
                    f'<p id="{cid}_p{p_idx}">In chapter {ch}, paragraph {p_idx}, '
                    "the lighthouse keeper recorded a steady meridian signal along "
                    "the northern reef while wind and mist drifted past the glass lantern.</p>"
                )
            body = (
                "<html xmlns='http://www.w3.org/1999/xhtml'>"
                "<head><link rel='stylesheet' type='text/css' href='styles.css'/></head>"
                f"<body><h1 id='{cid}_title'>Chapter {ch}</h1>{''.join(paragraphs)}</body></html>"
            )
            zf.writestr(f"OEBPS/{cid}.xhtml", body)

    return output_path.stat().st_size
