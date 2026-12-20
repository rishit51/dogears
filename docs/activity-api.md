# Dogear Optional Reading Activity & History API Contract (M10)

Status: **Implemented in backend** (`app/api/v1/activity.py`, `app/api/v1/me.py`, `app/schemas/activity.py`, `app/services/activity.py`, `app/models/reading.py`).
All routes sit under `/api/v1`, require an authenticated session cookie, require `X-CSRF-Token` on unsafe methods (`POST`, `PUT`, `PATCH`, `DELETE`), return `Cache-Control: private, no-store`, and omit reading locations, device descriptions, and book content from logs.

---

## Privacy & Opt-In Model

- Account preference lives on `users.analytics_enabled` (read via `GET /api/v1/me`, updated via `PATCH /api/v1/me`).
- Only one summary row per reading session is persisted (`reading_sessions`: `book_id`, optional `device`, `started_at`, `ended_at`, `last_heartbeat_at`, `start_position`, `end_position`, cumulative `active_duration_seconds`). **No per-page histories, heartbeat logs, or active intervals are stored.**
- Concurrent/overlapping sessions (for example across multiple tabs or devices) are accepted independently.
- Disabling analytics (`analytics_enabled = false`) stops tracking immediately:
  - `PATCH /api/v1/me` with `{"analytics_enabled": false}` closes any currently open `reading_sessions` for that account at their `last_heartbeat_at` while retaining recorded history until explicitly deleted.
  - `POST /api/v1/books/{id}/activity` and `PUT /api/v1/books/{id}/activity/{session_id}` return `409 Conflict` with `error.code = "analytics_disabled"` without creating or advancing any session.
  - Progress sync (`GET/PUT /api/v1/books/{id}/progress`, `/complete`, `/unread`, `/reset`) continues working independently regardless of `analytics_enabled`.

---

## Endpoints

### 1. Start Session — `POST /api/v1/books/{book_id}/activity`

Starts an opt-in reading session for an owned readable book (`READY` or `READY_WITH_WARNINGS`; missing, foreign, or trashed books return `404`; unready books return `409 book_not_ready`).

**Request body (`extra="forbid"`):**
```json
{
  "start_position": {
    "kind": "pdf",
    "page_index": 0,
    "offset_ratio": 0.0
  },
  "device": "Desktop Firefox"
}
```
- `start_position` (required): canonical `ReadingPosition` matching book format (`kind: "pdf"` with `page_index >= 0`, `< page_count`, `offset_ratio: 0..1`, or `kind: "epub"` with non-blank `spine_ref` and `anchor`). Format mismatch or out-of-range PDF page returns `422 invalid_position`.
- `device` (optional `string | null`, max 255 chars; whitespace trimmed and blank normalized to `null`).

**Response `201 Created` (`ActivitySessionItem`):**
```json
{
  "id": "c7a645a0-...",
  "book_id": "550e8400-...",
  "device": "Desktop Firefox",
  "started_at": "2026-12-19T18:00:00Z",
  "ended_at": null,
  "last_heartbeat_at": "2026-12-19T18:00:00Z",
  "start_position": { "kind": "pdf", "page_index": 0, "offset_ratio": 0.0 },
  "end_position": null,
  "active_duration_seconds": 0,
  "closed": false
}
```

### 2. Heartbeat / Exit Close — `PUT /api/v1/books/{book_id}/activity/{session_id}`

Intended for periodic heartbeats (~30 seconds while visible and active, pausing on hide or 5 minutes of inactivity and resuming on interaction) and final exit flush (`closed: true`).

**Request body (`extra="forbid"`):**
```json
{
  "active_duration_seconds": 30,
  "end_position": {
    "kind": "pdf",
    "page_index": 2,
    "offset_ratio": 0.35
  },
  "closed": false
}
```
- `active_duration_seconds` (`integer >= 0`, required): client's cumulative observed active duration in seconds for this session.
- `end_position` (`ReadingPosition | null`, optional): latest or final canonical reading location (`422 invalid_position` if wrong format or page out of range).
- `closed` (`boolean`, default `false`): set `true` when closing the reader/exiting.

**Server invariants (`200 OK` returning `ActivitySessionItem`):**
1. **Cumulative idempotency & monotonicity**: `active_duration_seconds = min(max(stored, reported), floor((now - started_at).total_seconds()))`. Re-sending the same cumulative value on network retry or sending a smaller out-of-order value never decreases or inflates credited duration.
2. **Elapsed cap**: Credited `active_duration_seconds` can never exceed actual elapsed seconds since `started_at`.
3. **Serialized locking**: Concurrent heartbeats or close requests for the same `session_id` acquire a `SELECT ... FOR UPDATE` row lock.
4. **Never reopen closed sessions**: Once `ended_at` is set (`closed: true`, `PATCH /me` opt-out, or abandon recovery), any further `PUT /activity/{session_id}` returns `409 Conflict`:
   ```json
   {
     "error": {
       "code": "activity_session_closed",
       "message": "Closed reading session cannot be modified or reopened.",
       "request_id": "...",
       "session": { "...": "canonical ActivitySessionItem" }
     }
   }
   ```
   Frontend callers must treat `409 activity_session_closed` by starting a fresh session (`POST /activity`) only if analytics is enabled and reading resumes.

### 3. Delete Account Activity History — `DELETE /api/v1/me/history`

- Deletes all rows in `reading_sessions` associated with books owned by the signed-in account (regardless of folder or trash status).
- Never deletes or modifies other accounts' sessions, `reading_progress`, `highlights`, `bookmarks`, or library items.
- Returns `204 No Content`.

---

## Abandoned Session Recovery

- Configurable threshold `ACTIVITY_ABANDON_SECONDS` (default `900` seconds / 15 minutes, minimum `60` seconds; strictly greater than the 5-minute inactivity pause window so pause/resume works within a session).
- At backend startup (`lifespan` via `recover_abandoned_reading_sessions`), and lazily if a stale heartbeat arrives on an unclosed session older than `activity_abandon_seconds`, the backend closes abandoned open sessions setting `ended_at = last_heartbeat_at` (`ended_at IS NULL AND last_heartbeat_at <= now - interval`), bounding credited time strictly to the last observed heartbeat.
