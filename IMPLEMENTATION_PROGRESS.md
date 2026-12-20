# Dogear implementation progress

M7 sync fixes and M8 frontend reviewed. M9 and M10 backend checks passed. Reader UI follow-ups and M11 operations underway.

## 2026-12-19 · M0 and M1

- Scope — Define working HTTP contracts and establish independent frontend and backend builds with persistent Compose services.
- Decisions — Use the HTML guide for UX. The separate UX and API Markdown references were absent. UX10 is unspecified. Duplicate staging expires after 15 minutes. Reset clears last_read_at and increments the existing version.
- Evidence — Docker Compose v2.29.7 is installed. The initial Docker Desktop socket was unavailable. System Python 3.14 is available through uv despite the pyenv shim failing.
- Open checks — Clean startup, persistence, outages, renderer and search probes, and all acceptance tests remain unverified.
- Resume point — Integrate and verify both foundation builds against an isolated Compose project.

## 2026-12-19 · Integration review

- Delivered — Working HTTP draft, PostgreSQL 17 with pg_search 0.28.2, private volumes, live and ready probes, synthetic fixtures and responsive sign-in shell. Authentication awaits M2.
- Decisions — Use USING paradedb instead of the deprecated BM25 index syntax, verified by scripts/search-probe.sql. Leave the database-wide extension installed on downgrade. Disable default access logs to avoid query disclosure. Use the versioned CSRF and login endpoints. Upgrade the Vite and Vitest toolchain after six development dependency advisories.
- Evidence — With Node 22.21.1, ./scripts/verify.sh passed lint, mypy, TypeScript, 14 backend tests, 9 frontend tests and production build. (cd frontend && npm audit) reported zero vulnerabilities after upgrade. ./scripts/smoke.sh passed on Docker Desktop before the frontend tooling upgrade, including migration, search, retained database and file markers across recreation, readiness 503 and liveness 200 during outage, then readiness 200 after recovery. Disposable volumes removed.
- Fixtures — uv run tests/fixtures/generate.py succeeded. pdftotext extracted two chapters from text.pdf and zero words from scan.pdf. unzip -t tests/fixtures/reflow.epub passed.
- Open — Renderer selection and actual anchor restoration need probes. The test client raises an HTTP library deprecation warning. No visual acceptance, account isolation or release checks claimed.
- Resume — Review final foundation changes before M2 account and session integration.

## 2026-12-19 · M1 verified and M2 started

- Reconciled frontend dependency edits on Node 22.21.1. npm audit, npm run lint, npm test, npm run build and docker compose build frontend passed with Vite 8 and Vitest 5. Nginx configuration was also tested separately.
- Both implementers have moved to M2. Next review the actual identity contract and test authentication through the frontend proxy, including two accounts, invalid CSRF and remote revocation. Responsive visual review remains open.

## 2026-12-19 · M2 integration in progress

- Frontend review — npm run lint, npm run typecheck, npm test (17 passed) and npm run build passed with Node 22.21.1. Added CSRF and session refresh after password changes, regression assertions and proxy header replacement.
- Live evidence — Ran scripts/identity_smoke.py against the disposable dogear_m2_review stack with a temporary project-name guard adjustment and randomized emails. CLI provisioning, two users, three sessions, CSRF rejection, account isolation, remote revocation on next request, analytics update, password rotation and logout-all passed through nginx. Removed disposable volumes. Integrated the check into scripts/smoke.sh for future runs.
- Open — Full repeat smoke run, throttling, expiry, CLI lifecycle and browser review. M3 frontend work started independently. History deletion belongs to M10.

## 2026-12-19 · M2 backend review

- Verified — cd backend and run uv run ruff check ., uv run mypy and uv run pytest. All passed with 22 tests and one Starlette TestClient deprecation warning. ./scripts/test-identity.sh passed against a dedicated PostgreSQL 17 container, including CLI creation/reset/deletion, storage cleanup, throttling, idle and absolute expiry, isolation, password rotation and revocation. Three AuthProvider tests passed including intended-path restoration in jsdom.
- Safety — Removed the schema drop from the integration suite. Require an empty dogear_test database and generate a new disposable container on each run. Compose provisions a stable signing secret from .env. Throttling remains process-local.
- Integration — Fixed TypeScript inference in the M3 breadcrumb loop after a failed build. Docker Desktop stopped during the retry and was restarted. M3 backend development started alongside the existing frontend work.
- Final rerun — ./scripts/smoke.sh passed through nginx including identity, migrations, search, persistence, outage and recovery. Disposable volumes removed. Intended-page return verified in component tests only. Real browser review remains open.

