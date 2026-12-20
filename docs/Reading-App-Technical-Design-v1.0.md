# Self-hosted reading app · Technical design

**Phase 1 · Version 1.0 · 19 December 2026**  
Architecture and logical database design · No implementation or benchmark results

This document consolidates the design agreed after the Phase 1 requirements and UX specifications, both v1.0. Those documents remain the references for product scope and screen behavior. Where they differ, apply the decisions below.

## 1. Decisions that supersede earlier drafts

| Topic | Phase 1 decision |
|---|---|
| Reading progress | Every committed navigation counts, including jumps. Slider previews have no effect. Completion remains manual. |
| Reading time | Estimate active seconds per session. Concurrent sessions may double-count time. Store neither active intervals nor heartbeat history. |
| Processing | Keep the latest status and error on the book. Use logs for previous attempts. No job table or separate worker. |
| Contents | Store the nested outline in JSONB on the book. Keep searchable text separately. |
| Preferences | Persist appearance and last highlight color locally across browser restarts, scoped by account. Sync the analytics preference through the account. |
| Annotations | Prevent overlapping highlights and offer to edit the existing one. Allow one bookmark per PDF page or canonical EPUB location. |

## 2. Architecture

One self-hosted installation serves multiple private libraries. Docker Compose runs the application and PostgreSQL with ParadeDB. Use persistent storage and one file backend per installation, local by default or S3-compatible.

```mermaid
flowchart TD
    A["React and TypeScript in browser"] -->|"HTTPS"| B["Reverse proxy"]
    B --> C["Vite-built static assets"]
    B --> D["FastAPI modular monolith"]
    subgraph App["Application process"]
        D --> E["FastAPI BackgroundTasks"]
    end
    D --> F[("PostgreSQL and ParadeDB")]
    E --> F
    D --> G["Private storage adapter"]
    E --> G
    G --> H["Local filesystem or S3-compatible storage"]
```

The browser application owns authentication screens, library controls, synchronization and the reader workspace. An independent reader engine exposes navigation, location changes, selection and annotation rendering. PDF and EPUB adapters translate those operations into format-specific behavior. PDF defaults to continuous scrolling and EPUB to horizontal pagination.

### Backend responsibilities

| Module | Owns |
|---|---|
| Identity | Accounts, credentials, login sessions, revocation and analytics preference |
| Library | Books, folders, upload coordination, duplicate checks, access and delivery, trash and restoration |
| Document Processing | Validation, extraction, derived assets, processing status and retry |
| Search | Indexing extracted locations and returning ordered matches and snippets |
| Reading | Current location, progress, conflict handling and optional activity tracking |
| Annotations | Highlights, comments, bookmarks and annotation search |

Modules call each other directly. The owning module controls changes to its business data. Shared database reads can join across modules, for example to display progress on book cards. SQLAlchemy handles persistence and Alembic handles schema changes.

## 3. Main workflows

### Upload and recovery

1. Accept a single browser upload per user, up to 125 MB. Different users can upload concurrently. Support progress and cancellation. Stage the bytes privately and calculate SHA-256.
2. Validate integrity and format. Accept unencrypted PDFs and DRM-free reflowable EPUBs. Reject unsupported files with a reason. Bound archive expansion.
3. Check the checksum within the owner's library. Offer Open existing, Upload anyway or Cancel. An override creates a new book with independent bytes and reading data.
4. Persist the original and a PENDING book before acknowledging acceptance. Schedule background processing, limited to one processing task per application process. PostgreSQL and file storage commit independently. Recovery must handle incomplete writes and abandoned staging files.
5. Set PROCESSING. Extract metadata, outline, cover, thumbnail and searchable text. Preserve user overrides. Fall back to filename and placeholder artwork. Replace extracted rows transactionally after successful extraction so retries avoid duplicate or partial results.
6. Allow opening only in READY or READY_WITH_WARNINGS. Missing optional data or unavailable search can produce warnings. Unreadable documents become FAILED. Manual retry clears the previous error and returns to PENDING. Requeue PENDING and interrupted PROCESSING books at startup.

