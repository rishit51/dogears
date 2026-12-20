# Dogear M12 Frontend QA Report

Repeatable automated browser and Docker Compose integration QA for the Dogear React + TypeScript + Vite frontend against the full containerized stack (`nginx` + FastAPI + ParadeDB/PostgreSQL).

## Isolation & Harness

- Playwright config: [`frontend/playwright.config.ts`](../frontend/playwright.config.ts)
- Isolated runner: [`frontend/e2e/run-qa.mjs`](../frontend/e2e/run-qa.mjs)
- Browser integration suite: [`frontend/e2e/dogear.qa.spec.ts`](../frontend/e2e/dogear.qa.spec.ts)
- Isolation guarantees:
  - Disposable Compose project name (`dogear_qa_<12-hex>`) using [`compose.yaml`](../compose.yaml) with `DOGEAR_PORT=0` (ephemeral localhost port).
  - Random per-run `POSTGRES_PASSWORD`, `SECRET_KEY`, and two temporary QA accounts (`qa-user-<hex>@example.org`, `qa-other-<hex>@example.org`) created via `python -m app.cli create-user`.
  - Uses synthetic fixtures from [`tests/fixtures`](../tests/fixtures) (`text.pdf`, `scan.pdf`, `reflow.epub`, `broken.pdf`) and an inline 6-page PDF generated inside the test (`buildQaMultiPagePdf`). Never touches user accounts or production volumes.
  - `finally` block runs `docker compose down -v --rmi local`. Confirmed zero leftover `dogear_qa_*` containers or volumes after completion.

## Commands & Observed Results (After Final Edit)

Executed under Node `v22.21.1` (`/home/hp/.nvm/versions/node/v22.21.1/bin`) in `frontend/`:

| Check | Command | Observed Result |
| --- | --- | --- |
| Lint | `npm run lint` (`eslint .`) | Passed (exit `0`, 0 errors, 0 warnings) |
| Typecheck | `npm run typecheck` (`tsc -b`) | Passed (exit `0`) |
| Unit & Component Tests | `npm test` (`vitest run`) | Passed: `14` test files, `52` tests (`52 passed`), including [`ActivityPause.test.ts`](../frontend/src/features/reader/ActivityPause.test.ts), [`PdfReader.test.tsx`](../frontend/src/features/reader/PdfReader.test.tsx), and [`EpubReader.test.tsx`](../frontend/src/features/reader/EpubReader.test.tsx) |
| Production Build | `npm run build` (`tsc -b && vite build`) | Passed: `dist/` built cleanly in `284ms` |
| Real Browser E2E QA | `npm run test:e2e` (`node e2e/run-qa.mjs`) | Passed: `4` serial Chromium integration tests in `1.1m` against isolated stack `dogear_qa_478142e6a54f` at `http://127.0.0.1:55080` (`4.8s`, `11.6s`, `42.6s`, `8.1s`) |

### Observed Transfer & Navigation Metrics (`A4` & Viewport Geometry)

- **PDF bytes transferred before first search match open** (`harbor-6pages.pdf`):
  `content=9355` bytes (`/api/v1/books/{id}/content`), `total=4155649` bytes across initial reader resource entries (`PerformanceResourceTiming`).
- **EPUB bytes transferred before first search match open** (`reflow.epub`):
  `epub_api=8591` bytes (`/resources/` and `/manifest`), `total=4220401` bytes across reader resource entries (`PerformanceResourceTiming`).
- **EPUB repeated-term search navigation**: `"lighthouse keeper"` resolved across 100 occurrences in chapter 1 and stepped `Match 1 of 100 here` → `Match 2 of 100 here`; `"Day 50"` navigated `#p50` inside the visible iframe viewport (`right > 0`, `left < vw`, `bottom > 0`, `top < vh`).
- **PDF highlight zoom & rotation check**: Mint cross-page highlight remained visible after `Rotate 90°`, and custom zoom stepping (`Zoom in` baseline → 3 further `Zoom in` steps) increased highlight bounding-box width and height proportionally while staying constrained within `[data-page-index="0"]` bounds.

## Frontend Issues Found & Fixed During Live Browser QA

