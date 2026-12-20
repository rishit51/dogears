# Dogear Annotations & Bookmarks API Contract (M8)

Status: **Implemented in backend** (`app/api/v1/annotations.py`, `app/schemas/annotations.py`, `app/services/annotations.py`).
All routes sit under `/api/v1`, require an authenticated session cookie, require `X-CSRF-Token` on `POST`/`PATCH`/`DELETE`, enforce book ownership (`404` for missing, trashed, or foreign books; `409 book_not_ready` while not `READY` / `READY_WITH_WARNINGS`), and return `Cache-Control: private, no-store`.

---

## 1. Highlight Colors

Exactly five colors are supported (matching `frontend/src/styles/tokens.css` swatches):

`"yellow" | "pink" | "mint" | "lavender" | "orange"`

Any other value returns `422`.

---

## 2. Highlight Anchor Contract (`anchor`)

Highlight anchors use a `kind` discriminator matching the book's format (`"pdf"` for `PDF`, `"epub"` for `EPUB`). Unknown keys are rejected (`extra="forbid"`). Mismatched `kind` returns `422 invalid_anchor`.

### 2.1 PDF Highlight Anchor (`kind: "pdf"`)

Supports single-page and cross-page selections using normalized unrotated `[0.0, 1.0]` page-space rectangles (`0.0` top-left origin, resilient across PDF zoom and viewport resize):

```json
{
  "kind": "pdf",
  "start_page_index": 2,
  "end_page_index": 3,
  "rects": [
    {
      "page_index": 2,
      "x": 0.1425,
      "y": 0.81,
      "width": 0.715,
      "height": 0.022
    },
    {
      "page_index": 3,
      "x": 0.1425,
      "y": 0.11,
      "width": 0.42,
      "height": 0.022
    }
  ],
  "start_offset": 1840,
  "end_offset": 92,
  "prefix_context": "preceding words ",
  "suffix_context": " following words"
}
```

Field rules:
- `start_page_index`: integer `>= 0`, `<= end_page_index`. When `book.page_count` is known, both must be `< book.page_count`.
- `end_page_index`: integer `>= start_page_index`.
- `rects`: non-empty list (`1..2000`) of normalized boxes `{page_index, x, y, width, height}`:
  - `0 <= x <= 1`, `0 <= y <= 1`, `0 < width <= 1`, `0 < height <= 1`, `x + width <= 1.0`, `y + height <= 1.0` (backend rounds floats to 6 decimal places and clamps sub-pixel overshoot `<= 1e-3`).
  - Every `rect.page_index` must lie in `[start_page_index, end_page_index]`, and at least one rect must exist on `start_page_index` and on `end_page_index`.
- `start_offset`, `end_offset`: optional `int | null` character offsets within `start_page_index` and `end_page_index` text respectively. Must be supplied together or both omitted/null. When on the same page (`start_page_index == end_page_index`), `end_offset > start_offset`.
- `prefix_context`, `suffix_context`: optional strings (`max_length=256`, default `""`).

### 2.2 EPUB Highlight Anchor (`kind: "epub"`)

Supports single-spine and cross-spine selections with viewport/reflow-independent structural anchors and text-content character offsets:

```json
{
  "kind": "epub",
  "start_spine_ref": "8f2a9c01d3b4e5f6a7b8c9d0e1f2a3b4",
  "end_spine_ref": "8f2a9c01d3b4e5f6a7b8c9d0e1f2a3b4",
  "start_anchor": "v1:8f2a9c01d3b4e5f6a7b8c9d0e1f2a3b4:#p50:1240:0.412500",
  "end_anchor": "v1:8f2a9c01d3b4e5f6a7b8c9d0e1f2a3b4:#p51:1388:0.461800",
  "start_offset": 1240,
  "end_offset": 1388,
  "prefix_context": "Before the light ",
  "suffix_context": " across the bay."
}
```

Field rules:
- `start_spine_ref`, `end_spine_ref`: non-blank strings (`1..1024`). Clients may pass either manifest `resource_id` (as emitted by `EpubReaderAdapter`) or manifest `source_reference` (archive path). Backend validates every ref against `document_text` (with automatic authorized `GET /manifest` OPF fallback when `document_text` is empty or incomplete), rejects unknown refs or out-of-order spine spans with `422 invalid_anchor`, and canonicalizes stored `start_spine_ref` / `end_spine_ref` (and `v1:<id>` segments) to canonical `source_reference`.
- `start_anchor`, `end_anchor`: non-blank structural anchor strings (`1..2048`). When formatted as `v1:<resourceId>:<#elementId|@path>:<textOffset>:<textRatio>` (matching `serializeEpubAnchor` in `frontend/src/features/reader/epubSanitizer.ts`), backend validates that `<resourceId>` resolves to the same spine item as its `start_spine_ref`/`end_spine_ref` (else `422 invalid_anchor`) and canonicalizes `<resourceId>` to `source_reference`, `textOffset` as integer, `textRatio` to 6 decimal places, `#elementId` URI-encoding, and `@path` indices.
- `start_offset`, `end_offset`: required integers `>= 0` in spine-document plain text (`body.textContent` characters). Within the same spine document, `end_offset > start_offset`.
- `prefix_context`, `suffix_context`: optional strings (`max_length=256`, default `""`).

---

## 3. Overlap Prevention & Serialization

- All highlight creates, updates (`PATCH` when modifying `anchor`), and deletes for a `book_id` acquire a PostgreSQL transaction-scoped advisory lock (`pg_advisory_xact_lock`) keyed by `book_id`.
- Simultaneous overlapping `POST /highlights` requests are serialized: strictly one succeeds (`201 Created`) and the competing request returns `409 Conflict`:
  ```json
  {
    "error": {
      "code": "highlight_overlap",
      "message": "Highlight overlaps with an existing highlight.",
      "request_id": "...",
      "existing_highlight_id": "<uuid>"
    }
  }
  ```