## 2026-12-19 · M3 frontend review

- Independently reran npm run lint, npm test (21 passed with mocked requests), and npm run build in frontend with Node 22.21.1.
- Found that folder lists stop at 100 entries, Continue Reading considers only the first book page, and late pagination responses can pollute a changed search. Requested regression coverage and fixes from the frontend implementer before upload work.
- Added sort=last_read to the API draft and coordinated both implementations. Verify against the live backend once available. Browser layout, drag and drop, and M3 storage remain unverified.

## 2026-12-19 · M3 review and M4 frontend

- Verified — Node 22.21.1 npm run lint, npm test (26 passed) and npm run build in frontend. Pagination, late-response guards and last_read sorting changes reviewed. Upload tests use mocked HTTP. Requested strict validation of upload acceptance responses before starting M5 frontend.
- Backend — 25 unit tests passed. ./scripts/test-identity.sh passed both PostgreSQL suites including ownership, collisions, move rollback, trash restoration and cover access. The backend implementer separately reported successful real SeaweedFS read, range, write, delete and outage tests. Added optional compose.s3.yaml and validated its Compose configuration with placeholders. Full S3 deployment remains unverified.
- Integration — Live nginx identity and library proxy tests passed, including child promotion, foreign folder rejection and cycle handling. Added a transaction-scoped per-account lock for structural edits to prevent disjoint moves jointly forming a cycle. Added a concurrent regression test and removed unnecessary writable application ownership in the backend image.
- Open — Real browser layout and drag-and-drop, upload processing, staging expiry, 125 MB transfer and PDF rendering. The backend implementer is working on M4. Continue Reading returns an empty result until M7 supplies progress.
- Final ./scripts/smoke.sh rerun with the folder lock passed. Concurrent opposing moves returned one 200 and one 409. Persistence, outage and recovery passed.

## 2026-12-19 · M4 processing review

- Verified — 33 backend unit tests passed. ./scripts/test-identity.sh passed all three isolated PostgreSQL suites, including staged expiry, retry, extraction, recovery and a newly added restore-after-interruption case. ./scripts/smoke.sh passed via nginx with text and image-only PDFs, EPUB, corrupt files, ownership, duplicate override and replay, plus an exact 125 MiB PDF (202 and ready) and one byte over (413). Rebuilt the boundary fixture with valid PDF comment padding after the first synthetic file failed validation.
- Review fixes — Reject multiple file parts, preserve staged files when metadata reads fail, and keep processing independent of trash visibility so restored books do not remain pending. Smoke run preceded the final trash adjustment, which passed the PostgreSQL regression.
- Open — Live in-flight cancellation and competing transfers, real browser checks and full S3 upload lifecycle. Single-process upload tracking and processing. Backend M5/M6 assigned, starting with PDF delivery.

## 2026-12-19 · M5 PDF reader review

- Delivered — Fixed nginx module worker MIME handling. Reject inconsistent PDF byte ranges and test truncated partial responses. Lazy-load the reader route, reducing the main JavaScript bundle from 774 to 298 kB before compression.
- Evidence — frontend npm run lint, npm test (31 passed), npm run build and npm audit --omit=dev (zero vulnerabilities). ./scripts/smoke.sh passed with the deployed worker served as application/javascript, authorized full and partial reads, invalid and foreign range rejection, outline access, and exactly 65,536 bytes for the first range of a 125 MiB PDF. This measures a single HTTP request, not total first-page transfer.
- Open — PDF links, scroll stability and long-document performance follow-up assigned alongside M6 EPUB. Real canvas, browser worker execution, touch, rotation, fullscreen and first-page measurements remain unverified. The PDF component tests use jsdom with a canvas stub.

## 2026-12-19 · M5/M6 backend review

