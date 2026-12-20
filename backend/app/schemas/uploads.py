"""Upload, duplicate confirmation, and processing retry schemas."""

from __future__ import annotations

import uuid

from pydantic import BaseModel


class UploadAcceptedResponse(BaseModel):
    """Response returned with HTTP 202 when an upload or retry is accepted."""

    book_id: uuid.UUID
    processing_status: str