1. **Continuous PDF scroll-position drift when restoring `page_index > 0` on mobile viewport (`390x844`)**
   - **Observed in Chromium**: Opening `harbor-6pages.pdf` on the `390x844` phone browser after saving Page 3 (`50%`) initially rendered unmeasured placeholder slots above Page 3 while `pdf.js` resolved `getPage()` asynchronously. Expanding slots `0` and `1` pushed Page 3 downward after `scrollIntoView()`, causing `IntersectionObserver` to emit Page 2 (`33%`) and trigger a 5-second auto-save overwriting the server position (`Saved · 33%`).
   - **Fix in [`PdfReaderAdapter.tsx`](../frontend/src/features/reader/PdfReaderAdapter.tsx)**:
     - Added synchronous `slotSizesRef` tracking and `pendingAnchorRef` scroll anchoring across initial `loadPdf()` restore, `goToPage`, and `navigateToTarget`.
     - Re-aligns `viewport.scrollTop` as rendered slots complete async page sizing, suppresses pre-settle `IntersectionObserver`/`handleScroll` overrides until target neighborhood sizes settle (with immediate release on real wheel/touch input and a 1.5s safety ceiling), and generalized `fallbackMeasuredSize` to `slotSizes[0] ?? Object.values(slotSizes)[0]`.
   - **Regression coverage**: Added `prevents initial IntersectionObserver layout drift from overriding restored scroll page index` in [`PdfReader.test.tsx`](../frontend/src/features/reader/PdfReader.test.tsx).

2. **EPUB paginated column clipping (`body { overflow: hidden }`) & search-anchor loss across reflow**
   - **Observed in Chromium**: Checking real `getBoundingClientRect()` geometry inside the EPUB iframe after searching `"Day 50"` showed `#p50` positioned at `left=4912` while `document.documentElement.scrollLeft` remained clamped to `0`. Putting `overflow: hidden; width: 100%;` on `body` trapped `#dogear-epub-root` multi-columns inside `body` so `html` never overflowed horizontally (`scrollLeft = 0`). Additionally, jumping to a search match scrolled horizontally without updating `activeAnchorRef`, `docPageIndex`, or emitting `onLocationChange`, causing font-size/viewport reflow or progress saves to fall back to Page 0, and spread step width could drift by 1px on odd viewport widths.
   - **Fix in [`EpubReaderAdapter.tsx`](../frontend/src/features/reader/EpubReaderAdapter.tsx)**:
     - Kept `overflow: hidden; width: 100%; height: 100%;` on `html` and changed `body` to `overflow: visible;` (without `width: 100%` clipping) in paginated mode so `doc.documentElement.scrollLeft` scrolls horizontally across CSS columns cleanly in Chromium.
     - Extracted `computeEpubColumnMetrics` so CSS column sizing, `syncReflowAndAnchor`, and search jumps share exact stride math.
     - Updated search-match resolution to capture `buildAnchorForElement` for the enclosing block, update `activeAnchorRef` / `docPageCount` / `docPageIndex`, and emit `emitCurrentLocation` so `#p50` stays visible in the viewport across font-size increase + `390x844` reflow, progress saves, desktop reopen, and cross-device phone reopen.
   - **Regression coverage**: Added `overflow: visible;` stylesheet assertion in [`EpubReader.test.tsx`](../frontend/src/features/reader/EpubReader.test.tsx) and end-to-end iframe viewport geometry assertions (`expectEpubElementVisibleInViewport`) in [`dogear.qa.spec.ts`](../frontend/e2e/dogear.qa.spec.ts).

## Visual Checklist Coverage (`UX01`–`UX09`)

| ID | Scope Covered in Automated QA & Unit Suite | Status & Notes |
| --- | --- | --- |
| `UX01` | Tested `Sign in` (Light & Dark themes) and `Home` across `320`, `390`, `640`, `641`, `900`, `901`, `1440` px in real Chromium (`scrollWidth <= clientWidth`), verifying banner illustration visibility and mobile reader drawer (`More` at `390px`). | **Verified** |
| `UX02` | Sign in with `/library` intended-path return, corrupt `broken.pdf` upload rejection alert, `text.pdf` duplicate `409` confirmation (`Upload anyway`), `scan.pdf` and 6-page PDF upload/processing readiness; retry/cancel upload covered in Vitest [`UploadsAndRetry.test.tsx`](../frontend/src/features/library/UploadsAndRetry.test.tsx). | **Verified** (upload cancellation interactive timing covered in Vitest) |
| `UX03` | Created folder `Maritime QA`, moved `harbor-6pages` via accessible `MoveDialog`, moved book to Trash (verified 30-day retention text), and restored it. | **Verified** |
| `UX04` | Real PDF canvas & text layer rendering via `pdf.worker*.mjs` (`application/javascript`), progress slider scrub preview + `Escape` cancel, Page 6 (`100%`) -> Page 3 (`50%`) jump, `reflow.epub` `#p50` visible viewport restoration after search, font-size increase x2, `390px` resize reflow, 5s save, desktop reopen, and cross-device phone reopen. | **Verified** |
| `UX05` | Repeated phrase search in PDF (`"lantern light"` -> `2 locations`, `Match 1 of 2` / `Match 2 of 2` on Page 4) and EPUB (`"lighthouse keeper"` -> `Match 1 of 100` / `Match 2 of 100`); `scan.pdf` shows image-only detection notice and unavailable search index. | **Verified** (live server search index failure injection covered in Vitest [`SearchAndActivity.test.tsx`](../frontend/src/features/reader/SearchAndActivity.test.tsx)) |
| `UX06` | Real PDF cross-page DOM selection (Pages 1–2) with `"Cross-page QA note"` and Mint highlight surviving `Rotate 90°` + custom `Zoom in` scaling within page bounds; real EPUB DOM selection on `#p50` with `"EPUB Day 50 QA note"` and Lavender highlight visibly restored after reflow, desktop reopen, and `390px` phone cross-device Notebook & iframe viewport; Page 1 bookmark + duplicate rejection. | **Verified** |
| `UX07` | Real 2-context conflict (`laptop` at Page 3 vs `phone` at Page 5 -> `83%`), tab `visibilitychange` conflict prompt (`Stay here` suppresses idle 5.5s write without overwriting `83%`, `Resume synced position` jumps to `83%`), `Home` `Continue reading` shows `83%` and `Furthest reached: 100%`. | **Verified** |
| `UX08` | Light/Dark theme toggles on `<html>`, keyboard `Tab` focus movement, `reducedMotion: 'reduce'`, and `200%` root font scale (`32px`) without horizontal overflow in Chromium; swatch `aria-pressed` covered in `NotebookPanel` & Vitest. | **Verified** (screen reader AT announcement tested via semantic ARIA roles/labels, not NVDA/VoiceOver AT binaries) |
| `UX09` | Analytics opt-out switch in `Settings` keeps `100%` PDF progress sync working; `Delete reading history` confirmation succeeds; revoking second device session returns revoked browser context to `Sign in` on reload. | **Verified** |

