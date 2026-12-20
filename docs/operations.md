# Dogear Self-Hosted Operations & Deployment Guide (M11)

This runbook covers HTTPS production deployment, health probes, internal metrics, structured log hygiene, migrations, crash recovery, account cleanup, and coordinated backup/restore for both local filesystem storage and S3-compatible object storage.

---

## 1. Environment & HTTPS Deployment

### Required Secrets & Loopback vs. Production Cookies

1. Generate separate high-entropy values for POSTGRES_PASSWORD and SECRET_KEY using the [local setup commands](../README.md#local-setup). Keep the generated values in a private .env file.
2. **Local HTTP loopback (`http://127.0.0.1:8080`)**:
   - `ENVIRONMENT=development` and `COOKIE_SECURE=false` allow cookies over HTTP on `localhost`/`127.0.0.1`.
3. **Production HTTPS**:
   - Set `ENVIRONMENT=production`, `COOKIE_SECURE=true`, `TRUST_PROXY_HEADERS=true`, and `ALLOWED_ORIGINS=["https://books.example.com"]`.
   - `Settings` refuses startup if `ENVIRONMENT=production` and `COOKIE_SECURE=false`.
   - Do **not** bind backend port `8000` or PostgreSQL port `5432` to public interfaces; expose only your TLS reverse proxy (`80`/`443`).
   - Do **not** route `/metrics` through the public proxy (`frontend` nginx does not forward `/metrics`; scrape `http://backend:8000/metrics` from the private Compose network only).

### Reverse Proxy Requirements (Caddy / Nginx)

- Forward `Host`, `X-Real-IP`, `X-Forwarded-For`, and `X-Forwarded-Proto: https`.
- Allow multipart book uploads up to at least `130m` (`client_max_body_size 130m;` in Nginx) and disable request buffering for streaming 125 MiB transfers (`proxy_request_buffering off;` — already configured in `frontend/nginx.conf`).
- The supplied Caddy configuration enables HSTS for the configured hostname for one year. It routes /api/ directly to the backend and serves the frontend through nginx. The override removes the frontend host port and rejects public /metrics requests.
- **Optional HTTPS Compose Override**: [compose.https.yaml](../compose.https.yaml) adds Caddy TLS termination in front of `frontend:80` and sets production cookie/origin environment variables without altering root `compose.yaml`:
  ```bash
  export DOGEAR_DOMAIN=books.example.com
  docker compose -f compose.yaml -f compose.https.yaml up -d --wait db
  docker compose -f compose.yaml -f compose.https.yaml build
  docker compose -f compose.yaml -f compose.https.yaml run --rm backend alembic upgrade head
  docker compose -f compose.yaml -f compose.https.yaml up -d --wait
  ```
  For S3, include `-f compose.s3.yaml` after `-f compose.yaml` in every command above, including migrations. The final launch command is
  ```bash
  DOGEAR_DOMAIN=books.example.com docker compose \
    -f compose.yaml -f compose.s3.yaml -f compose.https.yaml up -d --build
  ```

---

## 2. Health Checks, Internal Metrics & Logs

### Health Endpoints

- `GET /health/live`: Process liveness (`200 OK` `{ "status": "ok" }`), unaffected by DB or storage outages.
- `GET /health/ready`: Verifies PostgreSQL connectivity, `pg_search` (ParadeDB) extension presence, and write/read/delete probe against the active storage backend (`local` or `s3`). Returns `503` when any dependency fails.

### Internal Prometheus Metrics (`GET /metrics`)

- Exposed on internal backend port `8000` (`Content-Type: text/plain; version=0.0.4; charset=utf-8`, `Cache-Control: private, no-store`; toggleable with `METRICS_ENABLED=false`).
- Low-cardinality route labels normalize UUIDs (`/{id}`) and opaque resource IDs (`/{resource_id}`) and contain zero user identifiers, search queries, annotations, or document content.
- Series exported:
  - `dogear_http_requests_total{method,route,status_class}` and `dogear_http_request_duration_seconds`
  - `dogear_uploads_total{outcome}` and `dogear_upload_bytes_total`
  - `dogear_processing_jobs_total{status}` and `dogear_processing_duration_seconds`
  - `dogear_search_requests_total{outcome}` and `dogear_search_duration_seconds`
  - `dogear_storage_errors_total{backend,operation}` (correlates storage failures cleanly alongside structured warning logs)

### Sanitized JSON Logs & Failure Correlation

- Uvicorn runs with `--no-access-log` so query strings never appear in stdout logs.
- `RequestLoggingMiddleware` binds a `request_id` context variable (returned in `X-Request-ID` and `error.request_id`), and `redact_sensitive_processor` redacts credentials, DSNs, tokens, search terms, highlights, comments, snippets, positions, and device names.
- During a storage or DB outage, match `error.request_id` (or `X-Request-ID`) returned on `503 storage_unavailable` / `/health/ready` against JSON stdout events (`local_storage_*_failed`, `s3_storage_*_failed`, `storage_check_failed`) and `dogear_storage_errors_total`.

---

## 3. Migrations & Upgrade Procedure

1. Take a coordinated backup first (`scripts/ops/backup.sh`).
2. Pull/build updated images, apply Alembic schema migrations, and run recovery checks:
   ```bash
   ./scripts/ops/migrate.sh
   ```
   (Runs `alembic upgrade head`, `python -m app.cli recover`, and prints `alembic current`.)
3. Confirm `GET /health/ready` returns `200 OK`.
4. Note: backend startup automatically cleans orphaned upload staging files, requeues interrupted `PROCESSING` books (`PENDING`), and closes stale open reading sessions past `ACTIVITY_ABANDON_SECONDS` (default `900s`) at `last_heartbeat_at`.

---

## 4. Account Administration & Permanent Cleanup

All user provisioning, password resets, and deletions are CLI-only (`python -m app.cli` or `scripts/ops/cleanup.sh`):

- Provision account: `python -m app.cli create-user --email user@example.com`
- Administrator password reset (revokes all sessions): `python -m app.cli reset-password --email user@example.com`
- Purge expired trash (`> 30` days) & expired duplicate staging (`> 15` min):
  ```bash
  ./scripts/ops/cleanup.sh purge-trash
  ```
- Permanent account deletion (removes DB user row, cascades folders, books, text index, progress, sessions, highlights, bookmarks, and deletes all `users/<uuid>/` and `staging/<uuid>/` storage objects):
  ```bash
  ./scripts/ops/cleanup.sh delete-user --email user@example.com --yes
  ```
- Manual recovery sweep & checksum audit:
  ```bash
  ./scripts/ops/cleanup.sh recover
  ./scripts/ops/cleanup.sh verify-checksums
  ```

---

## 5. Coordinated Backup & Restore (Local & S3)

Every backup captures PostgreSQL (`pg_dump --format=custom --schema=public`) together with persistent storage objects (`users/...` originals, covers, thumbnails; transient `staging/` uploads excluded) and records SHA-256 digests in `bundle.sha256`, `manifest.json`, and `storage/storage-manifest.json` under restrictive `umask 077` permissions (`0700` directories, `0600` files). Direct database invocations configure a temporary `0600` `PGPASSFILE` so credentials never appear in process arguments.

### Create a Coordinated Backup (No Live Application Writes)

- **Compose mode** stops `backend` for the snapshot window, runs ephemeral `docker compose run --rm --no-deps -T backend` streaming tar over stdio, and restarts `backend` cleanly on exit:
  ```bash
  ./scripts/ops/backup.sh /path/to/backups/dogear-$(date -u +%Y%m%dT%H%M%SZ)
  ```
- S3 stack override:
  ```bash
  DOGEAR_COMPOSE_FILES="$PWD/compose.yaml:$PWD/compose.s3.yaml" \
    ./scripts/ops/backup.sh /path/to/backups/dogear-s3-snapshot
  ```
- **Direct mode** (`DATABASE_URL=postgresql+psycopg://...` + `STORAGE_BACKEND=local|s3`) requires all writers/workers to be stopped first and confirmed with `--writers-stopped` (or `DOGEAR_WRITERS_STOPPED=1`):
  ```bash
  DOGEAR_OPS_MODE=direct ./scripts/ops/backup.sh /tmp/dogear-backup --writers-stopped
  ```

### Clean-Host Coordinated Restore

1. Start PostgreSQL (`paradedb/paradedb:0.28.2-pg17`) and configured storage target (`local` volume or private S3 bucket) on the clean host.
2. Restore and verify:
   - **Full preflight runs first** BEFORE stopping `backend` or altering target DB/storage: checks `bundle.sha256`, `manifest.json`, `database.dump` SHA-256 & TOC readability, `storage/storage-manifest.json` SHA-256, and every backed-up file SHA-256. Any tampering aborts immediately with zero target mutation.
   - Stops `backend` (or requires `--writers-stopped` in direct mode), executes `pg_restore --single-transaction --clean --if-exists --no-owner --no-acl -L <filtered_toc>` atomically (no regex rewriting of SQL dump data), runs `alembic upgrade head`, uploads verified storage objects with `--clean`, runs `recover` and `verify-storage-checksums`, and restarts `backend`.
   ```bash
   ./scripts/ops/restore.sh /path/to/backups/dogear-snapshot --yes
   ```
   Direct mode (writers already quiesced):
   ```bash
   DOGEAR_OPS_MODE=direct ./scripts/ops/restore.sh /tmp/dogear-backup --yes --writers-stopped
   ```
3. Verify `GET /health/ready` returns `200 OK`, original files open in the reader, accounts stay isolated, and resume positions, highlights, bookmarks, and reading sessions are preserved.

### Interrupted restores

Use only trusted backups. The bundle checksums detect accidental corruption but do not establish who created the bundle. Keep an independent backup of the destination before replacing it.

PostgreSQL restores the database in one transaction. File restoration is a separate step. If a restore fails after stopping the backend, the script leaves it stopped to avoid serving mismatched files and database rows. Keep all writers offline, correct the failure, and repeat the complete restore from the same verified bundle. If the backend was already stopped when the successful retry began, start it manually after checksum verification with the same Compose files used for restore. Confirm readiness and sample book access before reopening traffic.
