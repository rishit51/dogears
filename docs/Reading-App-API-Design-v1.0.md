# Dogear HTTP API · working draft

Proposed integration contract, pending implementation tests. The technical design governs product behavior. Paths below are relative to /api/v1. Internal probes use /health/live and /health/ready outside this prefix.

## Common rules

Use JSON with snake_case fields, UUID strings and UTC ISO 8601 timestamps. Lists return {items, next_cursor} with an opaque cursor, a default limit of 30 and maximum 100. Use stable ordering with an ID tie breaker. Creation returns 201, updates return 200 and deletion returns 204 unless specified below.

Resolve all resources through the session owner, including both sides of moves, nested IDs, staged bytes, ranges and assets. Return 404 for missing or foreign resources. Never accept an owner from input. Set Cache-Control to private, no-store for private responses. Keep queries and document details out of logs.

Errors return {error: {code, message, request_id}}. Use 400 for malformed input, 401 for absent or expired sessions, 403 for CSRF, 409 for state conflicts, 413 for size, 415 for unsupported formats, 422 for validation, 429 with Retry-After for throttling and 503 for unavailable dependencies.

## Identity

- GET /auth/csrf returns {token} bound to a browser cookie. Require X-CSRF-Token and same-origin validation for unsafe requests including login. Refresh the token after authentication changes.
- POST /auth/login takes {email, password}, sets an HttpOnly SameSite=Lax session cookie and returns the account. Use Secure over HTTPS. Store only a token hash. Enforce idle and absolute expiry on each request.
- POST /auth/logout and POST /auth/logout-all return 204. GET /sessions lists device and expiry metadata with a current flag. DELETE /sessions/{id} revokes immediately.
- GET /me returns {id, email, display_name, analytics_enabled}. PATCH /me changes analytics_enabled. POST /me/password requires current_password and new_password. Provisioning, administrator reset and account deletion are CLI operations.

## Library

- GET /books accepts folder_id, q and trashed. Omit folder_id for all folders or use root for the top level. Search title, author and filename. GET /books/{id} includes processing status, available tools, current and furthest progress. PATCH accepts title, author and description. PUT /books/{id}/cover accepts multipart artwork.
- Home requests GET /books?sort=last_read&limit=1. Filter to owned, non-trashed READY or READY_WITH_WARNINGS books with non-null last_read_at before pagination. Order by last_read_at descending, then ID descending. Return the standard list envelope, empty when no reading position exists. Omitted parent_id on GET /folders lists root folders only.
- GET /folders lists children by parent_id. POST /folders accepts {name, parent_id}. PATCH /folders/{id} renames. DELETE promotes contents including trashed books with collision suffixes. POST /moves accepts {book_ids, folder_ids, destination_id} with null for root. Reject cycles and conflicts atomically.
- DELETE /books/{id} moves to trash. POST /books/{id}/restore restores within 30 days. Hide trashed content from normal endpoints.
- POST /uploads accepts multipart file and optional folder_id. Limit to 125 MB and one transfer per user. Client abort cancels transfer. Return 202 with {book_id, processing_status} once durable. For duplicates return 409 duplicate with existing_book_id, upload_id and expires_at. Staging expires after 15 minutes. POST /uploads/{id}/confirm consumes the stage once and creates an independent copy. DELETE /uploads/{id} cancels. Reject replay without creating another book.
- POST /books/{id}/retry returns 202. GET /books/{id}/content supports PDF 200, 206 and 416 with byte range headers. GET /books/{id}/manifest lists opaque EPUB resource IDs. GET /books/{id}/resources/{resource_id} resolves only authorized manifest entries. Serve sanitized, script-free content. GET /books/{id}/outline and GET /books/{id}/cover load independently.
- POST /books/{id}/search accepts {q, cursor, limit} and returns source-ordered candidates with position, source_reference and snippet. Resolve exact occurrences in the reader.

## Reading and annotations

Under /books/{id} use these routes.

- GET /progress returns version 0 before first save. PUT /progress accepts {expected_version, current_position, current_progress}. Use a unique insert for version 0 and conditional updates thereafter. Atomically increment version and retain the maximum percentage. POST /progress/complete, /progress/unread and /progress/reset require expected_version. Reset retains the version sequence, history and annotations, clears completion and sets last_read_at to null. Return the canonical state on success and include current state on 409 stale_progress. Never automatically retry stale writes.
- PDF positions use a zero-based page and normalized vertical offset. EPUB positions use a spine reference and structural anchor. Validate reflow and cross-device restoration before freezing the anchor encoding.
- GET and POST /highlights and /bookmarks list and create entries. PATCH and DELETE individual entries by ID. Highlight input includes anchor, selected_text, color and nullable comment. Reject overlap with 409 and the existing highlight ID. Bookmark input includes position and optional name. Enforce uniqueness after canonicalization. Support highlight filtering by color and text.
- POST /activity starts an opt-in session. PUT /activity/{session_id} accepts cumulative active_duration_seconds, end_position and closed. Preserve monotonic duration, cap credited time by elapsed time and never reopen closed sessions. DELETE /me/history at the API root removes only the account's activity history. Progress works independently.

## Reader integration details

Authenticated PDF content supports a single byte range. A partial response includes Content-Range with the inclusive start, end and full length. A 416 response includes the full length as bytes */length. The reader requests bytes 0–65535 initially. GET /books/{id}/outline returns {items} with nested children and zero-based page_index or an EPUB resource_id and optional fragment.

GET /books/{id}/manifest returns book_id, title, author, reading_direction, spine, resources and toc. Each spine entry carries position, manifest_id, resource_id, href, source_reference, media_type, linear and properties. Fetch the returned same-origin href with session cookies. Resource IDs are opaque and book-specific. Use source_reference as the stable spine_ref in progress. Keep the chapter isolated from application markup and enforce the content restrictions when embedding it.

PUT /progress accepts optional furthest_progress (0–100), the maximum committed percentage since the last acknowledged save. Exclude slider previews. The server retains the maximum of the stored value, this field and current_progress until a versioned reset.

Progress writes use current_position with kind pdf, zero-based page_index and offset_ratio in [0,1], or kind epub, spine_ref and a structural anchor string. A reset returns null current_position. A stale write returns HTTP 409 with error.code set to stale_progress and the server state in error.current.