## Phase 1 Acceptance Coverage (`A1`–`A9`)

| ID | Verification Scope | Status & Unverified Boundaries |
| --- | --- | --- |
| `A1` | Two real isolated user accounts (`qa-user-*`, `qa-other-*`); second account receives `404` on `/api/v1/books/{id}` and `/api/v1/books/{id}/content` Range request; authenticated owner PDF/EPUB renders cleanly. | **Verified** (sequential uploads run in E2E; concurrent same-user `HTTP 409` upload lock tested in Vitest) |
| `A2` | Corrupt `broken.pdf` error alert and duplicate `text.pdf` `Upload anyway` confirmation pass against real backend. | **Partially verified in E2E** (worker container restart mid-queue & active XHR abort are covered at unit level or unverified under live Compose kill) |
| `A3` | Folder creation, accessible `MoveDialog` move into `Maritime QA`, Trash retention display, and Restore retaining book access & metadata pass in E2E. | **Verified** |
| `A4` | Real ParadeDB in-book search finds repeated phrases in both formats (`lantern light` in PDF; `lighthouse keeper` in EPUB), steps matches, and records transferred bytes before opening first match (`PDF content=9355`, `EPUB api=8591`). | **Partially verified** (real transfer telemetry recorded on fixtures; full 125 MB corpus server latency target not benchmarked) |
| `A5` | Multi-device phone (`390px`) resume, stale laptop `Stay here` idle suppression, `Resume synced position`, and `Furthest reached: 100%` survive across sessions against real DB for both PDF and EPUB. | **Verified** |
| `A6` | Cross-page PDF highlight + comment & bookmark and EPUB `#p50` Lavender highlight + comment persist, stay visibly anchored after font-size/zoom/rotation/narrow reflow, and restore on second device. | **Verified** |
| `A7` | Scanned PDF warns image-only + disables search; `Settings` analytics pause keeps progress sync active; hidden/idle activity timer exclusion verified in preserved unit test [`ActivityPause.test.ts`](../frontend/src/features/reader/ActivityPause.test.ts). | **Verified** |
| `A8` | Session revocation in `Settings` invalidates second browser context back to `Sign in`. | **Partially verified** (backup & clean-host PostgreSQL/object-storage restore drill is backend/ops scope — **Unverified here**) |
| `A9` | Storage backend interruption, `/health/ready` `503`, and redacted container log checks. | **Unverified** (backend/infrastructure scope outside M12 frontend QA) |

## Explicit Unverified Items

- **Cross-browser E2E**: Live Compose Playwright suite executed against headless Google Chrome `143.0.7499.169` (`/usr/bin/google-chrome`). Firefox (`/usr/bin/firefox`) and WebKit live runs were not executed.
- **Large-file & concurrency performance benchmarks**: `125 MB` upload / `10` concurrent reader load targets and physical device screen-reader / hardware pinch-zoom testing were not executed.
- **Ops/Backend disaster recovery (`A8` backup restore, `A9` storage outage & `/health/ready`)**: Out of frontend QA scope and not executed.