Original bytes stay unchanged. Derive keys under `users/{user_uuid}/books/{book_uuid}/` with original.pdf or original.epub, cover.webp and thumbnail.webp. Moves and renames change database records only.

### Opening and searching

Fetch book details, authorized content and saved position concurrently. Load annotations and contents independently so a failed bookmark request does not block reading. Start activity tracking only if enabled. FastAPI authorizes every request, including PDF byte ranges and EPUB resources. Disable embedded scripts and automatic loading of external resources.

Library search covers title, author and original filename. Within an open book, ParadeDB finds matching pages or spine documents. The reader resolves individual occurrences for next and previous navigation. If resolution fails, show the location without highlighting an unrelated phrase. Image-only PDFs remain readable with text tools disabled where unavailable. OCR is outside Phase 1.

### Cross-device reading

Save changed positions over HTTP every five seconds and attempt a final save on hide or exit. A write succeeds only if its expected version matches the stored version. Advance the version atomically with the update. Show a successful sync only after acknowledgment.

A laptop holds page 40 at version 7. A phone saves page 65 at version 8. On return, the laptop detects the newer state. **Resume** adopts page 65 and version 8. **Stay here** keeps page 40 locally and suppresses idle writes. On the next intentional reading movement, ask whether to make this location shared. If accepted, recheck the version before writing. If it changed again, present the conflict again.

The reader and Continue Reading use the latest synchronized location. Library cards show the highest percentage reached since the last reset. A jump to 95% followed by a return to 40% leaves the card at 95% and the resume point at 40%. Reset preserves annotations and session history. Marking unread clears completion. Retain history until deleted.

### Optional activity tracking

Open a session on book open, send heartbeats every 30 seconds and close on exit. Pause on hide or after five minutes of inactivity. Resume on interaction. Estimate active duration from observed activity and use the last heartbeat to limit time credited after an abrupt disconnect. Disabling analytics leaves progress sync working. Exclude page visits, per-page durations and session-level highlight tracking.

## 4. Consolidated entity relationships

```mermaid
erDiagram
    USERS ||--o{ AUTH_SESSIONS : has
    USERS ||--o{ FOLDERS : owns
    USERS ||--o{ BOOKS : owns
    FOLDERS o|--o{ FOLDERS : contains
    FOLDERS o|--o{ BOOKS : contains
    BOOKS ||--o{ DOCUMENT_TEXT : indexes
    BOOKS ||--o| READING_PROGRESS : tracks
    BOOKS ||--o{ READING_SESSIONS : records
    BOOKS ||--o{ HIGHLIGHTS : contains
    BOOKS ||--o{ BOOKMARKS : contains
```

Book ownership determines access to all five dependent tables. A book can have no progress row until first opened. Folder membership is optional. Every book and folder belongs to exactly one user.

## 5. Logical data dictionary

All fields are required unless marked with a question mark. PK means primary key, FK means foreign key and UK means unique key. All timestamps use TIMESTAMPTZ. Grouped fields share a type. Defaults appear beside the field.

### 5.1 users

| Fields | Type | Rule |
|---|---|---|
| id | UUID | PK |
| email | VARCHAR(320) | Normalized, UK |
| hashed_password | TEXT | Password hash |
| display_name | VARCHAR(100) | Display label |
| is_active, analytics_enabled | BOOLEAN | Default true |
| is_superuser, is_verified | BOOLEAN | Default false |
| created_at, updated_at | Timestamp | Account lifecycle |

### 5.2 auth_sessions

| Fields | Type | Rule |
|---|---|---|
| id | UUID | PK |
| user_id | UUID | FK to users |
| token_hash | TEXT | UK |
| user_agent? | TEXT | Device description |
| created_at, last_active_at, expires_at | Timestamp | Login, activity and absolute expiry |

