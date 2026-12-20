# Reading app · Phase 1 implementation plan

**Status — planned.** No implementation or tests are claimed. Read [AGENTS.md](AGENTS.md) and the supplied specifications first. The outcome is a working self-hosted application that another person can install, use, back up and restore.

## How to use this plan

Follow the numbered order unless a dependency blocks progress. Build browser-to-database workflows as features land. Run applicable type checks, lint, tests, migrations and production builds at each checkpoint. Verify the user-visible result. Check a milestone only when its evidence is recorded. Complete independent tasks while an unavailable integration remains open.

## Milestones

### [ ] M1 · Reproducible project foundation

Set up frontend, backend, configuration examples, dependency locks, Compose, persistent volumes, migrations, structured logging and live/readiness checks. Document actual commands for bootstrap, migration, test, lint, type check, build and shutdown in README. Add a CI-compatible verification path.

**Verify** a clean start, a repeat start with retained data, successful database and storage checks, and failed readiness with liveness intact during an outage. Confirm ParadeDB is available. Start a small fixture set covering a text PDF, scanned PDF, reflowable EPUB and rejected files.

### [ ] M2 · Accounts and isolation

Deliver CLI provisioning, reset and deletion, sign-in UI, password change, session list and revocation, logout everywhere and analytics preference. Add ownership checks to each subsequent resource as it lands.

**Verify** two independent users, failed CSRF checks, throttling, idle and absolute expiration, remote revocation and return to the intended page after login. Confirm revoked sessions fail on the next protected request.

### [ ] M3 · Library and storage

Build the responsive Home and Library views against real APIs. Add nested folders, breadcrumbs, metadata search, edit, drag and drop, touch and keyboard alternatives, bulk moves, trash and restore. Implement the private storage interface and both backends.

**Verify** root uniqueness, cycle rejection, cross-account isolation, atomic failed bulk moves, suffix handling and promotion of trashed books. Exercise identical storage operations on both providers. Use fixtures until M4 enables upload.

### [ ] M4 · Upload and processing

Connect browser progress, cancellation, validation, duplicate decisions, temporary staging, processing status, manual retry and restart recovery. Extract outline, artwork and searchable text. Preserve edits on retry. Provide safe cleanup for expired staging and trash.

**Verify** concurrent users, a blocked second transfer per user, duplicate confirmation replay, interrupted indexing and one complete text set after retry. Verify invalid files show actionable errors and optional extraction failures leave readable content accessible. Check that moving or renaming never rewrites original bytes.

### [ ] M5 · Reader shell and PDF

Implement the shared reader interface, authorized range delivery, scrolling, zoom, spreads, contents, navigation history, slider preview, keyboard and touch controls. Load secondary panels independently.

**Verify** full, partial and invalid ranges, unauthorized access, scanned pages, rotation and zoom. Confirm the first visible page can render before optional panels load. Record bytes transferred.

### [ ] M6 · EPUB and shared locations

Implement manifest and resource delivery, pagination, typography, themes and structural anchors. Support local links and safe external navigation. Persist appearance preferences per account in the browser.

**Verify** a long EPUB across phone and desktop sizes. Restore the same passage after reflow. Confirm embedded scripts, remote resources and escaped archive paths cannot load. Verify stable progress independent of layout.

### [ ] M7 · Resume and sync

Connect library cards, Continue Reading, five-second changed-position saves, best-effort final save, version checks, conflict choices, manual completion, unread and reset.

**Verify** simultaneous first saves and stale writes after reset. On two devices test Resume and Stay here, idle suppression, confirmation and another intervening save. Jump to 95%, return to 40% and reopen at 40% with the card still showing 95%. Slider previews must leave both values unchanged.

### [ ] M8 · Highlights and bookmarks

Add cross-page selection, copy, five colors, comments, autosave, notebook filters, sorting and source navigation. Preserve drafts on failure.

**Verify** restoration across devices, PDF zoom and EPUB reflow. Test overlap rejection, editing an existing highlight, comment deletion, duplicate bookmark prevention and annotation survival after reset, move and restore.

### [ ] M9 · In-book search

Connect ParadeDB location retrieval to exact match navigation in both adapters. Scope all results by authorized book. Preserve order, snippets and source fallback.

**Verify** repeated terms, whitespace, hyphenation, missing index and image-only pages. Confirm failed resolution never highlights unrelated text. Measure search latency and bytes before opening the first match.

### [ ] M10 · Optional reading activity

Implement session start, 30-second heartbeats, hide and five-minute inactivity pauses, resume, exit, abandoned-session handling and history deletion.

**Verify** cumulative retries do not inflate time, closed sessions stay closed and opt-out stops tracking without interrupting progress. Accept overlap between devices. Confirm no intervals or page histories are stored.

### [ ] M11 · Host operations

Complete HTTPS deployment guidance, health checks, internal metrics, sanitized logs, migrations, upgrade instructions, account cleanup and coordinated database and file backup/restore scripts.

**Verify** a clean-host restore with original checksums, account isolation, resume positions and annotations intact. Interrupt storage and correlate the failure without exposing reading content. Test permanent cleanup using disposable data.

### [ ] M12 · Release review

Run A1–A9 and UX01–UX10 against the revised decisions in AGENTS.md. Record each check separately. Compare desktop, tablet and phone screens with the supplied guide in both themes. Test keyboard access, focus, touch targets and 200% text zoom. Confirm production contains no simulated auth or placeholder books.

Benchmark cold and warm opens during ingestion with a 125 MB PDF and long EPUB. Target 10 concurrent readers, 1,000 books per account and a 2-core, 2 GB host. Record actual hardware, network, client, storage, cache state and sample sizes. Report differences from target conditions.

| Measure | Target |
|---|---|
| First page of processed book | Under 2 s |
| Preloaded adjacent page | Under 100 ms |
| Library API p95 | Under 200 ms |
| In-book search p95 | Under 300 ms |
| Changed progress sync | Within 5 s under normal connectivity |

Report missed targets and unverified checks explicitly. Provide clean installation, launch and recovery instructions, the verification summary and remaining limitations. Do not declare release readiness with unresolved acceptance failures.

## Progress record

Create IMPLEMENTATION_PROGRESS.md on the first implementation run. Keep a short current-state summary followed by dated entries. Use one entry per milestone or interruption.

| Field | Record |
|---|---|
| Milestone and state | Pending, active, blocked or verified |
| Delivered | Working behavior and affected areas |
| Decisions | Assumptions, dependency choices and deviations |
| Evidence | Exact commands, results, fixture and environment, screenshots where useful |
| Open issues | Failure details, missing access or unverified criteria |
| Resume point | First unfinished action and relevant files |

At session start, compare this record with the actual repository before resuming. Keep verification evidence free of secrets and private book content.
