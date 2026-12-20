# Self-hosted reading app · Phase 1
**Requirements baseline v1.0 · 19 December 2026**

A reader can upload a PDF or EPUB, organize it privately, search and annotate it, and continue on another device without losing their place. The host can deploy, diagnose, back up and restore the service.

## 1. Library and storage

- Each account has a private library. Show Continue Reading and progress on book cards. Search library metadata by title, author and filename. Search content within one open book.
- Support root-level books, nested virtual folders, rename, move, drag-and-drop, bulk moves and uploads into a chosen folder. One folder per book. Prevent cycles and duplicate sibling names. Deleting a folder promotes its contents to its parent.
- Configure one backend per installation, local filesystem by default or S3-compatible storage. Use stable keys under `users/{user_uuid}/books/{book_uuid}/` for original files, covers and thumbnails. Store original filenames and folder membership in PostgreSQL. Preserve original bytes and reading data across moves and renames.
- Keep independent user copies. Allow trash restoration for 30 days before permanent cleanup. Defer quotas and automated migration.

## 2. Upload and processing

1. Accept one browser upload at a time per user, up to 125 MB. Users can upload concurrently. Show progress and allow cancellation.
2. Validate format and integrity. Accept unencrypted PDFs and DRM-free reflowable EPUBs. Reject corrupt, password-protected, DRM-protected and unsupported fixed-layout files with a reason.
3. Compare SHA-256 checksums within the user's library. Offer Open existing, Upload anyway or Cancel. An override creates an independent copy.
4. Persist the original and processing state. Use FastAPI BackgroundTasks with one processing job per application process at a time initially. Extract metadata, cover, thumbnail, structure and searchable text. Fall back to filename and placeholder cover. Allow title, author, description and cover edits.
5. Enable reading after processing reaches Ready or Ready with warnings. Missing optional metadata, outline or search indexing can produce a warning. Block unreadable files. Allow manual retries and recover interrupted jobs at startup. Prevent duplicate index entries and preserve user edits on retry.

## 3. Search and delivery

FastAPI authorizes each resource request and streams content. Support PDF byte ranges. Prototype EPUB resource delivery. Store extracted text by PDF page or EPUB spine document. Use ParadeDB to identify matching locations in the current book. Return ordered locations and snippets. The reader resolves and highlights individual matches and supports next and previous navigation.

Image-only PDFs remain readable. Disable text-dependent tools where text is unavailable. Skip OCR. Test repeated terms, hyphenation and whitespace differences. If exact resolution fails, show the source location without highlighting an unrelated passage.

## 4. Reader experience

- Independent reader module with format adapters. Expose navigation, selections, location changes and annotation rendering. The application handles authentication, persistence and sync.
- Provide a quiet reading canvas, auto-hiding controls, fullscreen, keyboard navigation, tap zones, swipes, pinch zoom and subtle sliding transitions.
- Default PDFs to continuous vertical scrolling and EPUBs to horizontal pagination. Allow mode switching and two-page spreads on tablets and desktops. PDF supports custom zoom, fit width and fit page. EPUB supports font, size, spacing, margins and alignment.
- Offer Light, Paper, Sepia, Dark and OLED themes. Keep appearance and last highlight color browser-local.
- Provide interactive contents where available, chapter navigation, direct page jumps, internal links, external links in a new tab and back/forward history. Show percentage, page and chapter where available. EPUB page numbers follow the current layout.
- Dragging the slider shows a textual destination preview. Jump on release. Previewing must preserve saved progress.

## 5. Reading state and conflicts

- Maintain current location, furthest reading progress and version per user and book. Library cards display furthest progress. The reader displays current position. Continue Reading and fresh opens use the latest synchronized location.
- Save changed positions every five seconds and attempt a final save on exit or hide. Use HTTP and version-checked writes. Prevent stale updates from silently replacing newer state.
- When a returning tab detects newer progress, offer Resume or Stay here. Resume adopts the saved position. Stay here keeps the local view and protects the remote position from idle saves.
- Explicit jumps alone do not advance furthest progress. Use page-relative PDF positions and structural EPUB anchors. Completion is manual. Support marking unread and resetting progress while preserving annotations. Retain history until deleted.

## 6. Highlights and bookmarks