- Evidence — ./scripts/test-identity.sh passed four isolated PostgreSQL suites including reader resource authorization, content sanitization and ranges. The backend implementer separately verified range streaming with SeaweedFS. Three reader unit tests passed.
- Live checks — Verified manifest and chapter delivery, CSP, no-store, nosniff and denial to another account through nginx. Held open an incomplete upload, verified same-account rejection and a second user's successful upload, disconnected and verified the first account could upload again. Replaced a timing-dependent initial probe with an explicit check for received bytes in the isolated container. Two live runs passed.
- Fix — Treat a disconnected upload as a cancellation (499) instead of logging an unhandled 500. Nine upload/document tests passed including the new regression. Added the reader and progress contracts to the API draft.
- Open — Actual browser EPUB layout, reflow and navigation remain unverified. Each EPUB asset currently downloads the archive to temporary storage. Requested local read optimization and assigned backend M7 progress tracking.
- Final ./scripts/smoke.sh passed after cancellation handling changes, including concurrent uploads, EPUB delivery, PDF ranges, size boundaries, persistence and outage recovery.

## 2026-12-19 · M6 frontend recovery and M7 backend review

- Both Hydrogen runs stopped at provider quota. EPUB adapter, sandboxing, PDF link and sizing changes landed. M8 annotation implementation did not land. No replacement provider used.
- Fixed a failing EPUB test by hiding the decorative theme checkmark from accessible names. Moved shared external-link validation out of the PDF component. Added a PDF last-page bound to progress validation and live two-session tests.
- Evidence — Node 22.21.1 npm run lint, npm test (35 passed), npm run build (large chunk warning). Backend uv run ruff check ., uv run mypy and uv run pytest (39 passed, existing TestClient warning). ./scripts/test-identity.sh passed five suites. ./scripts/smoke.sh passed including invalid PDF page rejection, 95% furthest vs 40% resume, foreign ownership denial and stale save after reset. Local EPUB uses a seekable file and S3 uses buffered range reads.
- Resume — M7 frontend progress sync and conflict choices, then M8 backend and frontend. Actual browser reflow and anchor restoration remain unverified. Keep the requested Hydrogen implementers when quota returns.

## 2026-12-19 · Implementation resumed

- Restarted both existing Hydrogen implementers for M7 frontend and M8 backend. Review pending.

## 2026-12-20 · M8 backend review

- Delivered — Highlight and bookmark routes, migrations, filters, comments, pagination and concurrent duplicate prevention. See docs/annotations-api.md.
- Verified — Backend uv run ruff check ., uv run mypy and uv run pytest passed with 42 tests and one existing deprecation warning. ./scripts/test-identity.sh passed all six PostgreSQL suites including simultaneous overlapping highlights and duplicate bookmarks.
- Open — Requested canonical EPUB bookmark handling across resource IDs and source references and manifest-based overlap checks when extracted text is missing. Backend M9 follows these fixes. Frontend annotation integration and real reader rendering remain open.
- Live ./scripts/smoke.sh passed through nginx including two-session annotation access, foreign-user denial, PDF overlap and duplicate rejection, comment removal and preservation through reset, move, trash and restore.

## 2026-12-20 · M7 frontend review

- Reran frontend npm run lint, npm test (40 passed) and npm run build on Node 22.21.1. These results precede the requested fixes for idle-tab return and movements within one save interval.
- Added optional furthest_progress to versioned PUT and documented it. Backend stores the maximum committed percentage independently of the resume position. Added PostgreSQL coverage for 95% then 40% within one save and a subsequent lower peak. Corrected a syntax error in an in-progress annotation test. All six suites passed via ./scripts/test-identity.sh.
- Open — Frontend implementer to complete and test both sync fixes before M8 UI. Live browser reflow, cross-device and exit-save behavior remain unverified.

## 2026-12-20 · M8 backend fixes and M9 search review

- Verified EPUB bookmark alias normalization, manifest fallback and unknown reference rejection in the annotation suite. In-book search returns ordered ParadeDB candidates. Previously processed documents need a processing retry for updated hyphen normalization.
- Review fix — Replaced query-bearing search cursors with signed position and row identifiers scoped to the account, book and normalized query. Added tampering and cross-book regression checks. Updated docs/search-api.md.
- Evidence — 44 backend unit tests passed with one Starlette deprecation warning. ./scripts/test-identity.sh passed all seven PostgreSQL suites before and after the cursor fix. Targeted Ruff and mypy passed.
- Open — Frontend occurrence navigation, visual checks and latency measurements. M10 backend assigned to the existing Hydrogen implementer.

## 2026-12-20 · M7–M8 frontend and M10 backend review

