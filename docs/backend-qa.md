# Dogear Backend QA, M12 Benchmarks, and Release Checks

Date: 2026-12-20  
Scope: Reproducible backend/PostgreSQL/Compose performance benchmarks (before/after focused optimization), Compose SeaweedFS S3 backup/restore drill, Phase 1 release checks (`A1`–`A9`), and production image hygiene audit.  
Note: Frontend/browser rendering (`UX01`–`UX10`, Playwright visual/layout checks, real device interactions) is **out of scope / unverified** in this backend QA report (see [frontend-qa.md](file:///home/hp/Desktop/ai-reader/docs/frontend-qa.md) for frontend QA coverage).

---

## 1. Test Environment & Hardware

| Component | Observed Value |
| --- | --- |
| Host OS / Arch | Linux (`Linux-7.0.0-48-generic-x86_64-with-glibc2.43`) |
| Host CPU / RAM | `16` logical CPUs, `15,878,049,792` bytes (~14.79 GiB) RAM |
| Docker Engine | `27.3.1` (`16 CPUs`, `3,912,527,872` bytes ~3.64 GiB Engine memory allocation) |
| Benchmark Client | Python `3.14.1`, `httpx 0.29.0` over loopback HTTP through frontend Nginx |
| Compose Stack (Benchmarks) | [compose.yaml](file:///home/hp/Desktop/ai-reader/compose.yaml) + [compose.bench.yaml](file:///home/hp/Desktop/ai-reader/scripts/bench/compose.bench.yaml) |
| Resource Budget Override | `db`: `cpus: "1.0"`, `mem_limit: 1024m`; `backend`: `cpus: "1.0"`, `mem_limit: 1024m` |
| Storage Backend (Benchmarks) | `local` Docker volume (`books_data`) |
| Compose Stack (S3 Ops Check) | [compose.yaml](file:///home/hp/Desktop/ai-reader/compose.yaml) + [compose.s3.yaml](file:///home/hp/Desktop/ai-reader/compose.s3.yaml) + [compose.seaweedfs.yaml](file:///home/hp/Desktop/ai-reader/scripts/bench/compose.seaweedfs.yaml) (`chrislusf/seaweedfs:latest` on S3 port `8333`) |

---

## 2. Reproducible Benchmark Suite (`scripts/bench/`) & Optimization Summary

Files under [scripts/bench/](file:///home/hp/Desktop/ai-reader/scripts/bench):

- [compose.bench.yaml](file:///home/hp/Desktop/ai-reader/scripts/bench/compose.bench.yaml) — Caps `db` and `backend` at `1.0` CPU / `1024m` each to model the Phase 1 `2-core / 2 GB` host budget.
- [compose.seaweedfs.yaml](file:///home/hp/Desktop/ai-reader/scripts/bench/compose.seaweedfs.yaml) — Disposable SeaweedFS S3 service for Compose `s3` backup/restore verification.
- [fixtures.py](file:///home/hp/Desktop/ai-reader/scripts/bench/fixtures.py) — Synthetic large-PDF (`130,019,434` bytes / ~124.0 MiB, 8 searchable pages) and 40-chapter EPUB (`24,452` bytes, 40 chapters × 35 paragraphs) generators.
- [run_benchmarks.py](file:///home/hp/Desktop/ai-reader/scripts/bench/run_benchmarks.py) & [run.sh](file:///home/hp/Desktop/ai-reader/scripts/bench/run.sh) — Seeds `10` reader accounts × `1,000` books/account (`10,000` books total: `998` bulk-seeded rows + `2` real HTTP uploads per account) plus `3` background ingestion accounts, runs cold/warm open probes under active ingestion, and executes 10-reader concurrent quiet and active-ingestion runs.
- [verify_compose_s3_ops.sh](file:///home/hp/Desktop/ai-reader/scripts/bench/verify_compose_s3_ops.sh) — Disposable end-to-end Compose S3 backup, tamper-rejection, and clean-restore verification using unmodified [scripts/ops/backup.sh](file:///home/hp/Desktop/ai-reader/scripts/ops/backup.sh) and [scripts/ops/restore.sh](file:///home/hp/Desktop/ai-reader/scripts/ops/restore.sh).

Re-run command:

```bash
./scripts/bench/run.sh
```

### 2.1 Diagnosis & Focused Backend Optimizations (1 Cycle)

In the baseline run (`2026-12-20T01:55:31Z`), **Phase B** Library API p95 reached **`237.06 ms`** against the **`200 ms`** target, and uncached PDF adjacent 64 KiB range p95 during ingestion reached **`113.05 ms`**. Profiling showed three contributing bottlenecks in the request hot path:

1. **Per-request `auth_sessions` write commit & extra user SELECT** in [`HashedDatabaseSessionStrategy.read_token`](file:///home/hp/Desktop/ai-reader/backend/app/services/auth.py#L112-L157): Every authenticated HTTP request executed `SELECT auth_sessions`, `SELECT users`, and `UPDATE auth_sessions SET last_active_at = now; COMMIT`, creating a synchronous WAL commit on every read request that contended directly with background `BookProcessor` ParadeDB/Postgres writes. Fixed by eager-loading `AuthSession.user` (`joinedload`) and throttling `last_active_at` commits to `SESSION_ACTIVITY_UPDATE_INTERVAL = timedelta(minutes=5)` (preserving the 30-day idle expiry semantics).
2. **Async connection pool overflow under 10+ concurrent readers** in [`create_async_db_engine`](file:///home/hp/Desktop/ai-reader/backend/app/db/session.py#L31-L39): Default SQLAlchemy `pool_size=5` forced requests 6..12 into overflow churn; updated to `pool_size=15, max_overflow=10`.
3. **Unused JSONB/Text column loading** in [`list_books`](file:///home/hp/Desktop/ai-reader/backend/app/services/library.py#L563-L610): Added `load_only(...)` projections on `Book` and `ReadingProgress` so library list pages skip `Book.table_of_contents`, `Book.description`, `Book.metadata_overrides`, `Book.checksum`, and `ReadingProgress.current_position`.

Benchmark scripts under [scripts/bench/](file:///home/hp/Desktop/ai-reader/scripts/bench) were left completely unchanged between baseline (`2026-12-20T01:55:31Z`) and post-optimization (`2026-12-20T02:03:13Z`) runs.

### 2.2 Large-Book Cold & Warm Opens During Active Background Ingestion

Measured while `3` background ingestion accounts uploaded and processed unique PDF/EPUB files concurrently (`39` uploads before / `30` uploads after, `0` errors).

| Metric | Target | Samples (`n`) | Bytes | Before p50 / p95 / Max (ms) | After p50 / p95 / Max (ms) | Status & Condition Notes |
| --- | --- | --- | --- | --- | --- | --- |
| **124 MiB PDF Cold Open** (metadata + outline + progress + first 64 KiB `206` range) | `< 2,000 ms` | `5` fresh logins | `331,655` | `123.92` / `212.74` / `218.32` | `111.56` / `159.34` / `162.55` | **Pass** (first 64 KiB range alone after: p50 `28.46`, p95 `50.55`, max `52.03 ms`) |
| **124 MiB PDF Warm Adjacent 64 KiB Range** (`206` on keep-alive connection) | `< 100 ms` (preloaded) | `30` | `1,966,080` | `23.33` / `113.05` / `195.00` | `9.70` / `62.77` / `101.04` | **Pass** (`p95: 113.05 -> 62.77 ms`; browser `pdf.js` client preloading is out of scope here) |
| **40-Chapter EPUB Cold Open** (metadata + manifest + progress + chapter 1) | `< 2,000 ms` | `5` fresh logins | `202,175` | `128.75` / `181.35` / `186.47` | `94.52` / `108.47` / `110.73` | **Pass** (chapter 1 alone after: p50 `12.67`, p95 `57.53`, max `68.36 ms`) |
| **40-Chapter EPUB Warm Adjacent Chapter** (HTTP fetch on keep-alive connection) | `< 100 ms` (preloaded) | `30` | `196,782` | `36.80` / `99.93` / `103.88` | `15.67` / `73.79` / `122.42` | **Pass** (`p95: 99.93 -> 73.79 ms`; client-side preloaded rendering is out of scope here) |

### 2.3 10 Concurrent Readers Across 1,000 Books/Account (`10,000` Total Books)

Each of the `10` concurrent reader threads executed `30` iterations (`300` samples per operation category, `900` Library API calls total across `GET /api/v1/books?limit=30`, `GET /api/v1/books?sort=last_read&limit=1`, and folder/catalog `q` queries).

#### Phase A: 10 Concurrent Readers (Quiet Library — Wall Time `19.87 s` Before / `15.00 s` After)

| Metric | Phase 1 Target (p95) | Samples (`n`) | Before p50 / p95 / Max (ms) | After p50 / p95 / Max (ms) | Status |
| --- | --- | --- | --- | --- | --- |
| Library API (combined) | `< 200 ms` | `900` | `64.14` / `102.26` / `350.86` | `42.28` / `66.34` / `156.80` | **Pass** (grid `76.64`, home `last_read` `66.34`, filter/search `58.09`) |
| In-book ParadeDB Search | `< 300 ms` | `300` | `77.97` / `148.02` / `414.58` | `55.78` / `108.06` / `370.49` | **Pass** |
| Changed Progress Sync (`PUT /progress`) | `< 5,000 ms` | `300` | `72.34` / `129.73` / `291.92` | `50.83` / `93.29` / `311.91` | **Pass** |
| 64 KiB PDF Range Read (`19,660,800` B) | *Reference uncached* | `300` | `105.68` / `153.10` / `470.15` | `90.71` / `116.04` / `278.15` | *10-way concurrent uncached HTTP range reads* |
| EPUB Chapter Read (`1,967,460` B) | *Reference uncached* | `300` | `90.09` / `144.36` / `305.85` | `68.08` / `101.99` / `187.99` | *10-way concurrent uncached HTTP chapter reads* |

#### Phase B: 10 Concurrent Readers During Heavy Background Ingestion (`92` Uploads Before / `75` Uploads After, `0` Errors — Wall Time `37.54 s` Before / `26.75 s` After)

| Metric | Phase 1 Target (p95) | Samples (`n`) | Before p50 / p95 / Max (ms) | After p50 / p95 / Max (ms) | Status & Notes |
| --- | --- | --- | --- | --- | --- |
| Library API (combined) | `< 200 ms` | `900` | `129.85` / `237.06` / `442.54` | `94.11` / `150.44` / `286.79` | **Pass** (`-86.62 ms` / `-36.5%` p95; grid `155.29`, home `last_read` `140.19`, filter/search `169.90`) |
| In-book ParadeDB Search | `< 300 ms` | `300` | `155.29` / `294.78` / `474.69` | `110.45` / `191.71` / `282.74` | **Pass** (`-103.07 ms` p95; `327/600` total `/search` backend requests `<= 25 ms`) |
| Changed Progress Sync (`PUT /progress`) | `< 5,000 ms` | `300` | `141.47` / `280.80` / `423.79` | `103.15` / `179.77` / `292.32` | **Pass** (`-101.03 ms` p95) |
| 64 KiB PDF Range Read (`19,660,800` B) | *Reference uncached* | `300` | `202.72` / `357.35` / `595.64` | `164.32` / `270.52` / `386.87` | *10-way concurrent uncached HTTP range reads under dual-stream ingestion* |
| EPUB Chapter Read (`1,967,460` B) | *Reference uncached* | `300` | `188.28` / `295.07` / `491.83` | `135.16` / `203.07` / `310.94` | *10-way concurrent uncached HTTP chapter reads under dual-stream ingestion* |

Post-optimization Prometheus `/metrics` totals (`2026-12-20T02:03:13Z`): `dogear_uploads_total{outcome="accepted"} = 125`, `dogear_processing_jobs_total{status="READY"} = 125`, `dogear_upload_bytes_total = 149,619,758`, `dogear_search_requests_total{outcome="ok"} = 600`. All Phase 1 server-side API and single-reader warm-open targets pass (`< 200 ms` Library p95, `< 300 ms` Search p95, `< 5,000 ms` Sync p95, `< 2,000 ms` Cold Open, `< 100 ms` Warm Adjacent Range/Chapter); remaining `> 100 ms` p95 numbers are only on the uncached 10-way concurrent HTTP content-streaming reference measurements, which depend on client-side adjacent page preloading in browser usage.

---

## 3. Compose SeaweedFS S3 Backup & Restore Verification

Executed `./scripts/bench/verify_compose_s3_ops.sh` exercising unmodified [scripts/ops/backup.sh](file:///home/hp/Desktop/ai-reader/scripts/ops/backup.sh) and [scripts/ops/restore.sh](file:///home/hp/Desktop/ai-reader/scripts/ops/restore.sh) with `DOGEAR_COMPOSE_FILES=compose.yaml:compose.s3.yaml:scripts/bench/compose.seaweedfs.yaml` across separate source and destination stacks (`S3_BUCKET=dogear-s3-ops-test`). Exit code: `0`.

Observed verification output:

- **Backup bundle permissions & metadata**: Backup root & subdirectories mode `0700`; all `11` files inside the bundle mode `0600`; `manifest.json` recorded `"backend": "s3"`, `object_count: 7`, `total_bytes: 17,754`.
- **Tamper detection before mutation**: Flipping 1 byte in a backed-up storage file caused `scripts/ops/restore.sh <tampered-dir> --yes` to fail in preflight (`exit 1`, digest mismatch logged) while leaving the destination stack's `canary@bench.example` account and S3 checksums intact (`verify-storage-checksums` exited `0`).
- **Clean S3 restore & data verification**: `scripts/ops/restore.sh <backup-dir> --yes` exited `0`, `python -m app.cli verify-storage-checksums` exited `0`, pre-restore destination `canary@bench.example` login was rejected (`401`/`400`), `s3_alpha@bench.example` saw its `2` restored books (without `s3_beta@bench.example`'s book), downloaded PDF (`1,933` bytes) and EPUB first chapter (`2,393` bytes), verified `version == 1` at `40.0%` EPUB progress, `1` highlight, `1` bookmark, and `5` ParadeDB search hits; `s3_beta@bench.example` received `404` when requesting `s3_alpha`'s book.

---

## 4. Backend Automated Test & Static Check Results

Ran after the optimization edits (`backend/` unit/lint/type + PostgreSQL integration suites):

- `cd backend && uv run ruff check .`: **Passed** (`All checks passed!`)
- `cd backend && uv run mypy`: **Passed** (`Success: no issues found in 83 source files`)
- `cd backend && uv run pytest -v`: **51 passed** in `2.44s` (`tests/test_*.py`, including throttled `last_active_at` verification in [test_auth_unit.py](file:///home/hp/Desktop/ai-reader/backend/tests/test_auth_unit.py#L127-L143); `1` upstream FastAPI `TestClient` deprecation warning)
- `./scripts/test-identity.sh`: **9 passed** (`......... [100%]`) in `18s` against disposable `paradedb/paradedb:0.28.2-pg17` container (`backend/tests_integration/test_*_postgres.py`).

---

## 5. Release Checks (`A1`–`A9`, `UX01`–`UX10`)

### 5.1 Acceptance Criteria (`A1`–`A9`) — Backend/Postgres/Ops Scope

| ID | Criterion Summary | Backend Verification Evidence | Backend Status & Unverified Frontend Scope |
| --- | --- | --- | --- |
| `A1` | Concurrent uploads by two users; strict isolation including Range & search | Verified across `10` concurrent reader + `3` ingestion accounts in `run.sh`, cross-user `404` isolation on `/books/{id}` in `verify_compose_s3_ops.sh`, [test_library_postgres.py](file:///home/hp/Desktop/ai-reader/backend/tests_integration/test_library_postgres.py), [test_reader_postgres.py](file:///home/hp/Desktop/ai-reader/backend/tests_integration/test_reader_postgres.py), [test_search_postgres.py](file:///home/hp/Desktop/ai-reader/backend/tests_integration/test_search_postgres.py). | **Backend Verified** (UI file picker/upload UX deferred to [frontend-qa.md](file:///home/hp/Desktop/ai-reader/docs/frontend-qa.md)) |
| `A2` | Cancel upload, override duplicate warning, restart during indexing -> one complete index per accepted copy | Verified in [test_documents_and_uploads.py](file:///home/hp/Desktop/ai-reader/backend/tests/test_documents_and_uploads.py) (disconnect cleanup & streaming cap) and [test_uploads_postgres.py](file:///home/hp/Desktop/ai-reader/backend/tests_integration/test_uploads_postgres.py) (`allow_duplicate`, `PROCESSING` startup recovery & single index). | **Backend Verified** (browser upload retry/cancel UX covered in frontend suite, not executed here) |
| `A3` | Move between nested folders; verify storage key, annotations, resume point; restore from trash | Verified in [test_library_postgres.py](file:///home/hp/Desktop/ai-reader/backend/tests_integration/test_library_postgres.py) (folder moves, trash soft-delete, restore retaining storage key/progress) and [test_annotations_postgres.py](file:///home/hp/Desktop/ai-reader/backend/tests_integration/test_annotations_postgres.py). | **Backend Verified** (folder dialog/Trash UI not executed here) |
| `A4` | Search repeated phrases in both formats; navigate matches; measure bytes before first result | Verified in [test_search_postgres.py](file:///home/hp/Desktop/ai-reader/backend/tests_integration/test_search_postgres.py) (ParadeDB source-ordered multi-match results for PDF & EPUB) and `run.sh` (124 MiB PDF first 64 KiB Range byte transfer `331,655` B cold open; `600` non-empty ParadeDB search responses across 40-chapter EPUB and 10k-book DB). | **Backend Verified** (interactive match-step UI/reader scroll not executed here) |
| `A5` | Resume on phone, revisit stale laptop tab, test both conflict choices, prevent idle rollback | Verified server-side optimistic locking (`expected_version`, `409` `version_conflict` with `error.current` and monotonic `furthest_progress`) in [test_progress_postgres.py](file:///home/hp/Desktop/ai-reader/backend/tests_integration/test_progress_postgres.py) and `run.sh` (`600` concurrent `PUT /progress` updates). | **Backend Verified** (frontend conflict prompt & browser tab visibility suppression out of scope here) |
| `A6` | Restore cross-page highlight & comment after EPUB font / PDF zoom change; jump to bookmark on another device | Verified persistence, cross-page PDF/cross-spine EPUB anchor normalization, recolor/comment edits, and bookmark uniqueness in [test_annotations_postgres.py](file:///home/hp/Desktop/ai-reader/backend/tests_integration/test_annotations_postgres.py). | **Backend Verified** (browser DOM selection/reflow rendering out of scope here) |
| `A7` | Scanned PDF, hide tab and return; text tools unavailable, hidden time excluded | Verified `search_available=false` / image-only classification in [test_uploads_postgres.py](file:///home/hp/Desktop/ai-reader/backend/tests_integration/test_uploads_postgres.py) and activity abandon cutoff / opt-out in [test_activity_postgres.py](file:///home/hp/Desktop/ai-reader/backend/tests_integration/test_activity_postgres.py). | **Backend Verified** (browser `visibilitychange` UI & reader text-tool disable state out of scope here) |
| `A8` | Revoke login session, stop access, restore backup on clean host verifying files & reading state | Session revocation & token invalidation verified in [test_identity_postgres.py](file:///home/hp/Desktop/ai-reader/backend/tests_integration/test_identity_postgres.py); full clean-host Compose S3 backup/restore, tamper rejection, checksums, isolation, progress, annotations, and search verified via `./scripts/bench/verify_compose_s3_ops.sh`. | **Verified** |
| `A9` | Interrupt storage connectivity -> readiness failure & correlated redacted logs | Verified `/health/ready` `503` on storage outage in [test_health.py](file:///home/hp/Desktop/ai-reader/backend/tests/test_health.py), `X-Request-ID` & log redaction in [test_logging.py](file:///home/hp/Desktop/ai-reader/backend/tests/test_logging.py) + [test_operations_unit.py](file:///home/hp/Desktop/ai-reader/backend/tests/test_operations_unit.py), and live Postgres storage outage correlation without leaking book content/highlights/search queries in [test_operations_postgres.py](file:///home/hp/Desktop/ai-reader/backend/tests_integration/test_operations_postgres.py). | **Verified** |

### 5.2 Visual & Browser Checklist (`UX01`–`UX10`)

- **UX01–UX10 Status in Backend QA**: **Unverified / Out of Scope** — No browser automation, theme/viewport visual inspection, keyboard/focus traversal, 200% zoom, or screen-reader interaction was executed in this backend QA pass (see [frontend-qa.md](file:///home/hp/Desktop/ai-reader/docs/frontend-qa.md) for frontend verification records).

---

## 6. Production Image Hygiene Check

Inspected [backend/Dockerfile](file:///home/hp/Desktop/ai-reader/backend/Dockerfile) and searched [backend/app/](file:///home/hp/Desktop/ai-reader/backend/app), [backend/alembic/](file:///home/hp/Desktop/ai-reader/backend/alembic), and [compose.yaml](file:///home/hp/Desktop/ai-reader/compose.yaml):

- **No simulated auth or dev bypass**: Only CLI-provisioned Argon2id/FastAPI-Users authentication (`python -m app.cli create-user`) backed by hashed session tokens (`auth_sessions`) exists in production backend code; `tests/` and `scripts/bench/` are excluded from [backend/Dockerfile](file:///home/hp/Desktop/ai-reader/backend/Dockerfile) (which copies only `pyproject.toml`, `uv.lock`, `.python-version`, `alembic.ini`, `alembic/`, and `app/`, installed with `uv sync --frozen --no-dev`).
- **No seeded/placeholder books in production**: Neither migrations nor app startup seed sample accounts or books; `books` starts empty until CLI user creation and authenticated uploads.
