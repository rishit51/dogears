"""Identity, session, and account Pydantic schemas."""

from __future__ import annotations

import uuid
from datetime import datetime

from pydantic import BaseModel, ConfigDict, EmailStr, Field


class CsrfTokenResponse(BaseModel):
    """Response payload for GET /api/v1/auth/csrf."""

    token: str


class LoginRequest(BaseModel):
    """JSON body for POST /api/v1/auth/login."""

    model_config = ConfigDict(extra="forbid")

    email: EmailStr
    password: str = Field(min_length=1, max_length=512)


class UserRead(BaseModel):
    """Account representation returned by login and /me endpoints."""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    email: EmailStr
    display_name: str
    analytics_enabled: bool


class UpdateMeRequest(BaseModel):
    """JSON body for PATCH /api/v1/me."""

    model_config = ConfigDict(extra="forbid")

    analytics_enabled: bool


class ChangePasswordRequest(BaseModel):
    """JSON body for POST /api/v1/me/password."""

    model_config = ConfigDict(extra="forbid")

    current_password: str = Field(min_length=1, max_length=512)
    new_password: str = Field(min_length=15, max_length=512)


class SessionRead(BaseModel):
    """Active login session metadata returned by GET /api/v1/sessions."""

    id: uuid.UUID
    user_agent: str | None
    created_at: datetime
    last_active_at: datetime
    expires_at: datetime
    idle_expires_at: datetime
    current: bool


class SessionListResponse(BaseModel):
    """Cursor-paginated list of active login sessions."""

    items: list[SessionRead]
    next_cursor: str | None = None