- Frontend — Return-to-tab and peak tracking tests passed. Fixed EPUB bookmark matching across resource ID and archive path aliases. Node 22.21.1 npm run lint, npm test (45 passed) and npm run build passed with a lazy chunk size advisory. jsdom tests do not validate real browser geometry. Interactive EPUB selection currently stays within one spine item.
- Backend — 46 unit tests passed before the opt-out fix. Rechecked analytics eligibility under a shared database lock for session creation and heartbeat writes. Added a regression for stale authentication after opt-out. Targeted Ruff and mypy and ./scripts/test-identity.sh (eight PostgreSQL suites) passed after the change.
- Open — Frontend implementer assigned annotation pagination beyond 100 items and M9/M10 UI. Backend implementer assigned M11 operations. Live browser selection, reflow and timing remain unverified.

## 2026-12-20 · M8 pagination, M9 and M10 frontend review

- Confirmed annotation pagination and filter tests, search occurrence handling and activity UI. Fixed a timer that failed to rearm on EPUB iframe-only movements and keyed the reader by book to isolate session state on direct navigation.
- Verification — frontend on Node 22.21.1 npm run lint, npm run typecheck, npm test (51 passed including a new second inactivity pause regression) and npm run build passed. Lazy reader bundle size advisory remains.
- Open — Frontend M12 browser checks assigned against disposable local data. jsdom and mocked requests alone do not establish release readiness. Backend M11 review pending.

## 2026-12-20 · M11 host review

- Replaced the HTTPS proxy command with deploy/Caddyfile, routing API calls directly to FastAPI, hiding the frontend host port and blocking public metrics. ./scripts/test-https.sh passed using a disposable local CA, verified HTTPS, HSTS, Secure cookies, same-origin login routing and metrics isolation. No public ACME issuance attempted.
- Switched access logging and metric labels to route templates and a fixed unmatched label. Suppressed HTTP client URL logs. Backend uv run pytest passed 50 tests including the new privacy regression.
- The implementer reported direct-mode restores to local storage and SeaweedFS. Review found preflight, snapshot consistency and file permission concerns. Requested hardening and disposable Compose restore verification before signing off M11.

## 2026-12-20 · M11 follow-up review

- Hydrogen reported local Compose backup/restore on disposable source and target stacks, tamper rejection for a PDF, database dump and manifest, plus restored isolation, notes, progress, bookmarks, checksums and search.
- Reviewer fixes — Explicit direct pg_restore database selection, private URL transfer to the pgpass helper, fail if Compose state inspection fails, and keep the backend stopped after interrupted restore. Documented recovery procedure.
- Verification — bash -n passed on scripts/ops/*.sh. Direct-mode disposable PostgreSQL 17 restore via containerized database tools recovered a changed marker from 7 to 42 with an empty local storage set. This check exercised database selection, not the host libpq authentication path. M12 performance checks and revised Compose S3 verification assigned. Public ACME remains unverified.

## 2026-12-20 · M12 recovery and browser review

- The full disposable Compose smoke suite passed. The new recovery test killed the backend during a blocked indexing write, restarted it and verified both PDF pages were indexed exactly once.
- Hydrogen reported 52 frontend unit tests and four Chrome tests passing after fixing mobile PDF resume drift. The initial EPUB check only confirmed DOM attachment. Follow-up checks cover paragraph visibility after resize and restore, comments, search, byte counts and zoom.
- Performance measurements and Compose S3 restore verification remain pending.

## 2026-12-20 · M12 load and reader follow-up

- Hydrogen verified SeaweedFS S3 restore and tamper rejection, 51 backend tests and 9 PostgreSQL integration tests. With 10 concurrent readers and 1,000 books each, library p95 was 102 ms under normal load and 237 ms during heavy ingestion. Requested one optimization cycle against the unchanged 200 ms target.
- Frontend lint, typecheck, build, 52 unit tests and four Chrome scenarios passed on rerun with EPUB positioning, notes, repeated search matches, transfer measurements and rotated PDF zoom checks.

## 2026-12-20 · M12 backend optimization review

- With the same 10-reader workload and two upload streams, library p95 fell from 237.06 to 150.44 ms. Search and progress p95 reached 191.71 and 179.77 ms. The shorter run processed 75 uploads versus 92 previously.
- Reviewed the narrower library query, connection pool and session activity updates. Activity writes are coalesced over five minutes, so idle expiry can occur up to five minutes earlier than measured from the last request.
- Reviewer reran the full disposable Compose smoke suite successfully after optimization, including isolation, cancellation, session handling and interrupted indexing recovery.
