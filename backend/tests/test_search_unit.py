"""Unit tests for M9 search schemas, extraction normalization, and cursors."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.core.errors import AppError
from app.schemas.search import SearchBookRequest, normalize_search_query
from app.services.documents import _extract_epub_text, _normalize_extracted_text
from app.services.search import _decode_search_cursor, _encode_search_cursor


def test_search_request_validation_and_normalization() -> None:
    """Validate search query whitespace/soft-hyphen cleanup, limit bounds, and cursor binding."""
    req = SearchBookRequest(q="  \u00adlighthouse \n\t keeper  ", limit=25)
    assert req.q == "lighthouse keeper"
    assert req.limit == 25

    assert normalize_search_query("self-\u00adhosted") == "self-hosted"

    for bad_payload in (
        {"q": ""},
        {"q": "   \t\n  "},
        {"q": "valid", "limit": 0},
        {"q": "valid", "limit": 101},
        {"q": "valid", "limit": True},
        {"q": "valid", "extra": "nope"},
    ):
        with pytest.raises(ValidationError):
            SearchBookRequest.model_validate(bad_payload)

    encoded = _encode_search_cursor(3, 42, "lighthouse keeper", b"test-key")
    assert _decode_search_cursor(encoded, "lighthouse keeper", b"test-key") == (3, 42)

    with pytest.raises(AppError):
        _decode_search_cursor("4" + encoded[1:], "lighthouse keeper", b"test-key")

    with pytest.raises(AppError) as mismatch_exc:
        _decode_search_cursor(encoded, "other query", b"test-key")
    assert mismatch_exc.value.status_code == 400
    assert mismatch_exc.value.code == "invalid_cursor"

    with pytest.raises(AppError) as corrupt_exc:
        _decode_search_cursor("not-valid-base64!!!", "lighthouse keeper", b"test-key")
    assert corrupt_exc.value.code == "invalid_cursor"


def test_extraction_normalization_for_whitespace_and_hyphenation() -> None:
    """Normalize wrapped line-break hyphens and soft hyphens while keeping compound hyphens."""
    raw_pdf_text = "An extra-\nordinary self-hosted light\u00adhouse   keeper\n\tread."
    assert (
        _normalize_extracted_text(raw_pdf_text)
        == "An extraordinary self-hosted lighthouse keeper read."
    )

    xhtml = b"""
    <html xmlns="http://www.w3.org/1999/xhtml">
      <body>
        <p>First sig-\nnal&shy;beam on a   well-lit tower.</p>
      </body>
    </html>
    """
    assert _extract_epub_text(xhtml) == "First signalbeam on a well-lit tower."