FastAPI Users with cookie transport and database sessions. Expire after 30 idle days or 90 days absolute, whichever comes first. List active sessions and delete rows on logout or revocation. Logout everywhere removes all sessions for the account. Token hashing may require adapting the session strategy.

### 5.3 folders

| Fields | Type | Rule |
|---|---|---|
| id | UUID | PK |
| user_id | UUID | FK to users |
| parent_id? | UUID | Same-owner parent, null at root |
| name | VARCHAR(255) | Nonblank and unique among siblings ignoring case |
| created_at, updated_at | Timestamp | Folder lifecycle |

Use an adjacency list. Moving a subtree changes one parent reference. Validate moves transactionally to prevent self-parenting and descendant cycles. On deletion, promote children and books, including trashed books, to the parent in one transaction. Resolve sibling collisions by appending the next available suffix such as (1). A restored book follows its surviving folder assignment.

### 5.4 books

| Fields | Type | Rule |
|---|---|---|
| id | UUID | PK |
| user_id | UUID | FK to users |
| folder_id? | UUID | Same-owner folder, null at root |
| title, original_filename | TEXT | Editable title and preserved filename |
| author?, description? | TEXT | Editable metadata |
| format | VARCHAR(10) | PDF or EPUB |
| page_count? | INTEGER | Physical PDF pages only |
| table_of_contents? | JSONB | Nested outline |
| file_size_bytes | BIGINT | Original size |
| checksum | CHAR(64) | SHA-256 hexadecimal, duplicates allowed |
| has_cover, search_available | BOOLEAN | Default false |
| processing_status | VARCHAR(30) | One of the five states in section 3 |
| processing_error? | TEXT | Latest sanitized warning or failure |
| metadata_overrides | JSONB | Default empty object, preserve edited fields on retry |
| created_at, updated_at, deleted_at? | Timestamp | Upload, update and trash time |

Trash is independent of processing. Hide trashed books from normal access and retain dependent records for 30 days. Restoration clears deleted_at. Permanent deletion cascades to all five dependent tables. The application also removes stored assets. Account deletion removes sessions, books, folders and associated files.

### 5.5 document_text

| Fields | Type | Rule |
|---|---|---|
| id | BIGINT identity | PK |
| book_id | UUID | FK to books |
| position | INTEGER | Zero-based source order, unique per book |
| source_reference? | TEXT | EPUB resource identifier |
| content | TEXT | Extracted plain text |

Use one row per indexed PDF page or EPUB spine document. A spine document can contain part or all of a chapter. Preserve source numbering when some pages have no text.

### 5.6 reading_progress

| Fields | Type | Rule |
|---|---|---|
| book_id | UUID | PK and FK to books |
| current_position | JSONB | PDF page and relative offset or EPUB structural anchor |
| current_progress, furthest_progress | NUMERIC(5,2) | Both 0–100, furthest defaults to 0 |
| is_completed | BOOLEAN | Default false |
| completed_at? | Timestamp | Present exactly when completed |
| version | BIGINT | Positive, starts at 1 |
| last_read_at, updated_at | Timestamp | Reading activity and record modification |

For each committed position, keep the greater of previous furthest and current progress. Reset is an explicit exception. Keep reset version-checked so stale tabs cannot undo it. Derive EPUB percentages independently of viewport pagination.

### 5.7 reading_sessions

| Fields | Type | Rule |
|---|---|---|
| id | UUID | PK |
| book_id | UUID | FK to books |
| device? | VARCHAR(255) | Device description |
| started_at, ended_at?, last_heartbeat_at | Timestamp | Session lifecycle |
| start_position, end_position? | JSONB | Starting and latest or final locations |
| active_duration_seconds | INTEGER | Nonnegative estimate, default 0 |

### 5.8 highlights

