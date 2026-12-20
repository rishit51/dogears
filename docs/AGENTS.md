# Reading app · Agent instructions

## Mandate

These instructions apply when the owner requests implementation. Document review and planning alone do not authorize coding. Once implementation is assigned, work through [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) autonomously. Continue across milestones without routine approval stops. Preserve existing user work. Keep the app small enough for one person to operate.

## Read before making changes

Find the following supplied references in the repository or task attachments. Match by title if a download added a suffix such as (1).

- Reading-App-Phase-1-v1.0.md defines scope, workload and release checks A1–A9.
- Dogear-UX-v1.0.md and Dogear-Visual-Guide-v1.0.html define interaction, responsive layouts and visual checks UX01–UX10. Dogear is a working title. Demo content, temporary credentials and simulated interactions are placeholders.
- Reading-App-Technical-Design-v1.0.md defines architecture, schema and revised product decisions.
- Reading-App-API-Design-v1.0.md defines HTTP behavior, resource ownership and errors.

Follow the owner's latest explicit decisions first. Apply the technical design's revisions to earlier requirements and UX examples. Use the API design for wire contracts. Treat 15-minute duplicate staging and nullable last_read_at on reset as working API defaults. Record those assumptions. Where a reference is missing, continue independent work and identify exactly what cannot be verified.

## Engineering boundaries

- Keep one repository. For a new project use frontend/, backend/, docs/ and a root Compose configuration. Follow existing conventions in a populated repository.
- Use React, TypeScript and Vite. Keep the PDF and EPUB adapters behind one reader interface. Keep authentication, networking and persistence in the application. Preserve the approved warm orange and pink library, light and dark modes, and quiet reading canvas.
- Use FastAPI, SQLAlchemy, Alembic, PostgreSQL with ParadeDB, FastAPI Users with database sessions, and Docker Compose. Keep Identity, Library, Document Processing, Search, Reading and Annotations in one backend. Use internal calls and shared reads. Route writes through the owning module. Keep transactions short.
- Follow the nine-table design. Store processing state on books and use FastAPI BackgroundTasks, one processing job at a time per application process. Recover interrupted work at startup. Keep earlier attempts in sanitized logs. No separate queue, job-history table or worker service.
- Configure one private storage backend per installation. Support local files by default and S3-compatible storage as an alternative. Derive keys from owner and book UUIDs. Preserve independent originals through moves, overrides and retries. Handle interrupted storage operations explicitly.
- Choose remaining libraries independently. Validate renderer anchors, extraction and search against small real fixtures early. Prefer maintained dependencies with compatible licenses, pin resolved versions and commit lockfiles. Record material choices and evidence in the progress log. Avoid unrelated refactors and speculative abstractions.
- Keep AI, OCR, offline mode, public sharing, external telemetry, library-wide content search and other deferred features outside Phase 1.

## Behavior that must survive implementation

- Every committed jump updates the maximum reached. Previewing a slider changes nothing. Completion is manual. Reset preserves history, annotations and the concurrency version sequence.
- Use atomic version checks, including first save and reset. A stale tab cannot overwrite a later save. Stay here suppresses idle writes and requires confirmation on the next intentional movement before sharing.
- Progress sync works with analytics off. Estimate session duration independently. Accept overlapping sessions and store no interval history.
- Prevent overlapping highlights. Keep one optional comment per highlight. Canonicalize bookmarks by PDF page or stable EPUB position.
- Folder deletion promotes contents including trashed books. Suffix colliding names. Retain trashed books for 30 days.

## Safety and quality

Derive ownership from the signed-in account. Check every resource including ranges, nested IDs, temporary uploads, search and EPUB assets. Use the specified cookie, CSRF, throttling and session-expiry controls. Keep account administration CLI-only. Treat documents as untrusted. Bound archive expansion, reject path escapes and disable scripts and automatic external loads. Never log credentials, document content, annotations or search terms.

Use isolated test databases, disposable storage and synthetic or redistributable fixtures. Never reset user data, publish externally or operate on production without explicit authorization. Keep secrets out of the repository. Verify real integrations before claiming support.

## Working loop

1. Read the current milestone, repository status and latest progress entry. Reproduce relevant failures before changing existing behavior.
2. Implement a small complete workflow. Add regression tests for fixes. Run targeted checks, then the applicable milestone checks. Use the verified commands documented in the README during M1. Record exact commands as they become available.
3. Update IMPLEMENTATION_PROGRESS.md in the repository root during implementation. Follow the template in the plan. Mark unavailable checks as unverified. Never report a skipped test as passed.
4. Fix failures and proceed. If one dependency is blocked, continue independent milestones. Ask only when an unresolved decision materially changes scope, data safety or externally visible behavior, or required access is unavailable.
5. On handoff report completed workflows, reproduction commands, remaining failures and the next unfinished check. Keep the original specifications intact and document any justified deviations.