- Overlap semantics:
  - **PDF**: Disjoint page ranges never overlap. If both anchors provide `start_offset`/`end_offset`, half-open linear span comparison `(start_page, start_offset) < (end_page, end_offset)` is used (so adjacent highlights `[10, 20)` and `[20, 30)` do not conflict). Otherwise, shared-page normalized rectangle intersection (`overlap_x > 1e-3` and `overlap_y > 1e-3`) and interior middle-page containment are checked.
  - **EPUB**: Resolved to `(spine_position, char_offset)` half-open intervals `[start, end)` so adjacent selections (`a.end_offset == b.start_offset`) do not conflict while any intersecting range rejects with `409 highlight_overlap`.

---

## 4. Bookmark Position & Canonical Uniqueness Contract

### Input (`CreateBookmarkRequest.position`)
- **PDF**: `{"kind": "pdf", "page_index": int}` (if `offset_ratio` in `[0, 1]` is supplied from `ReaderLocation`, backend ignores and strips it during canonicalization).
- **EPUB**: `{"kind": "epub", "spine_ref": str, "anchor": str}` (optional layout metadata fields `page_index`, `page_count`, `spine_index`, if supplied, are ignored and stripped during canonicalization). Clients may pass either manifest `resource_id` or `source_reference` for `spine_ref` (and inside `v1:<resourceId>:...`); unknown or mismatched spine refs return `422 invalid_position` (resolved via `document_text` with authorized manifest OPF fallback). Both aliases canonicalize to `source_reference` cleanly before uniqueness checks.

### Stored Canonical Output (`BookmarkItem.position`)
- **PDF**: `{"kind": "pdf", "page_index": 4}` (page only, no scroll offset)
- **EPUB**: `{"kind": "epub", "spine_ref": "OEBPS/ch1.xhtml", "anchor": "v1:OEBPS/ch1.xhtml:#p50:120:0.400000"}` (`source_reference` alias canonicalized across `spine_ref` and `v1:` prefix)

> **Frontend note**: Because canonical EPUB bookmark `position.spine_ref` and `v1:<spine>` store `source_reference` (while `EpubReaderAdapter` navigates using manifest `resource_id` or `source_reference`), frontend lookup should match `item.source_reference === ref || item.resource_id === ref`.

Duplicate prevention is enforced atomically in PostgreSQL via unique index `uq_bookmarks_book_id_position (book_id, position)` (`INSERT ... ON CONFLICT DO NOTHING`). Creating a bookmark whose canonical position already exists on the book returns `409 Conflict`:
```json
{
  "error": {
    "code": "duplicate_bookmark",
    "message": "A bookmark already exists at this location.",
    "request_id": "...",
    "existing_bookmark_id": "<uuid>"
  }
}
```
Names (`name`, nullable `string` max 255 chars, blanks normalized to `null`) do not participate in identity.

---

## 5. REST Endpoints

### Highlights

- `GET /api/v1/books/{book_id}/highlights`
  - Query params:
    - `color` (optional): `"yellow" | "pink" | "mint" | "lavender" | "orange"`
    - `q` (optional): case-insensitive substring match against both `selected_text` and `comment`
    - `sort`: `"created_desc"` (default, newest first) or `"created_asc"` (oldest first), with `id` tie-breaker
    - `cursor` (optional): opaque pagination cursor (sort-bound; mismatched/invalid cursor returns `400 invalid_cursor`)
    - `limit`: `1..100` (default `30`)
  - Response `200 OK`: `{ "items": HighlightItem[], "next_cursor": string | null }`

- `POST /api/v1/books/{book_id}/highlights`
  - Body: `{ "selected_text": string, "anchor": HighlightAnchor, "color": HighlightColor, "comment"?: string | null }`
  - Response `201 Created`: `HighlightItem` (`id`, `book_id`, `selected_text`, `anchor`, `color`, `comment`, `created_at`, `updated_at`)

- `PATCH /api/v1/books/{book_id}/highlights/{highlight_id}`
  - Body (partial): `{ "color"?: HighlightColor, "comment"?: string | null, "selected_text"?: string, "anchor"?: HighlightAnchor }`
  - Passing `"comment": null` or whitespace deletes the comment while keeping the highlight. Omitting `"comment"` preserves any existing comment. Sending explicit `null` for `color`, `selected_text`, or `anchor` returns `422`. Updating `anchor` re-validates format/bounds and overlap against all other highlights (`409 highlight_overlap` on collision).
  - Response `200 OK`: updated `HighlightItem`

- `DELETE /api/v1/books/{book_id}/highlights/{highlight_id}`
  - Response `204 No Content` (deletes highlight and its comment).

### Bookmarks

- `GET /api/v1/books/{book_id}/bookmarks`
  - Query params: `q` (optional label filter), `sort` (`"created_desc"` | `"created_asc"`, default `"created_desc"`), `cursor`, `limit` (`1..100`, default `30`)
  - Response `200 OK`: `{ "items": BookmarkItem[], "next_cursor": string | null }`

- `POST /api/v1/books/{book_id}/bookmarks`
  - Body: `{ "position": BookmarkPositionInput, "name"?: string | null }`
  - Response `201 Created`: `BookmarkItem` (`id`, `book_id`, `name`, `position`, `created_at`, `updated_at`)

- `PATCH /api/v1/books/{book_id}/bookmarks/{bookmark_id}`
  - Body: `{ "name": string | null }` (null/blank clears label)
  - Response `200 OK`: updated `BookmarkItem`

- `DELETE /api/v1/books/{book_id}/bookmarks/{bookmark_id}`
  - Response `204 No Content`
