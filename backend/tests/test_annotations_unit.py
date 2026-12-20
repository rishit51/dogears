"""Unit tests for M8 highlight/bookmark schemas, canonicalization, and overlap checks."""

from __future__ import annotations

import uuid

import pytest
from pydantic import ValidationError

from app.schemas.annotations import (
    CreateBookmarkRequest,
    CreateHighlightRequest,
    EpubHighlightAnchor,
    PdfHighlightAnchor,
    UpdateHighlightRequest,
    canonicalize_bookmark_position,
    canonicalize_epub_anchor,
)
from app.services.annotations import epub_anchors_overlap, pdf_anchors_overlap
from app.services.reader import derive_epub_resource_id


def test_highlight_schema_validates_colors_and_anchors() -> None:
    """Validate all five colors, PDF/EPUB anchor bounds, and explicit-null rules."""
    for color in ("yellow", "pink", "mint", "lavender", "orange"):
        req = CreateHighlightRequest.model_validate(
            {
                "selected_text": "  The keeper trimmed the wick.  ",
                "color": color,
                "comment": "   ",
                "anchor": {
                    "kind": "pdf",
                    "start_page_index": 0,
                    "end_page_index": 0,
                    "rects": [
                        {
                            "page_index": 0,
                            "x": 0.1,
                            "y": 0.2,
                            "width": 0.9004,
                            "height": 0.05,
                        }
                    ],
                },
            }
        )
        assert req.selected_text == "The keeper trimmed the wick."
        assert req.comment is None
        assert isinstance(req.anchor, PdfHighlightAnchor)
        assert req.anchor.rects[0].width == 0.9

    for bad_payload in (
        {
            "selected_text": "   ",
            "color": "yellow",
            "anchor": {
                "kind": "pdf",
                "start_page_index": 0,
                "end_page_index": 0,
                "rects": [{"page_index": 0, "x": 0.1, "y": 0.2, "width": 0.2, "height": 0.05}],
            },
        },
        {
            "selected_text": "Valid",
            "color": "blue",
            "anchor": {
                "kind": "pdf",
                "start_page_index": 0,
                "end_page_index": 0,
                "rects": [{"page_index": 0, "x": 0.1, "y": 0.2, "width": 0.2, "height": 0.05}],
            },
        },
        {
            "selected_text": "Valid",
            "color": "pink",
            "anchor": {
                "kind": "pdf",
                "start_page_index": 1,
                "end_page_index": 0,
                "rects": [{"page_index": 0, "x": 0.1, "y": 0.2, "width": 0.2, "height": 0.05}],
            },
        },
        {
            "selected_text": "Valid",
            "color": "mint",
            "anchor": {
                "kind": "pdf",
                "start_page_index": 0,
                "end_page_index": 0,
                "start_offset": 5,
                "rects": [{"page_index": 0, "x": 0.1, "y": 0.2, "width": 0.2, "height": 0.05}],
            },
        },
        {
            "selected_text": "Valid",
            "color": "orange",
            "anchor": {
                "kind": "pdf",
                "start_page_index": 0,
                "end_page_index": 0,
                "rects": [{"page_index": 0, "x": 0.8, "y": 0.2, "width": 0.4, "height": 0.05}],
            },
        },
        {
            "selected_text": "Valid",
            "color": "lavender",
            "anchor": {
                "kind": "epub",
                "start_spine_ref": "chapter.xhtml",
                "end_spine_ref": "chapter.xhtml",
                "start_anchor": "v1:res:#p1:10:0.100000",
                "end_anchor": "v1:res:#p1:10:0.100000",
                "start_offset": 20,
                "end_offset": 10,
            },
        },
    ):
        with pytest.raises(ValidationError):
            CreateHighlightRequest.model_validate(bad_payload)

    # PATCH allows explicit null comment to delete comment, but rejects null required fields.
    clear_comment = UpdateHighlightRequest.model_validate({"comment": None})
    assert "comment" in clear_comment.model_fields_set
    assert clear_comment.comment is None

    for bad_patch in ({"color": None}, {"selected_text": None}, {"anchor": None}):
        with pytest.raises(ValidationError):
            UpdateHighlightRequest.model_validate(bad_patch)


def test_bookmark_and_epub_anchor_canonicalization() -> None:
    """Verify PDF offset stripping and EPUB structural anchor/layout normalization."""
    pdf_a = CreateBookmarkRequest.model_validate(
        {"position": {"kind": "pdf", "page_index": 4, "offset_ratio": 0.12}, "name": "  "}
    )
    pdf_b = CreateBookmarkRequest.model_validate(
        {"position": {"kind": "pdf", "page_index": 4, "offset_ratio": 0.89}, "name": "Page 5"}
    )
    assert pdf_a.name is None
    assert canonicalize_bookmark_position(pdf_a.position).model_dump() == {
        "kind": "pdf",
        "page_index": 4,
    }
    assert (
        canonicalize_bookmark_position(pdf_a.position).model_dump()
        == canonicalize_bookmark_position(pdf_b.position).model_dump()
    )

    assert canonicalize_epub_anchor(" v1:res1:@00.02:0120:0.5 ") == "v1:res1:@0.2:120:0.500000"
    assert canonicalize_epub_anchor("v1:res1:#p%201:10:0.25") == "v1:res1:#p%201:10:0.250000"

    epub_a = CreateBookmarkRequest.model_validate(
        {
            "position": {
                "kind": "epub",
                "spine_ref": "res1",
                "anchor": "v1:res1:#sec1:120:0.5",
                "page_index": 1,
                "page_count": 6,
                "spine_index": 0,
            }
        }
    )
    epub_b = CreateBookmarkRequest.model_validate(
        {
            "position": {
                "kind": "epub",
                "spine_ref": "res1",
                "anchor": "v1:res1:#sec1:120:0.500000",
                "page_index": 4,
                "page_count": 14,
                "spine_index": 0,
            }
        }
    )
    assert (
        canonicalize_bookmark_position(epub_a.position).model_dump()
        == canonicalize_bookmark_position(epub_b.position).model_dump()
    )