| Fields | Type | Rule |
|---|---|---|
| id | UUID | PK |
| book_id | UUID | FK to books |
| selected_text | TEXT | Nonempty passage |
| anchor | JSONB | Format-specific range and surrounding context |
| color | VARCHAR(20) | One of five supported colors |
| comment? | TEXT | One editable plain-text comment |
| created_at, updated_at | Timestamp | Creation and last edit |

Store normalized rectangles per PDF page or structural start and end anchors for EPUB. Include prefix and suffix context. Validate overlaps in the application. Support cross-page selection, recoloring, text and comment search, color filters and creation-date sorting. Deleting a highlight removes its comment.

### 5.9 bookmarks

| Fields | Type | Rule |
|---|---|---|
| id | UUID | PK |
| book_id | UUID | FK to books |
| name? | VARCHAR(255) | Optional label |
| position | JSONB | Canonical location |
| created_at, updated_at | Timestamp | Creation and last edit |

Normalize before enforcing uniqueness. A PDF bookmark stores only the page, omitting scroll offset. An EPUB bookmark uses a stable structural location. Names and layout details do not participate in identity.

## 6. Keys and query indexes

Primary keys are indexed. The following additional indexes support the expected queries. Use B-tree unless indicated otherwise.

| Table | Additional indexes and purpose |
|---|---|
| users | Unique email for sign-in |
| auth_sessions | Unique token_hash for authentication and user_id for session management |
| folders | Unique (user_id, id) for same-owner references. Unique (user_id, parent_id, lower(name)) treating null parents as equal for root and sibling uniqueness |
| books | (user_id, folder_id) for listing, (user_id, checksum) for duplicate warnings, (user_id, created_at) for recent uploads. Partial deleted_at index for trashed rows |
| document_text | Unique (book_id, position). Proposed ParadeDB BM25 index on content and book_id with id as key |
| reading_progress | Primary key alone initially. Join to owned books for Continue Reading |
| reading_sessions | (book_id, started_at) for history. Partial last_heartbeat_at index for open sessions |
| highlights | (book_id, created_at) for notebook listing |
| bookmarks | (book_id, created_at) for listing and unique (book_id, position) for duplicate prevention |

Both folders (user_id, parent_id) and books (user_id, folder_id) reference folders (user_id, id). These composite references prevent cross-account folder assignments. Authorize every request through the signed-in owner, including search, annotations and range reads.

## 7. Operations and validation

Provision accounts, reset passwords and delete accounts through the CLI. Allow in-app password changes. Apply a 15-character minimum, login throttling, secure HTTP-only cookies and CSRF protection. Keep storage private. Exclude third-party analytics and external telemetry.

Use structured JSON logs through structlog and Docker stdout. Record request IDs, timings, processing state changes, failed logins and sanitized errors. Exclude document text, annotations, credentials and raw search terms. Separate liveness from database and storage readiness. Provide Docker health checks and internal Prometheus-compatible metrics for API, upload, search and processing performance. Back up and restore the database and private files together.

### Targets awaiting measurement

| Measure | Target |
|---|---|
| Host and workload | 2 CPU cores, 2 GB RAM, 10 concurrent readers, 1,000 books per user |
| Processed book first page | Under 2 seconds |
| Preloaded adjacent page | Under 100 ms |
| Library API and in-book search p95 | Under 200 ms and 300 ms respectively |
| Changed progress sync | Within 5 seconds under normal connectivity |

Test cold and warm opens during ingestion with a 125 MB PDF and a long EPUB. Record device, network, storage and cache state. Validate PDF range delivery, EPUB resource isolation, anchors after reflow and zoom, repeated search terms, interrupted ingestion, stale tabs, trash restoration, ownership isolation and clean-host restore. Include a jump to 95% and return to 40% in progress tests. Accept overlapping session estimates in analytics tests.

**Next design step** — Define API contracts from the agreed workflows. Renderer selection, canonical EPUB anchors, search configuration, session strategy integration and measured performance remain unverified. Implementation, AI features, offline reading, dedicated workers and library-wide content search are outside this document.
