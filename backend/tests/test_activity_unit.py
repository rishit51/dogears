"""Unit tests for M10 reading activity schemas and abandonment settings."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.core.config import Settings
from app.schemas.activity import StartActivityRequest, UpdateActivityRequest


def test_activity_schemas_validate_positions_device_and_duration() -> None:
    """Validate StartActivityRequest, UpdateActivityRequest, and blank device handling."""
    start_pdf = StartActivityRequest.model_validate(
        {
            "start_position": {"kind": "pdf", "page_index": 2, "offset_ratio": 0.4},
            "device": "  Laptop Chrome  ",
        }
    )
    assert start_pdf.device == "Laptop Chrome"
    assert start_pdf.start_position.kind == "pdf"

    blank_dev = StartActivityRequest.model_validate(
        {
            "start_position": {"kind": "epub", "spine_ref": "ch1.xhtml", "anchor": "#p1"},
            "device": "   ",
        }
    )
    assert blank_dev.device is None

    upd = UpdateActivityRequest.model_validate(
        {
            "active_duration_seconds": 30,
            "end_position": {"kind": "pdf", "page_index": 3, "offset_ratio": 0.1},
            "closed": True,
        }
    )
    assert upd.active_duration_seconds == 30
    assert upd.closed is True

    for bad_start in (
        {"start_position": {"kind": "pdf", "page_index": -1, "offset_ratio": 0.0}},
        {"start_position": {"kind": "pdf", "page_index": 0, "offset_ratio": 0.0}, "extra": 1},
    ):
        with pytest.raises(ValidationError):
            StartActivityRequest.model_validate(bad_start)

    for bad_upd in (
        {"active_duration_seconds": -1},
        {"active_duration_seconds": True},
        {"active_duration_seconds": 10, "extra": 1},
    ):
        with pytest.raises(ValidationError):
            UpdateActivityRequest.model_validate(bad_upd)


def test_activity_abandon_seconds_config_validation(
    make_settings: Callable[..., Settings],
    tmp_path: Path,
) -> None:
    """Enforce minimum abandon threshold >= 60s."""
    default_settings = make_settings(storage_root=tmp_path)
    assert default_settings.activity_abandon_seconds == 900

    with pytest.raises(ValidationError):
        make_settings(storage_root=tmp_path, activity_abandon_seconds=30)