def test_pdf_and_epub_overlap_detection() -> None:
    """Verify rects, offset, cross-page, and cross-spine overlap semantics cleanly."""
    # Rects-only PDF: touching lines do not overlap; overlapping rects on same page do.
    p1 = PdfHighlightAnchor.model_validate(
        {
            "kind": "pdf",
            "start_page_index": 0,
            "end_page_index": 0,
            "rects": [{"page_index": 0, "x": 0.1, "y": 0.10, "width": 0.5, "height": 0.02}],
        }
    )
    p1_adjacent = PdfHighlightAnchor.model_validate(
        {
            "kind": "pdf",
            "start_page_index": 0,
            "end_page_index": 0,
            "rects": [{"page_index": 0, "x": 0.1, "y": 0.12, "width": 0.5, "height": 0.02}],
        }
    )
    p1_overlap = PdfHighlightAnchor.model_validate(
        {
            "kind": "pdf",
            "start_page_index": 0,
            "end_page_index": 0,
            "rects": [{"page_index": 0, "x": 0.4, "y": 0.11, "width": 0.4, "height": 0.02}],
        }
    )
    assert not pdf_anchors_overlap(p1, p1_adjacent)
    assert pdf_anchors_overlap(p1, p1_overlap)

    # Cross-page PDF [0..2] overlaps a highlight on interior page 1.
    cross = PdfHighlightAnchor.model_validate(
        {
            "kind": "pdf",
            "start_page_index": 0,
            "end_page_index": 2,
            "rects": [
                {"page_index": 0, "x": 0.1, "y": 0.9, "width": 0.8, "height": 0.05},
                {"page_index": 2, "x": 0.1, "y": 0.1, "width": 0.8, "height": 0.05},
            ],
        }
    )
    mid = PdfHighlightAnchor.model_validate(
        {
            "kind": "pdf",
            "start_page_index": 1,
            "end_page_index": 1,
            "rects": [{"page_index": 1, "x": 0.2, "y": 0.4, "width": 0.4, "height": 0.03}],
        }
    )
    assert pdf_anchors_overlap(cross, mid)

    # Offset-based PDF allows half-open adjacent spans [0, 50) and [50, 100).
    off_a = PdfHighlightAnchor.model_validate(
        {
            "kind": "pdf",
            "start_page_index": 0,
            "end_page_index": 0,
            "start_offset": 0,
            "end_offset": 50,
            "rects": [{"page_index": 0, "x": 0.1, "y": 0.1, "width": 0.8, "height": 0.05}],
        }
    )
    off_b = PdfHighlightAnchor.model_validate(
        {
            "kind": "pdf",
            "start_page_index": 0,
            "end_page_index": 0,
            "start_offset": 50,
            "end_offset": 100,
            "rects": [{"page_index": 0, "x": 0.1, "y": 0.1, "width": 0.8, "height": 0.05}],
        }
    )
    assert not pdf_anchors_overlap(off_a, off_b)

    # EPUB: resolves both source_reference and resource_id into same spine timeline.
    book_id = uuid.uuid4()
    res0 = derive_epub_resource_id(book_id, "ch1.xhtml")
    res1 = derive_epub_resource_id(book_id, "ch2.xhtml")
    spine_map = {"ch1.xhtml": 0, res0: 0, "ch2.xhtml": 1, res1: 1}

    e1 = EpubHighlightAnchor.model_validate(
        {
            "kind": "epub",
            "start_spine_ref": res0,
            "end_spine_ref": res0,
            "start_anchor": f"v1:{res0}:#p1:10:0.100000",
            "end_anchor": f"v1:{res0}:#p1:30:0.300000",
            "start_offset": 10,
            "end_offset": 30,
        }
    )
    e2_adjacent = EpubHighlightAnchor.model_validate(
        {
            "kind": "epub",
            "start_spine_ref": "ch1.xhtml",
            "end_spine_ref": "ch1.xhtml",
            "start_anchor": "v1:ch1.xhtml:#p1:30:0.300000",
            "end_anchor": "v1:ch1.xhtml:#p2:60:0.600000",
            "start_offset": 30,
            "end_offset": 60,
        }
    )
    e3_cross = EpubHighlightAnchor.model_validate(
        {
            "kind": "epub",
            "start_spine_ref": res0,
            "end_spine_ref": res1,
            "start_anchor": f"v1:{res0}:#p2:25:0.250000",
            "end_anchor": f"v1:{res1}:#p1:15:0.150000",
            "start_offset": 25,
            "end_offset": 15,
        }
    )
    assert not epub_anchors_overlap(e1, e2_adjacent, spine_map)
    assert epub_anchors_overlap(e1, e3_cross, spine_map)
    assert epub_anchors_overlap(e2_adjacent, e3_cross, spine_map)