- Select text across pages, copy it, choose among five highlight colors and attach one editable plain-text comment. Autosave and synchronize. Allow recoloring and deletion with the comment.
- Preserve selected text and context with PDF geometry or EPUB ranges. Restore annotations after zoom, reflow, rotation and device changes.
- Provide Highlights and Bookmarks tabs in a book-specific panel. Jump to source, filter highlights by color and search annotations. Support creation-date sorting. Document-order sorting is optional.
- Bookmark the current location, prevent duplicates and allow optional names. Bookmarks have no comments.

## 7. Reading sessions

Record book, device, start and end times, start and end positions and estimated active duration. Begin on open and close on exit. Send heartbeats every 30 seconds. Pause when hidden or after five minutes of inactivity. Resume on interaction. Count overlapping active intervals once in aggregate reading time.

Users may disable analytics while retaining progress sync. Retain history until deleted. Exclude individual page visits, per-page durations and session-level highlight tracking.

## 8. Deployment and privacy

- Modular monolith with React, TypeScript, Vite, FastAPI, SQLAlchemy, Alembic and PostgreSQL with ParadeDB. Use Docker Compose, persistent volumes and CI-compatible builds. Provide database and file backup and restore scripts.
- FastAPI Users with cookie transport and database sessions. CLI-only account creation, password reset and account deletion with associated data cleanup. In-app password changes, login throttling and 15-character minimum passwords.
- Support active-session listing, remote revocation and logout everywhere. Expire sessions after 30 idle days or 90 days absolute. Use HTTPS through a reverse proxy for network deployments, secure HTTP-only cookies and CSRF protection.
- Enforce ownership for every resource. Keep storage private. Disable embedded scripts and automatic external resource loading. Bound archive expansion. Exclude public sharing, third-party analytics and external telemetry.

## 9. Observability

- Emit structured JSON to Docker-managed stdout with configurable levels, request IDs, durations, background job lifecycle, processing failures, failed logins and slow-query timings. Redact sensitive fields. Exclude document text, annotations, credentials and raw search terms.
- Separate liveness and readiness. Check database and configured storage connectivity for readiness. Configure Docker health checks.
- Expose internal Prometheus-compatible metrics for API latency, throughput, error rate, processing duration and failures, upload duration and size, and search latency. Measure frontend rendering during tests. Use structlog, request middleware and prometheus-client. Monitoring services are optional.

## 10. Initial targets awaiting measurement

| Measure | Target |
|---|---|
| First page of a processed book | Under 2 seconds |
| Preloaded adjacent page | Under 100 ms |
| Library API p95 | Under 200 ms |
| In-book search p95 | Under 300 ms |
| Changed progress sync | Within 5 seconds under normal connectivity |
| Workload | 10 concurrent readers, 1,000 books per user |
| Host baseline | 2 CPU cores, 2 GB RAM |

Record network, device, cache state, storage provider and test documents. Include a 125 MB PDF and a long EPUB. Measure cold and warm opens separately under concurrent ingestion.

## 11. Proposed release acceptance tests

| ID | Pass condition |
|---|---|
| A1 | Two users upload simultaneously. Each can access only their own books, including range requests and search results. |
| A2 | Cancel an upload, override a duplicate warning and restart during indexing. Recovery produces one complete index per accepted copy. |
| A3 | Move a book between nested folders. Verify its storage key, annotations and resume point survive. Restore it from trash. |
| A4 | Search repeated phrases in both formats. Navigate individual matches and measure bytes transferred before opening the first result. |
| A5 | Resume on a phone, then revisit a stale laptop tab. Verify both conflict choices and confirm an idle save cannot roll progress back. |
| A6 | Restore a cross-page highlight and comment after changing EPUB font size and PDF zoom. Jump to a bookmark on another device. |
| A7 | Read a scanned PDF, hide the tab and return. Verify text tools are unavailable and hidden time is excluded. |
| A8 | Revoke a login, verify access stops, then restore a backup on a clean host and verify files and reading state. |
| A9 | Interrupt storage connectivity. Verify readiness reports failure and logs correlate requests without revealing reading content. |

## 12. Open details and later releases

- Confirm overlap handling and whether browser preferences survive restarts. Define the first write after Stay here and the reading activity threshold after a jump.
- Prototype PDF.js and EPUB renderer candidates, delivery, stable anchors and layout-independent progress. Detailed UI layouts remain open.
- Defer offline reading, AI ingestion and embeddings, library-wide content search, analytics dashboards, global notebook, exports, tags, dictionary, text-to-speech, reading-time estimates and external metadata lookup.
- Defer OAuth, two-factor authentication, antivirus integration, application-level file encryption, distributed tracing, Grafana dashboards and dedicated job workers.
